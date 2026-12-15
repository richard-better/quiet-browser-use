import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";

const tests = browserModuleTests();
const { setup, open, ref, tab: tabOf } = tests;

/** Ends the tab's renderer, as a page that runs out of memory does. */
async function crash(page: import("patchright").Page) {
  const crashed = page.waitForEvent("crash");
  const session = await page.context().newCDPSession(page);
  void session.send("Page.crash").catch(() => {});
  await crashed;
}

test("a crashed page fails every operation at once until a reload or navigation recovers it", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/controls");
    const tab = tabOf(opened);
    const message = ref(opened, "Message");
    await crash(s.owner.pages()[0]!);

    const crashedMessage = "The page crashed; reload or navigate.";
    const observed = await s.a.execute("browser_observe", { tab });
    assert.equal(observed.status, "failed");
    assert.equal(observed.message, crashedMessage);
    const filled = await s.a.execute("browser_act", {
      tab,
      action: { type: "fill", target: message, text: "hello" },
    });
    assert.equal(filled.status, "failed");
    assert.equal(filled.message, crashedMessage);

    const reloaded = await s.a.execute("browser_act", { tab, action: { type: "reload" } });
    assert.equal(reloaded.status, "succeeded", JSON.stringify(reloaded));
    assert.equal(reloaded.tab, tab);
    assert.equal(reloaded.observation!.title, "Controls");
    // Refs of the crashed document are gone with it.
    assert.equal(
      (
        await s.a.execute("browser_act", {
          tab,
          action: { type: "fill", target: message, text: "hello" },
        })
      ).status,
      "failed",
    );
    const filledAgain = await s.a.execute("browser_act", {
      tab,
      action: { type: "fill", target: ref(reloaded, "Message"), text: "hello" },
    });
    assert.equal(filledAgain.status, "succeeded", JSON.stringify(filledAgain));

    // A navigation recovers a crashed tab too, and the tab list still has one tab.
    await crash(s.owner.pages()[0]!);
    const navigated = await s.a.execute("browser_act", {
      tab,
      action: { type: "navigate", url: tests.fixture.origin + "/help" },
    });
    assert.equal(navigated.status, "succeeded", JSON.stringify(navigated));
    assert.equal(navigated.observation!.title, "Help");
    const tabs = await s.a.execute("browser_tabs", {});
    assert.deepEqual(
      tabs.tabs!.map((entry) => [entry.id, entry.title]),
      [[tab, "Help"]],
    );
  } finally {
    await s.close();
  }
});
