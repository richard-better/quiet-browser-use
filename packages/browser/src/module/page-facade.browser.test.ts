import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { z } from "zod";
import { BrowserModule } from "./index";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";
import { signIn } from "../testing/sign-in";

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
  directory = await mkdtemp(join(tmpdir(), "quiet-page-facade-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function setup(html: string) {
  const context = await browser.newContext();
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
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
    module,
    task,
    capability,
    page,
    tab: opened.tab!,
    async close() {
      await module.close();
      await context.close();
    },
  };
}

test("page facade composes scoped locators, form actions and reads with one final observation", async () => {
  const s = await setup(
    `<form onsubmit="event.preventDefault();document.querySelector('output').textContent=new FormData(this).get('name')+':'+new FormData(this).get('category')"><label>Name<input name="name"></label><label>Category<select name="category"><option value="a">A</option><option value="b">B</option></select></label><button>Save</button></form><output></output><ul><li>One</li><li>Two</li></ul><p hidden>Hidden read</p>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `
      const form = page.locator('form');
      await form.getByLabel('Name').fill('Ada');
      await form.getByLabel('Category').selectOption('b');
      await form.getByRole('button', {name:'Save',exact:true}).click();
      return {saved:await page.locator('output').textContent(), count:await page.getByRole('listitem').count(), items:await page.locator('li').allTextContents(), hidden:await page.locator('p[hidden]').textContent()};
    `,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, {
      saved: "Ada:b",
      count: 2,
      items: ["One", "Two"],
      hidden: "Hidden read",
    });
    assert.equal(await s.page.locator("output").textContent(), "Ada:b");
    assert.equal(result.timing!.spans.filter((span) => span.stage === "observation").length, 1);
    assert.ok(result.code!.calls.every((call) => call.name === "browser_locator"));
  } finally {
    await s.close();
  }
});

test("page facade drags one locator onto another and refuses a foreign target", async () => {
  const s = await setup(
    `<div role="button" aria-label="Card" style="width:80px;height:40px" onpointerdown="window.dragging=true">Card</div>
     <div role="group" aria-label="Done" style="width:120px;height:80px;border:1px solid"
       onpointerup="if(window.dragging)document.querySelector('output').textContent='Dropped'">Done</div>
     <output>Waiting</output>`,
  );
  try {
    const refused = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByRole('button',{name:'Card'}).dragTo({});`,
    });
    assert.equal(refused.status, "failed");
    assert.match(refused.message!, /dragTo requires a locator/);
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByRole('button',{name:'Card'}).dragTo(page.getByRole('group',{name:'Done'}));return await page.locator('output').textContent();`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(result.code!.output, "Dropped");
  } finally {
    await s.close();
  }
});

test("page facade resolves reused locators freshly and supports fill then press", async () => {
  const s = await setup(
    `<label>Name<input onkeydown="if(event.key==='Enter'){document.querySelector('output').textContent=this.value;this.outerHTML='<input aria-label=Name>'}"></label><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `const field=page.getByLabel('Name');await field.fill('first');await field.press('Enter');await field.fill('second');return await page.locator('output').textContent();`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(result.code!.output, "first");
    assert.equal(await s.page.getByLabel("Name").inputValue(), "second");
  } finally {
    await s.close();
  }
});

test("page facade waits a bounded time between actions", async () => {
  const s = await setup(`<label>Name<input></label><label>City<input></label>`);
  try {
    const started = performance.now();
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByLabel('Name').fill('Ada');await page.waitForTimeout(300);await page.getByLabel('City').fill('Budapest');`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.ok(performance.now() - started >= 300);
    assert.equal(await s.page.getByLabel("City").inputValue(), "Budapest");
    const long = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.waitForTimeout(30000);`,
    });
    assert.equal(long.status, "failed");
    assert.match(long.message!, /page\.waitForTimeout takes whole milliseconds up to 10000/);
    assert.equal(long.code!.calls.length, 0);
  } finally {
    await s.close();
  }
});

