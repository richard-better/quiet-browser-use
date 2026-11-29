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
    // The cell that scrolls keeps its line, which a scroll targets.
    const scroller = refOn(compact, /- cell \[ref=[^\]]+\]:$/);
    assert.match(compact, /- cell \[ref=[^\]]+\]:\n\s+- list/);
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
