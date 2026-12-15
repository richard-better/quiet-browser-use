import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";

const { setup, open, tab: tabOf } = browserModuleTests();

test("a dialog that opens while the page is being read is the observation", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    // Keep the snapshot waiting for a body regardless of how quickly Chromium reads a page.
    await page.evaluate(() => {
      document.body.remove();
      setTimeout(() => confirm("Still there?"), 150);
    });
    const started = Date.now();
    const observed = await s.a.execute("browser_observe", { tab, full: true });
    assert.equal(observed.status, "succeeded", JSON.stringify(observed.message));
    assert.equal(observed.observation!.dialog?.message, "Still there?");
    assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
  } finally {
    await s.close();
  }
});