for (const [code, message] of [
  [
    `page.waitForSelector('#done')`,
    /page\.waitForSelector is not available in browser_run\. Use await page\.locator\(selector\)\.waitFor\(\)\. page supports .*waitForTimeout/,
  ],
  [`page.evaluate(() => document.title)`, /page\.evaluate is not available.*textContent\(\)/],
] as const) {
  test(`page facade names an unsupported member and its alternative: ${code}`, async () => {
    const s = await setup(`<label>Name<input></label><ul><li>One</li><li>Two</li></ul>`);
    try {
      const result = await s.capability.execute("browser_run", {
        tab: s.tab,
        code: `await page.getByLabel('Name').fill('Ada');await ${code};`,
      });
      assert.equal(result.status, "failed");
      assert.match(result.message!, message);
      assert.equal(result.code!.calls.length, 1);
      assert.equal(await s.page.getByLabel("Name").inputValue(), "Ada");
    } finally {
      await s.close();
    }
  });
}

for (const kind of ["ambiguous", "hidden"] as const) {
  test(`page facade rejects ${kind} actions before dispatch and halts caught retries`, async () => {
    const s = await setup(
      `<button ${kind === "hidden" ? 'style="display:none"' : ""} onclick="document.querySelector('output').textContent='wrong'">Save</button>${kind === "ambiguous" ? "<button>Save</button>" : ""}<button onclick="document.querySelector('output').textContent='retried'">Continue</button><output>untouched</output>`,
    );
    try {
      const result = await s.capability.execute("browser_run", {
        tab: s.tab,
        code: `try { await page.getByRole('button',{name:'Save',exact:true}).click(); } catch {} await page.getByText('Continue',{exact:true}).click();`,
      });
      assert.equal(result.status, "failed", result.message);
      assert.equal(await s.page.locator("output").textContent(), "untouched");
      assert.equal(result.code!.calls.length, 1);
      assert.equal(result.code!.calls[0]!.status, "failed");
    } finally {
      await s.close();
    }
  });
}

test("page facade reads and acts within a cross-origin iframe", async () => {
  const frameOrigin = fixture.origin.replace("127.0.0.1", "localhost");
  const s = await setup(`<iframe title="Ticket" src="${frameOrigin}/ticket-form"></iframe>`);
  try {
    await s.page.frameLocator("iframe").getByLabel("Title").waitFor();
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `const form=page.frameLocator('iframe');await form.getByLabel('Title').fill('Cross origin');await form.getByLabel('Category').selectOption('billing');return await form.getByRole('button').textContent();`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(result.code!.output, "Submit ticket");
    assert.equal(
      await s.page.frameLocator("iframe").getByLabel("Title").inputValue(),
      "Cross origin",
    );
  } finally {
    await s.close();
  }
});

test("page facade redacts known secrets in all text read methods", async () => {
  const s = await setup("<p>Before authentication</p>");
  try {
    await s.page.goto(fixture.origin);
    const authenticated = await signIn(s.capability, {
      tab: s.tab,
      account: "work-account",
    });
    assert.equal(authenticated.status, "succeeded", authenticated.message);
    await s.page.setContent(
      '<p>fixture-work-9x</p><p>public</p><input value="fixture-work-9x" data-secret="fixture-work-9x">',
    );
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `return {one:await page.getByText('fixture-work-9x',{exact:true}).textContent(),all:await page.locator('p').allTextContents(),inner:await page.locator('p').allInnerTexts(),value:await page.locator('input').inputValue(),attribute:await page.locator('input').getAttribute('data-secret')};`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, {
      one: "[redacted]",
      all: ["[redacted]", "public"],
      inner: ["[redacted]", "public"],
      value: "[redacted]",
      attribute: "[redacted]",
    });
  } finally {
    await s.close();
  }
});

