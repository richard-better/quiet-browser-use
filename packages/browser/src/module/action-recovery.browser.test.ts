import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "./index";
import { interceptorActsForTarget } from "./actionability";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

let browser: Browser;
let fixture: Awaited<ReturnType<typeof createBrowserFixture>>;
let directory: string;
before(async () => {
  browser = await chromium.launch({
    channel: "chromium",
    headless: process.env.QUIET_TEST_HEADED !== "1",
    executablePath: process.env.QUIET_TEST_CHROME,
  });
  fixture = await createBrowserFixture();
  directory = await mkdtemp(join(tmpdir(), "quiet-focused-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function setup(html: string, timeoutMs = 1500) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs,
    onHandoff: async () => {},
  });
  const task = crypto.randomUUID();
  const capability = module.bind(task, ["owner"]);
  const opened = await capability.execute("browser_open", {
    url: fixture.origin,
    identity: "owner",
  });
  assert.equal(opened.status, "succeeded");
  const page = context.pages()[0]!;
  await page.setContent(html);
  return {
    capability,
    page,
    tab: opened.tab!,
    task,
    module,
    close: async () => {
      await module.close();
      await context.close();
    },
  };
}

async function act(
  s: Awaited<ReturnType<typeof setup>>,
  name: string,
  action: Record<string, unknown>,
) {
  const observed = await s.capability.execute("browser_observe", { tab: s.tab });
  const element = observed.observation!.elements.find((e) => e.name === name);
  assert.ok(element, observed.observation!.text);
  return s.capability.execute("browser_act", {
    tab: s.tab,
    action: { ...action, target: element.ref },
  });
}

test("select opens ARIA options, prefers exact names and reports available choices", async () => {
  const s =
    await setup(`<button role="combobox" aria-label="Country" onclick="document.querySelector('[role=listbox]').hidden=false">Choose</button>
    <div role="listbox" hidden><div role="option" onclick="document.title=this.textContent">United States Minor</div><div role="option" aria-label="United States" onclick="document.title=this.getAttribute('aria-label')">USA</div></div>`);
  try {
    const result = await act(s, "Country", { type: "select", values: ["united states"] });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.title(), "United States");
    const miss = await act(s, "Country", { type: "select", values: ["Canada"] });
    assert.equal(miss.status, "failed");
    assert.match(miss.message!, /United States/);
  } finally {
    await s.close();
  }
});

test("native select works underneath a fixed cover", async () => {
  const s =
    await setup(`<select aria-label="Deduction Type"><option>Standard</option><option>Itemized</option></select>
    <input aria-label="Amount"><nav style="position:fixed;inset:0;background:white"></nav>`);
  try {
    const selected = await act(s, "Deduction Type", { type: "select", values: ["Itemized"] });
    assert.equal(selected.status, "succeeded", selected.message);
  } finally {
    await s.close();
  }
});

test("checkbox labels remain actionable and checking uses current DOM state", async () => {
  const s = await setup(
    `<div style="position:relative"><input type="checkbox" id="climate" checked><label for="climate" style="position:absolute;inset:0">Climate Controlled</label></div>`,
  );
  try {
    const result = await act(s, "Climate Controlled", { type: "check", checked: true });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.locator("input").isChecked(), true);
    const clicked = await act(s, "Climate Controlled", { type: "click" });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("input").isChecked(), false);
  } finally {
    await s.close();
  }
});

test("small empty overlay dispatches a mouse click to the covered tab", async () => {
  const s = await setup(
    `<div style="position:relative;width:80px;height:40px" onclick="document.title='clicked'"><button aria-label="1M" style="width:80px;height:40px">1M</button><span style="position:absolute;inset:0"></span></div>`,
  );
  try {
    const result = await act(s, "1M", { type: "click" });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.title(), "clicked");
  } finally {
    await s.close();
  }
});

test("date section spinbuttons receive keyboard characters", async () => {
  const s = await setup(
    `<div contenteditable="true" tabindex="0"><span role="spinbutton" aria-label="Month" tabindex="0" onkeydown="event.preventDefault();document.title=(document.title==='Test browser'? '' : document.title)+event.key">MM</span></div>`,
  );
  try {
    await s.page.evaluate(() => {
      document.title = "";
    });
    const result = await act(s, "Month", { type: "fill", text: "12" });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(await s.page.title(), "12");
  } finally {
    await s.close();
  }
});

test("non editable fill and missing text fail with useful causes", async () => {
  const s = await setup('<button aria-label="Calendar">Date</button>', 250);
  try {
    const fill = await act(s, "Calendar", { type: "fill", text: "12" });
    assert.equal(fill.status, "failed", fill.message);
    assert.match(fill.message!, /editable.*keys/i);
    const wait = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "wait", text: "Missing result" },
    });
    assert.equal(wait.status, "failed", wait.message);
    assert.match(wait.message!, /Missing result.*0.25 s/);
  } finally {
    await s.close();
  }
});

