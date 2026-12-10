import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "./index";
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
  directory = await mkdtemp(join(tmpdir(), "quiet-effect-"));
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

/** The ref on the first snapshot line matching `line`. */
function refAt(text: string, line: RegExp) {
  const ref = /\[ref=([^\]]+)\]/.exec(text.split("\n").find((item) => line.test(item)) ?? "")?.[1];
  assert.ok(ref, `No ref on a line matching ${line} in:\n${text}`);
  return ref;
}

const LONG = "<p>An unrelated paragraph about the shop and its history.</p>".repeat(1200);

test("an action's result says what changed and shows the part of the page it changed", async () => {
  const s = await setup(
    `<main>${LONG}<section aria-label="Reviews"><button onclick="this.textContent='Sort Most helpful'">Sort Relevance</button><p>Great TV</p></section></main>`,
  );
  try {
    const found = await s.capability.execute("browser_observe", { tab: s.tab, search: "Sort" });
    const sort = refAt(found.observation!.text, /Sort Relevance/);
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: sort },
    });
    assert.equal(clicked.status, "succeeded");
    const observation = clicked.observation!;
    assert.equal(observation.effect?.kind, "changed");
    assert.match(observation.effect!.changed!, /region "Reviews"[\s\S]*button "Sort Most helpful"/);
    assert.deepEqual(
      observation.effect!.removed?.map((line) => line.replace(/ \[ref=[^\]]+\]/, "")),
      ['- button "Sort Relevance"'],
    );
    assert.ok(observation.page && observation.page > 0, "the result shows a later part");
    assert.match(observation.text, /Sort Most helpful/);
    assert.doesNotMatch(observation.effect!.changed!, /unrelated paragraph/);
  } finally {
    await s.close();
  }
});

test("an action that changes nothing says so, and shows the part with its element", async () => {
  const s = await setup(`<main>${LONG}<button>Does nothing</button></main>`);
  try {
    const found = await s.capability.execute("browser_observe", {
      tab: s.tab,
      search: "Does nothing",
    });
    const button = refAt(found.observation!.text, /Does nothing/);
    await s.capability.execute("browser_observe", { tab: s.tab });
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: button },
    });
    assert.equal(clicked.observation?.effect?.kind, "unchanged");
    assert.ok(clicked.observation!.page && clicked.observation!.page > 0);
    assert.match(clicked.observation!.text, /Does nothing/);
  } finally {
    await s.close();
  }
});

test("an action whose page answers a moment after it is quiet says what changed", async () => {
  // As Google Flights' date picker does: its Done button closes it about 340 ms after the click,
  // with no request in between.
  const s = await setup(
    `<div id="picker" role="dialog" aria-label="Departure"><button onclick="setTimeout(() => document.getElementById('picker').hidden = true, 300)">Done</button></div><p>Search flights</p>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const started = performance.now();
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(observed.observation!.text, /button "Done"/) },
    });
    assert.equal(clicked.observation?.effect?.kind, "changed", clicked.observation?.text);
    assert.doesNotMatch(clicked.observation!.text, /button "Done"/);
    assert.ok(performance.now() - started < 3_000);
  } finally {
    await s.close();
  }
});

test("an action's result waits for the transition it starts to end", async () => {
  // As Google Flights' date picker does: Done is renamed at once, so the result shows a change,
  // and the picker hides when its closing transition ends, about 350 ms later.
  const s = await setup(
    `<style>#picker { transition: opacity 300ms; } #picker.closing { opacity: 0; }</style>
     <div id="picker" role="dialog" aria-label="Departure"><button onclick="
       this.textContent = 'Done. Search';
       const picker = document.getElementById('picker');
       picker.addEventListener('transitionend', () => (picker.hidden = true));
       picker.classList.add('closing');
     ">Done</button></div><p>Search flights</p>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(observed.observation!.text, /button "Done"/) },
    });
    assert.doesNotMatch(clicked.observation!.text, /Done/, clicked.observation?.text);
  } finally {
    await s.close();
  }
});

test("an endless animation does not hold an action's result", async () => {
  const s = await setup(
    `<style>@keyframes spin { to { transform: rotate(1turn); } } #spinner { animation: spin 1s linear infinite; width: 10px; height: 10px; }</style>
     <div id="spinner"></div><button onclick="this.textContent = 'Saved'">Save</button>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const started = performance.now();
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(observed.observation!.text, /button "Save"/) },
    });
    assert.match(clicked.observation!.text, /Saved/);
    assert.ok(performance.now() - started < 1_500, `${performance.now() - started} ms`);
  } finally {
    await s.close();
  }
});

test("an action on a page that never stops polling waits for the network once, not twice", async () => {
  const s = await setup(
    `<script>setInterval(() => fetch(location.href + "?poll=" + Date.now()).catch(() => {}), 50)</script>
     <button onclick="this.textContent = 'Searched'">Search</button>`,
  );
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const started = performance.now();
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(observed.observation!.text, /button "Search"/) },
    });
    assert.match(clicked.observation!.text, /Searched/);
    assert.ok(performance.now() - started < 1_900, `${Math.round(performance.now() - started)} ms`);
  } finally {
    await s.close();
  }
});

test("a page that has shown it never goes quiet is waited for half as long", async () => {
  const s = await setup(
    `<script>setInterval(() => fetch(location.href + "?poll=" + Date.now()).catch(() => {}), 50)</script>
     <button onclick="this.textContent = 'Pressed ' + (+this.dataset.n + 1); this.dataset.n++" data-n="0">Press</button>`,
  );
  try {
    let text = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text;
    const times: number[] = [];
    for (const pressed of [1, 2]) {
      const started = performance.now();
      const result = await s.capability.execute("browser_act", {
        tab: s.tab,
        action: { type: "click", target: refAt(text, /button "(?:Press|Pressed \d)"/) },
      });
      times.push(performance.now() - started);
      text = result.observation!.text;
      assert.match(text, new RegExp(`Pressed ${pressed}`));
    }
    assert.ok(times[1]! < 1_100, times.map(Math.round).join(", "));
  } finally {
    await s.close();
  }
});

test("an analytics ping that never ends does not hold up the read after an action", async () => {
  const s = await setup(
    `<script>setInterval(() => fetch("https://www.google-analytics.com/g/collect?t=" + Date.now()).catch(() => {}), 50)</script>
     <button onclick="this.textContent = 'Pressed'">Press</button>`,
  );
  await s.page.context().route("https://www.google-analytics.com/**", () => {});
  try {
    const text = (await s.capability.execute("browser_observe", { tab: s.tab })).observation!.text;
    const started = performance.now();
    const result = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refAt(text, /button "Press"/) },
    });
    const took = performance.now() - started;
    assert.match(result.observation!.text, /Pressed/);
    assert.ok(took < 900, `${Math.round(took)} ms`);
  } finally {
    await s.close();
  }
});

test("an action that loads a new document says it navigated", async () => {
  const s = await setup(`<a href="${"/"}">Home</a>`);
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const link = refAt(observed.observation!.text, /link "Home"/);
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: link },
    });
    assert.equal(clicked.status, "succeeded");
    assert.equal(clicked.observation?.effect?.kind, "navigated");
  } finally {
    await s.close();
  }
});