test("page facade navigation uncertainty stops further input even when caught", async () => {
  const s = await setup("<p>Navigation</p>");
  try {
    await s.page.route("**/broken", (route) => route.abort("failed"));
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `try {await page.goto(${JSON.stringify(fixture.origin + "/broken")});}catch{}await page.goto(${JSON.stringify(fixture.origin + "/help")});`,
    });
    assert.equal(result.status, "uncertain", result.message);
    assert.notEqual(s.page.url(), fixture.origin + "/help");
    assert.equal(result.code!.calls.length, 1);
  } finally {
    await s.close();
  }
});

test("page facade respects takeover during input and cannot continue to another field", async () => {
  const s = await setup(
    `<label>First<input oninput="window.interruptFacade()"></label><label>Second<input></label>`,
  );
  let handoff: ReturnType<BrowserModule["takeover"]> | undefined;
  let interrupted = false;
  try {
    await s.page.exposeFunction("interruptFacade", () => {
      interrupted = true;
      handoff = s.module.takeover(s.task, s.tab, "Owner interrupted facade");
    });
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByLabel('First').fill('sent');await page.getByLabel('Second').fill('must not arrive');`,
    });
    if (handoff) await handoff;
    assert.notEqual(result.status, "succeeded");
    // The interruption fires on an input event, so typing must have begun before it. Then the
    // field holds only the keys typed before it: a non-empty prefix of the text, not all of it.
    assert.equal(interrupted, true, "the interruption never fired during typing");
    const typed = await s.page.getByLabel("First").inputValue();
    assert.ok(typed.length > 0 && "sent".startsWith(typed) && typed.length < "sent".length, typed);
    assert.equal(await s.page.getByLabel("Second").inputValue(), "");
  } finally {
    await s.close();
  }
});

test("page facade retains explicit observations across reads and honors requested read-only final state", async () => {
  const s = await setup("<p>Retained observation</p>");
  try {
    const explicit = await s.capability.execute("browser_run", {
      tab: s.tab,
      includeObservation: true,
      code: `await browser.observe({full:true});return await page.locator('p').count();`,
    });
    assert.equal(explicit.status, "succeeded", explicit.message);
    assert.equal(explicit.code!.output, 1);
    assert.match(explicit.observation!.text, /Retained observation/);
    assert.equal(explicit.timing!.spans.filter((span) => span.stage === "observation").length, 1);
    const requested = await s.capability.execute("browser_run", {
      tab: s.tab,
      includeObservation: true,
      code: `return await page.locator('p').count();`,
    });
    assert.equal(requested.status, "succeeded", requested.message);
    assert.ok(requested.observation);
    assert.equal(requested.timing!.spans.filter((span) => span.stage === "observation").length, 1);
  } finally {
    await s.close();
  }
});

test("failed final observation preserves uncertain recovery until explicit inspection", async (t) => {
  const s = await setup(`<label>Name<input></label>`);
  try {
    const originalTitle = s.page.title.bind(s.page);
    let captures = 0;
    const title = t.mock.method(s.page, "title", async () => {
      if (++captures === 1) return await originalTitle();
      throw new Error("Capture transport unavailable");
    });
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await browser.observe({full:true});await page.getByLabel('Name').fill('first');`,
    });
    title.mock.restore();
    assert.equal(result.status, "uncertain", result.message);
    assert.equal(result.observation, undefined);
    assert.match(result.message!, /final state could not be observed/);
    assert.equal(await s.page.getByLabel("Name").inputValue(), "first");
    const blocked = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByLabel('Name').fill('must not arrive');`,
    });
    assert.equal(blocked.status, "failed", blocked.message);
    assert.equal(await s.page.getByLabel("Name").inputValue(), "first");
    const inspected = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await browser.observe();await page.getByLabel('Name').fill('second');`,
    });
    assert.equal(inspected.status, "succeeded", inspected.message);
    assert.equal(await s.page.getByLabel("Name").inputValue(), "second");
  } finally {
    await s.close();
  }
});

