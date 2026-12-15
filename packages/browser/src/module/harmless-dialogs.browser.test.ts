import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModuleTests } from "../testing/module-tests";

const tests = browserModuleTests();
const { setup, open, ref, tab: tabOf } = tests;

test("an alert is accepted for the agent and its message returned, keeping the page's refs", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    await page.setContent(
      `<button onclick="alert('Draft saved'); document.querySelector('output').textContent = 'After alert'">Save</button><button onclick="document.querySelector('output').textContent = 'Second'">Next</button><output>Before</output>`,
    );
    const observed = await s.a.execute("browser_observe", { tab });
    const saved = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Save") },
    });
    assert.equal(saved.status, "succeeded", JSON.stringify(saved));
    assert.match(saved.message ?? "", /alert.*"Draft saved"/);
    assert.equal(saved.observation!.dialog, undefined);
    assert.match(saved.observation!.text, /After alert/);
    // The document did not change, so a ref read before the alert still acts.
    const next = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Next") },
    });
    assert.equal(next.status, "succeeded", JSON.stringify(next));
    assert.equal(await page.locator("output").textContent(), "Second");
  } finally {
    await s.close();
  }
});

test("a leave-page prompt is accepted only for a navigation the agent asked for", async () => {
  const s = await setup();
  try {
    const opened = await open(s.a, "/help");
    const tab = tabOf(opened);
    const page = s.owner.pages()[0]!;
    await page.setContent(
      `<input aria-label="Note"><a href="/controls">Controls</a><script>addEventListener("beforeunload", (event) => { event.preventDefault(); event.returnValue = ""; })</script>`,
    );
    const observed = await s.a.execute("browser_observe", { tab });
    // Chromium asks before leaving only a page the user has interacted with.
    await s.a.execute("browser_act", {
      tab,
      action: { type: "fill", target: ref(observed, "Note"), text: "unsaved" },
    });
    // A link the page follows is the page's own navigation: its prompt waits for an answer.
    const followed = await s.a.execute("browser_act", {
      tab,
      action: { type: "click", target: ref(observed, "Controls") },
    });
    const prompt = (await s.a.execute("browser_observe", { tab })).observation!.dialog;
    assert.equal(prompt?.type, "beforeunload", JSON.stringify(followed));
    const stayed = await s.a.execute("browser_act", {
      tab,
      action: { type: "dialog", dialog: prompt.id, accept: false },
    });
    assert.notEqual(stayed.status, "failed", JSON.stringify(stayed));

    const left = await s.a.execute("browser_act", {
      tab,
      action: { type: "navigate", url: tests.fixture.origin + "/help" },
    });
    assert.equal(left.status, "succeeded", JSON.stringify(left));
    assert.match(left.message ?? "", /asked to confirm leaving/);
    assert.equal(left.observation!.title, "Help");
  } finally {
    await s.close();
  }
});
