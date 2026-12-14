import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "patchright";
import { BrowserModule } from "../index";
import { createBrowserFixture } from "../../testing/fixture";
import { testSessions } from "../../testing/sessions";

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
  directory = await mkdtemp(join(tmpdir(), "quiet-aria-offscreen-"));
});
after(async () => {
  await browser?.close();
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function observe(html: string) {
  const context = await browser.newContext();
  const module = new BrowserModule({
    sessions: testSessions({
      contexts: { owner: context },
      temporaryContext: () => browser.newContext(),
    }),
    credentials: fixture.credentials,
    artifactDirectory: directory,
    timeoutMs: 1000,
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
  const observed = await capability.execute("browser_observe", { tab: opened.tab! });
  assert.equal(observed.status, "succeeded", observed.message);
  return {
    capability,
    page,
    tab: opened.tab!,
    observation: observed.observation!,
    async close() {
      await module.close();
      await context.close();
    },
  };
}

// A filter sheet parked left of the page, as 4shared's is until its button opens it, a cart
// drawer parked right of a page that does not scroll sideways, and text far below the window.
const page = `<style>body{overflow-x:hidden;margin:0}</style>
<button onclick="document.querySelector('nav').style.transform='none'">Open filters</button>
<nav aria-label="Filters" style="position:fixed;left:0;top:0;width:300px;transform:translateX(-100%)"><button onclick="document.querySelector('output').textContent='Duration options'">Duration</button></nav>
<aside aria-label="Cart" style="position:fixed;top:0;right:0;width:200px;transform:translateX(100%)"><a href="/cart">Checkout</a></aside>
<div style="height:3000px"></div><p>Footer note</p><output></output>`;

test("elements laid out outside the page are marked offscreen until they are shown", async () => {
  const s = await observe(page);
  try {
    const line = (pattern: RegExp, text: string) => text.split("\n").find((l) => pattern.test(l))!;
    const text = s.observation.text;
    assert.match(line(/navigation "Filters"/, text), /\[offscreen\]/);
    assert.match(line(/complementary "Cart"/, text), /\[offscreen\]/);
    // Inside an offscreen element only the outermost carries the mark.
    assert.doesNotMatch(line(/button "Duration"/, text), /offscreen/);
    assert.doesNotMatch(line(/Footer note/, text), /offscreen/);
    assert.doesNotMatch(line(/button "Open filters"/, text), /offscreen/);
    const duration = s.observation.elements.find((element) => element.name === "Duration")!;
    const parked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: duration.ref },
    });
    assert.equal(parked.status, "failed");
    assert.match(parked.message!, /outside the page/);
    const open = s.observation.elements.find((element) => element.name === "Open filters")!;
    const opened = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: open.ref },
    });
    assert.equal(opened.status, "succeeded", opened.message);
    const shown = await s.capability.execute("browser_observe", { tab: s.tab, full: true });
    assert.doesNotMatch(line(/navigation "Filters"/, shown.observation!.text), /offscreen/);
    const clicked = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "click", target: duration.ref },
    });
    assert.equal(clicked.status, "succeeded", clicked.message);
    assert.equal(await s.page.locator("output").textContent(), "Duration options");
  } finally {
    await s.close();
  }
});

test("an element that scrolls its own content is marked scrollable, and the page is not", async () => {
  const messages = Array.from({ length: 20 }, (_, i) => `<div role="listitem">Message ${i}</div>`);
  const s = await observe(`<style>html,body{height:100%;margin:0}body{overflow:auto}</style>
<div role="list" aria-label="Messages" style="height:80px;overflow-y:auto">${messages.join("")}</div>
<div role="list" aria-label="Pinned" style="height:200px;overflow-y:auto"><div role="listitem">Only one</div></div>
<div style="overflow:hidden;height:20px"><p>Clipped</p><p>Clipped more</p><p>And more</p></div>
<div style="height:3000px"></div>`);
  try {
    const text = s.observation.text;
    const marked = text.split("\n").filter((line) => line.includes("[scrollable]"));
    assert.equal(marked.length, 1, text);
    assert.match(marked[0]!, /list "Messages" \[ref=[^\]]+\] \[scrollable\]/);
    const ref = /\[ref=([^\]]+)\]/.exec(marked[0]!)![1]!;
    const scrolled = await s.capability.execute("browser_act", {
      tab: s.tab,
      action: { type: "scroll", target: ref, direction: "down" },
    });
    assert.equal(scrolled.status, "succeeded", scrolled.message);
    const top = await s.page.locator('[aria-label="Messages"]').evaluate((list) => list.scrollTop);
    assert.ok(top > 0);
  } finally {
    await s.close();
  }
});