test("requested final capture failure cannot claim a successful read-only run", async (t) => {
  const s = await setup("<p>Capture failure</p>");
  try {
    t.mock.method(s.page, "title", async () => {
      throw new Error("Capture unavailable");
    });
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      includeObservation: true,
      code: "return 42;",
    });
    assert.equal(result.status, "failed");
    assert.equal(result.observation, undefined);
    assert.match(result.message!, /final state could not be observed/);
  } finally {
    await s.close();
  }
});

test("page.url() reads the current URL synchronously after a navigating click", async () => {
  const s = await setup(`<a href="${fixture.origin}/ticket-help">Read submission guide</a>`);
  try {
    const observed = await s.capability.execute("browser_observe", { tab: s.tab });
    const link = observed.observation!.elements.find(
      (element) => element.name === "Read submission guide",
    )!;
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `
      await browser.act({ type: "click", target: ${JSON.stringify(link.ref)} });
      await page.waitForTimeout(1000);
      const o = await browser.observe({ page: 0 });
      return { url: page.url(), text: o.text };
    `,
    });
    assert.equal(result.status, "succeeded", result.message);
    const output = z.object({ url: z.string(), text: z.string() }).parse(result.code!.output);
    assert.equal(output.url, fixture.origin + "/ticket-help");
    assert.match(output.text, /\S/);
    assert.deepEqual(
      result.code!.calls.map((call) => [call.name, call.status]),
      [
        ["browser_act", "succeeded"],
        ["browser_locator", "succeeded"],
        ["browser_observe", "succeeded"],
      ],
    );
  } finally {
    await s.close();
  }
});

test("page facade finishes an unawaited action before reporting the run", async () => {
  const s = await setup(
    `<button onclick="document.querySelector('output').textContent='saved'">Save</button><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `page.getByRole('button', {name:'Save'}).click(); return {url: page.url()};`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, { url: s.page.url() });
    assert.deepEqual(
      result.code!.calls.map((call) => [call.name, call.status]),
      [["browser_locator", "succeeded"]],
    );
    assert.match(result.observation!.text, /saved/);
  } finally {
    await s.close();
  }
});

test("page.url() follows goto, script navigation and history without awaiting", async () => {
  const s = await setup(
    `<button onclick="setTimeout(() => location.assign('/ticket-help'), 50)">Later</button>`,
  );
  try {
    const start = s.page.url();
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `
      const seen = [page.url()];
      await page.getByRole('button', {name:'Later'}).click();
      await page.waitForTimeout(1000);
      seen.push(page.url());
      await page.goto(${JSON.stringify(fixture.origin + "/ticket")});
      seen.push(page.url());
      await page.goBack();
      seen.push(page.url());
      return {seen, title: await page.title()};
    `,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, {
      seen: [
        start,
        fixture.origin + "/ticket-help",
        fixture.origin + "/ticket",
        fixture.origin + "/ticket-help",
      ],
      title: "Submission guide",
    });
  } finally {
    await s.close();
  }
});

test("facade filters repeated cards by text and descendants, with regex and positional reads", async () => {
  const s = await setup(
    `<ul><li>Alpha <button>Choose A</button></li><li>Beta <button onclick="document.body.dataset.chosen='B'">Choose B</button></li><li>Gamma</li></ul>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `const cards = page.getByRole('listitem');
      await cards.filter({hasText:/beta/i}).getByRole('button').click();
      return {
        first: await cards.first().textContent(), last: await cards.last().textContent(),
        second: await cards.nth(1).textContent(),
        text: await cards.filter({hasText:/beta/i,hasNotText:/alpha/i}).allInnerTexts(),
        child: await cards.filter({has:page.getByRole('button',{name:/Choose B/})}).allTextContents(),
        label: await page.getByText(/Gamma/).count(), chosen:await page.locator('body').getAttribute('data-chosen')
      };`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, {
      first: "Alpha Choose A",
      last: "Gamma",
      second: "Beta Choose B",
      text: ["Beta Choose B"],
      child: ["Beta Choose B"],
      label: 1,
      chosen: "B",
    });
  } finally {
    await s.close();
  }
});