test("a popup click follows the new tab in its result", async () => {
  const s = await setup(`<button onclick="window.open('/popup')">Open details</button>`);
  try {
    const result = await act(s, "Open details", { type: "click" });
    assert.equal(result.status, "succeeded", result.message);
    assert.notEqual(result.tab, s.tab);
    assert.match(result.message!, /new tab/i);
    assert.match(result.observation!.url, /popup/);
  } finally {
    await s.close();
  }
});

test("autocomplete waits for delayed suggestions before observing", async () => {
  const s = await setup(
    `<input aria-label="City" role="combobox" aria-autocomplete="list" oninput="setTimeout(()=>document.querySelector('#suggestions').innerHTML='<div role=option>Budapest</div>',650)"><div id="suggestions"></div>`,
  );
  try {
    const result = await act(s, "City", { type: "fill", text: "Bud" });
    assert.equal(result.status, "succeeded", result.message);
    assert.match(result.observation!.text, /Budapest/);
  } finally {
    await s.close();
  }
});

test("a hidden date input types through its contenteditable sibling", async () => {
  const s =
    await setup(`<div style="position:relative;width:240px;height:40px"><input aria-label="Departure" style="position:absolute;inset:0;opacity:0">
    <div contenteditable="true" tabindex="0" style="position:absolute;inset:0" oninput="document.title=this.textContent">MM/DD/YYYY</div></div>`);
  try {
    const result = await act(s, "Departure", { type: "fill", text: "12" });
    assert.equal(result.status, "succeeded", result.message);
    assert.match(await s.page.title(), /12/);
  } finally {
    await s.close();
  }
});

test("large or interactive overlays remain blocked", async () => {
  for (const overlay of [
    '<div style="position:fixed;inset:0;background:white"></div>',
    '<button aria-label="Close" style="position:absolute;inset:0"></button>',
  ]) {
    const s = await setup(
      `<div style="position:relative;width:80px;height:40px"><button aria-label="1M" style="width:80px;height:40px">1M</button>${overlay}</div>`,
    );
    try {
      const result = await act(s, "1M", { type: "click" });
      assert.equal(result.status, "failed", result.message);
      assert.match(result.message!, /covered/);
    } finally {
      await s.close();
    }
  }
});

test("label interception uses the DOM association after scrolling changes the hit target", async () => {
  const s =
    await setup(`<input type="checkbox" id="climate"><label for="climate">Climate Controlled</label>
    <header style="position:fixed;inset:0;background:white">Sticky header</header>`);
  try {
    const target = await s.page.locator("input").elementHandle();
    assert.ok(target);
    assert.equal(await s.page.evaluate(() => document.elementFromPoint(10, 10)?.tagName), "HEADER");
    const error = new Error(
      'Timeout: <label for="climate">Climate Controlled</label> intercepts pointer events',
    );
    assert.equal(await interceptorActsForTarget(target, error), true);
    await target.dispose();
  } finally {
    await s.close();
  }
});

for (const cover of [
  {
    html: `<button aria-label="Accept cookies" style="position:fixed;inset:0" onclick="document.querySelector('output').textContent=event.isTrusted ? 'accepted' : 'untrusted'">Accept cookies</button>`,
    recipient: /button "Accept cookies"/,
  },
  {
    html: `<nav style="position:fixed;inset:0;background:white" onclick="document.querySelector('output').textContent=event.isTrusted ? 'accepted' : 'untrusted'"></nav>`,
    recipient: /nav/,
  },
]) {
  test(`third covered click reaches and reports the covering element: ${cover.recipient}`, async () => {
    const s = await setup(`<button>Continue</button>${cover.html}<output></output>`, 250);
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const refused = await act(s, "Continue", { type: "click" });
        assert.equal(refused.status, "failed", refused.message);
        assert.match(refused.message!, /covered/);
        assert.equal(await s.page.locator("output").textContent(), "");
      }
      const clicked = await act(s, "Continue", { type: "click" });
      assert.equal(clicked.status, "succeeded", clicked.message);
      assert.equal(await s.page.locator("output").textContent(), "accepted");
      assert.match(clicked.message!, cover.recipient);
    } finally {
      await s.close();
    }
  });
}

test("third covered click reports its recipient when the covering button navigates", async () => {
  const s = await setup(
    `<button>Continue</button><button aria-label="Accept cookies" style="position:fixed;inset:0" onclick="location.href='/help'">Accept cookies</button>`,
    250,
  );
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const refused = await act(s, "Continue", { type: "click" });
      assert.equal(refused.status, "failed", refused.message);
    }
    const result = await act(s, "Continue", { type: "click" });
    assert.equal(result.status, "succeeded", result.message);
    assert.match(result.message!, /button "Accept cookies"/);
    assert.match(result.observation!.url, /help/);
  } finally {
    await s.close();
  }
});
