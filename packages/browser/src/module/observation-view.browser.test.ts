import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import type { BrowserResult } from "@quietlabs/browser-contract";
import { BrowserModule } from "./index";
import { createBrowserFixture } from "../testing/fixture";
import { testSessions } from "../testing/sessions";

/** The page text a model reads: compact by default, the page as it is with `full`. */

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
  directory = await mkdtemp(join(tmpdir(), "quiet-view-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup(html: string) {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 1500,
    onHandoff: async () => {},
  });
  const capability = module.bind(crypto.randomUUID(), ["owner"]);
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
    close: async () => {
      await module.close();
      await context.close();
    },
  };
}

const textOf = (result: BrowserResult) => {
  assert.equal(result.status, "succeeded", result.message);
  return result.observation!.text;
};
/** The ref on the first line that matches. */
const refOn = (text: string, line: RegExp) => {
  const found = text.split("\n").find((candidate) => line.test(candidate));
  assert.ok(found, `no line matches ${line}`);
  return /\[ref=([^\]]+)\]/.exec(found)![1]!;
};

test("the default view leaves out bare wrappers, and every ref of the page still acts", async () => {
  const s = await setup(`
    <div><div><div><button onclick="this.textContent='Saved'">Save</button></div></div></div>
    <table><tbody><tr><td><a href="/ticket">Ticket</a></td><td>Open</td></tr></tbody></table>
    <table><tr><td id="scroller" style="display:block;height:60px;overflow:auto"><ul>${Array.from({ length: 20 }, (_, index) => `<li>Item ${index}</li>`).join("")}</ul></td></tr></table>
  `);
  try {
    const compact = textOf(await s.capability.execute("browser_observe", { tab: s.tab }));
    const full = textOf(await s.capability.execute("browser_observe", { tab: s.tab, full: true }));
    assert.doesNotMatch(compact, /rowgroup|cursor=pointer/);
    assert.match(full, /rowgroup/);
    assert.match(full, /link "Ticket" \[ref=[^\]]+\] \[cursor=pointer\]/);
    assert.ok(compact.length < full.length);
    // The link takes its cell's place; the cell's ref, read from the full view, still reads.
    assert.match(compact, /row \[ref=[^\]]+\]:\n\s+- link "Ticket"/);
    const cell = refOn(full, /- cell \[ref=[^\]]+\]:$/);
    const subtree = textOf(
      await s.capability.execute("browser_observe", { tab: s.tab, target: cell }),
    );
    assert.match(subtree, /^\s*- cell \[ref=[^\]]+\]:\n\s+- link "Ticket"/);
    // The cell that scrolls keeps its line, marked, which a scroll targets.
    const scroller = refOn(compact, /- cell \[ref=[^\]]+\] \[scrollable\]:$/);
    assert.match(compact, /- cell \[ref=[^\]]+\] \[scrollable\]:\n\s+- list/);
    const scrolled = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", direction: "down", pixels: 200, target: scroller },
    });
    assert.equal(scrolled.status, "succeeded", scrolled.message);
    assert.ok((await s.page.locator("#scroller").evaluate((node) => node.scrollTop)) > 0);
    // An action's effect reads from the compact page.
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refOn(compact, /button "Save"/) },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(clicked.observation!.effect?.kind, "changed");
    assert.match(clicked.observation!.effect!.changed!, /button "Saved"/);
    assert.doesNotMatch(clicked.observation!.effect!.changed!, /cursor=pointer/);
  } finally {
    await s.close();
  }
});

const article = `<h1>News</h1>${"<p>A story about the day's events, told at some length.</p>".repeat(1200)}`;

test("a popup that covers the page comes first, marked modal", async () => {
  const s = await setup(`
    <style>#where{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center}#where>div{background:#fff;padding:24px}</style>
    ${article}
    <div id="where" role="dialog" aria-label="Choose your location"><div><h2>Choose your location</h2><button onclick="document.getElementById('where').remove()">Continue</button></div></div>
  `);
  try {
    const opened = await s.capability.execute("browser_observe", { tab: s.tab });
    const text = textOf(opened);
    assert.notEqual(opened.observation!.nextPage, undefined);
    assert.match(text, /^- dialog "Choose your location" \[ref=[^\]]+\] \[modal\]:\n/);
    // The full view keeps document order and the mark.
    const full = textOf(await s.capability.execute("browser_observe", { tab: s.tab, full: true }));
    assert.match(full, /^- generic/);
    assert.doesNotMatch(full, /dialog/);
    const marked = textOf(
      await s.capability.execute("browser_observe", {
        tab: s.tab,
        full: true,
        search: "Choose your location",
      }),
    );
    assert.match(marked, /dialog "Choose your location" \[ref=[^\]]+\] \[modal\]/);
    const closed = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refOn(text, /button "Continue"/) },
    });
    assert.equal(closed.status, "succeeded", closed.message);
    assert.doesNotMatch(textOf(closed), /\[modal\]/);
    assert.ok(
      closed.observation!.effect?.removed?.some((line) => /Choose your location/.test(line)),
    );
  } finally {
    await s.close();
  }
});