test("facade field and geometry reads retain redaction and single-match semantics", async () => {
  const s = await setup(
    `<label>Name<input value="Ada" data-kind="person"></label><input type="checkbox" checked><button disabled>Save</button><p hidden>Hidden</p>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `const name = page.getByLabel(/name/i);
      return {value:await name.inputValue(), attribute:await name.getAttribute('data-kind'), missing:await name.getAttribute('missing'), checked:await page.getByRole('checkbox').isChecked(), enabled:await page.getByRole('button').isEnabled(), visible:await page.locator('p').isVisible(), absent:await page.locator('.absent').isVisible(), box:await name.boundingBox()};`,
    });
    assert.equal(result.status, "succeeded", result.message);
    const output = result.code!.output as Record<string, unknown>;
    assert.deepEqual(
      { ...output, box: null },
      {
        value: "Ada",
        attribute: "person",
        missing: null,
        checked: true,
        enabled: false,
        visible: false,
        absent: false,
        box: null,
      },
    );
    assert.ok((output.box as { width: number }).width > 0);
    const ambiguous = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `return await page.locator('input').inputValue();`,
    });
    assert.equal(ambiguous.status, "failed");
  } finally {
    await s.close();
  }
});

test("facade waits for late content, disappearance, URL and load state within bounded reads", async () => {
  const s = await setup(
    `<p id="loading">Loading</p><script>setTimeout(() => {document.querySelector('p').remove();document.body.insertAdjacentHTML('beforeend','<button>Ready</button>');history.pushState({},'', '/ready');},500)</script>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByRole('button',{name:'Ready'}).waitFor({state:'visible'});
      await page.locator('#loading').waitFor({state:'detached'});
      await page.waitForURL('**/ready'); await page.waitForURL(/ready$/);
      await page.waitForLoadState('domcontentloaded'); return await page.getByRole('button').isVisible();`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.equal(result.code!.output, true);
    const bounded = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.locator('.absent').waitFor({timeout:10001});`,
    });
    assert.equal(bounded.status, "failed");
    const timeout = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.locator('.absent').waitFor({timeout:50});`,
    });
    assert.equal(timeout.status, "failed");
    assert.match(timeout.message ?? "", /Timeout/);
  } finally {
    await s.close();
  }
});

test("facade sequential typing and repeated presses dispatch grounded keys and enforce action limits", async () => {
  const s = await setup(
    `<label>Name<input onkeydown="document.querySelector('output').textContent += event.key + ','"></label><output></output>`,
  );
  try {
    const result = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `const name=page.getByLabel('Name'); await name.pressSequentially('Ada'); await name.press('Backspace',{count:2}); return {value:await name.inputValue(),keys:await page.locator('output').textContent()};`,
    });
    assert.equal(result.status, "succeeded", result.message);
    assert.deepEqual(result.code!.output, { value: "A", keys: "A,d,a,Backspace,Backspace," });
    assert.equal(result.code!.calls.length, 7);
    const limited = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `await page.getByLabel('Name').press('x',{count:20}); await page.getByLabel('Name').press('y');`,
    });
    assert.equal(limited.status, "failed");
    assert.match(limited.message ?? "", /20-action budget/);
    assert.equal(await s.page.getByLabel("Name").inputValue(), "A" + "x".repeat(20));
  } finally {
    await s.close();
  }
});

test("new facade reads share the read limit", async () => {
  const s = await setup("<p>Item</p>");
  try {
    const repeated = await s.capability.execute("browser_run", {
      tab: s.tab,
      code: `for(let i=0;i<41;i++) await page.locator('p').isVisible();`,
    });
    assert.equal(repeated.status, "failed");
    assert.match(repeated.message ?? "", /40-read budget/);
    assert.equal(repeated.code!.calls.length, 40);
  } finally {
    await s.close();
  }
});