test("the page behind a modal dialog is left out until the dialog closes", async () => {
  const s = await setup(`
    ${article}
    <dialog id="dates" aria-label="Departure"><button>January 20, 2027</button><button onclick="this.closest('dialog').close()">Done</button></dialog>
    <script>document.getElementById("dates").showModal()</script>
  `);
  try {
    const opened = await s.capability.execute("browser_observe", { tab: s.tab });
    const text = textOf(opened);
    assert.match(text, /^- dialog "Departure" \[ref=[^\]]+\] \[modal\]:\n/);
    assert.match(text, /button "Done"/);
    assert.match(
      text,
      /\[The page behind the dialog takes no input until the dialog closes; its \d+ lines are left out\./,
    );
    assert.doesNotMatch(text, /A story about/);
    assert.equal(opened.observation!.nextPage, undefined);
    const closed = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: refOn(text, /button "Done"/) },
    });
    assert.equal(closed.status, "succeeded", closed.message);
    assert.match(textOf(closed), /A story about/);
    assert.doesNotMatch(textOf(closed), /left out/);
  } finally {
    await s.close();
  }
});

test("text drawn fully transparent is left out of the default view, and a control under it is not", async () => {
  const s = await setup(`
    <h1>21 results</h1>
    <div style="opacity:0"><p>Loading results</p></div>
    <label style="opacity:0"><input type="checkbox"> Nonstop only</label>
  `);
  try {
    const text = textOf(await s.capability.execute("browser_observe", { tab: s.tab }));
    assert.match(text, /heading "21 results"/);
    assert.doesNotMatch(text, /Loading results/);
    assert.match(text, /checkbox "Nonstop only"/);
    const full = textOf(await s.capability.execute("browser_observe", { tab: s.tab, full: true }));
    assert.match(full, /Loading results/);
  } finally {
    await s.close();
  }
});

test("a consent frame in a fixed overlay comes first, and a search of the first part finds it", async () => {
  const s = await setup(`
    ${article}
    <div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"><iframe title="Consent" style="position:absolute;left:100px;top:100px;width:600px;height:300px" srcdoc="<p>We use cookies.</p><button>I agree</button><button>Manage options</button>"></iframe></div>
  `);
  try {
    const opened = await s.capability.execute("browser_observe", { tab: s.tab });
    const text = textOf(opened);
    const first = text.split("\n")[0]!;
    assert.match(first, /\[modal\]/);
    assert.ok(text.indexOf('button "I agree"') < text.indexOf("A story about"));
    const found = textOf(
      await s.capability.execute("browser_observe", { tab: s.tab, search: "agree" }),
    );
    assert.match(found, /button "I agree"/);
  } finally {
    await s.close();
  }
});

test("neither a dialog beside the page nor an app laid out in one fixed box is marked modal", async () => {
  const s = await setup(`
    <div style="position:fixed;inset:0;overflow:auto"><h1>Inbox</h1><ul>${Array.from({ length: 30 }, (_, index) => `<li><a href="/m/${index}">Message ${index}</a></li>`).join("")}</ul>
    <div role="dialog" aria-label="Chat" style="position:fixed;right:0;bottom:0;width:200px;height:120px"><button>Start chat</button></div></div>
  `);
  try {
    const text = textOf(await s.capability.execute("browser_observe", { tab: s.tab }));
    assert.doesNotMatch(text, /\[modal\]/);
    assert.match(text, /^- generic/);
  } finally {
    await s.close();
  }
});

test("labels number the controls in view on a copy of the screenshot, and a visual click still checks the page", async () => {
  const s = await setup(`
    <button style="position:absolute;left:20px;top:40px;width:120px;height:40px" onclick="this.textContent='Done'">Save</button>
    <iframe title="Panel" style="position:absolute;left:200px;top:40px;width:300px;height:120px;border:0" srcdoc="<button style='margin:20px'>Inside</button>"></iframe>
    <button style="position:absolute;left:20px;top:200px;width:120px;height:40px">Covered</button>
    <div style="position:absolute;left:0;top:180px;width:300px;height:100px;background:#fff"></div>
    <button style="position:absolute;left:20px;top:2000px">Below</button>
  `);
  try {
    const plain = await s.capability.execute("browser_observe", { tab: s.tab, screenshot: true });
    const labeled = await s.capability.execute("browser_observe", { tab: s.tab, labels: true });
    assert.equal(labeled.status, "succeeded", labeled.message);
    const screenshot = labeled.observation!.screenshot!;
    assert.deepEqual(
      screenshot.labels?.map(({ label, role, name }) => ({ label, role, name })),
      [
        { label: 1, role: "button", name: "Save" },
        { label: 2, role: "button", name: "Inside" },
      ],
    );
    const text = labeled.observation!.text;
    assert.equal(screenshot.labels![0]!.ref, refOn(text, /button "Save"/));
    assert.equal(screenshot.labels![1]!.ref, refOn(text, /button "Inside"/));
    // The labels are drawn on the image the model sees, not on the page.
    assert.notEqual(screenshot.data, plain.observation!.screenshot!.data);
    assert.equal(await s.page.locator("body *").count(), 5);
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "visual_click", screenshot: screenshot.id, x: 80, y: 60 },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("button").first().textContent(), "Done");
  } finally {
    await s.close();
  }
});
