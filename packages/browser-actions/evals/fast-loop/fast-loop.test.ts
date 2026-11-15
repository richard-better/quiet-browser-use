import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserAction, Snapshot } from "../../src/actions";
import { runFastBrowserTask, type FastBrowserOptions } from "./fast-loop";
import type { JevPick } from "./jev-steps";

const page = (text: string): Snapshot => ({
  url: "https://example.test/form",
  title: "Form",
  text,
  full: text,
  tabs: [],
});
const pick = (operation: JevPick["operation"], ref?: string): JevPick => ({
  operation,
  ref,
  operationConfidence: 1,
  usage: { input: 10, output: 1 },
  milliseconds: 1,
});
const defaults = (session: FastBrowserOptions["session"]): FastBrowserOptions => ({
  goal: "Save a note with title Holiday",
  session,
  decide: async () => pick("DONE"),
  writeText: async () => ({ text: "Holiday" }),
  verify: async () => ({ ok: false }),
});

test("an applied mutation with a lost observation is recorded once and never replayed", async () => {
  let saves = 0;
  const start = page('- button "Save" [ref=e1]');
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => start,
      act: async () => {
        saves++;
        throw new Error("Observation disconnected after saving");
      },
    }),
    decide: async () => pick("CLICK", "e1"),
  });
  assert.equal(saves, 1);
  assert.equal(result.status, "handoff");
  assert.equal(result.trace[0]?.outcome, "uncertain");
  assert.equal(result.trace[0]?.action?.type, "click");
});

test("repeated clicks stop even when identical page content receives different refs", async () => {
  let clicks = 0;
  const start = page('- button "Save" [ref=e1]');
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => start,
      act: async () => {
        clicks++;
        return { ok: true, snapshot: page('- button "Save" [ref=e2]') };
      },
    }),
    decide: async () => pick("CLICK", clicks === 0 ? "e1" : "e2"),
  });
  assert.equal(clicks, 1);
  assert.equal(result.status, "handoff");
});

test("completion verification sees a fresh page after the deciding request", async () => {
  const receipt = page('- heading "Saved Holiday"');
  const withdrawn = page('- heading "Save failed"');
  let decisions = 0;
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => (decisions >= 3 ? withdrawn : receipt),
      act: async () => ({ ok: true, snapshot: receipt }),
    }),
    decide: async () => {
      decisions++;
      return pick("DONE");
    },
    verify: async ({ page: observed }) => ({ ok: observed.text === receipt.text }),
  });
  assert.equal(result.status, "handoff");
  assert.equal(result.page?.text, withdrawn.text);
});

test("completion waits for loading and requires independent evidence", async () => {
  for (const verified of [false, true]) {
    let waits = 0;
    const start = page("- text: Loading");
    const loaded = page('- heading "Saved Holiday"');
    const result = await runFastBrowserTask({
      ...defaults({
        snapshot: async () => (waits === 0 ? start : loaded),
        act: async (action) => {
          assert.equal(action.type, "wait");
          waits++;
          return { ok: true, snapshot: loaded };
        },
      }),
      verify: async ({ page: observed }) => {
        assert.equal(observed.text, loaded.text);
        return { ok: verified, answer: "Holiday saved", usage: { input: 20, output: 2 } };
      },
    });
    assert.equal(waits, 2);
    assert.equal(result.status, verified ? "done" : "handoff");
    assert.equal(result.answer, verified ? "Holiday saved" : undefined);
    assert.equal(result.usage.verification.calls, 1);
    assert.equal(result.usage.decision.input, 30);
  }
});

test("changed fields invalidate generated text, while fresh ref tags preserve a valid fill", async () => {
  const actions: BrowserAction[] = [];
  const initial = page('- textbox "Title" [ref=k1:e1]: ""');
  const changed = page('- textbox "Title" [ref=k2:e1]: "Owner edit"');
  const fresh = page('- textbox "Title" [ref=k3:e1]: "Owner edit"');
  let observations = 0;
  let writes = 0;
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => [initial, changed, fresh][observations++]!,
      act: async (action) => {
        actions.push(action);
        return { ok: true, snapshot: page("- text: Saved revised title") };
      },
    }),
    maxSteps: 1,
    decide: async ({ page: current }) => pick("TYPE_TEXT", current === initial ? "k1:e1" : "k2:e1"),
    writeText: async () => ({
      text: ++writes === 1 ? "Holiday" : "Revised title",
      usage: { input: 5, output: 2 },
    }),
  });
  assert.deepEqual(actions, [{ type: "type", ref: "k3:e1", text: "Revised title", submit: false }]);
  assert.equal(result.trace[0]?.outcome, "rejected");
  assert.equal(result.usage.text.calls, 2);
  assert.equal(result.usage.text.input, 10);
  assert.equal(result.status, "budget");
});

test("decision budgets bound pages that keep changing during text generation", async () => {
  let revision = 0;
  let mutations = 0;
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => page(`- textbox "Title" [ref=e1]: "Revision ${revision++}"`),
      act: async () => {
        mutations++;
        throw new Error("Should not dispatch stale text");
      },
    }),
    maxDecisions: 3,
    decide: async () => pick("TYPE_TEXT", "e1"),
  });
  assert.equal(result.status, "budget");
  assert.equal(result.usage.decision.calls, 3);
  assert.equal(mutations, 0);
});

test("cancellation during text generation prevents later browser mutation", async () => {
  const controller = new AbortController();
  const writing = Promise.withResolvers<void>();
  const generated = Promise.withResolvers<{ text: string }>();
  let mutations = 0;
  const start = page('- textbox "Title" [ref=e1]: ""');
  const task = runFastBrowserTask({
    ...defaults({
      snapshot: async () => start,
      act: async () => {
        mutations++;
        return { ok: true, snapshot: start };
      },
    }),
    signal: controller.signal,
    decide: async () => pick("TYPE_TEXT", "e1"),
    writeText: () => {
      writing.resolve();
      return generated.promise;
    },
  });
  await writing.promise;
  controller.abort();
  const result = await task;
  generated.resolve({ text: "Holiday" });
  await generated.promise;
  assert.equal(result.status, "cancelled");
  assert.equal(mutations, 0);
});

test("stale preflight recovery is bounded even when every fresh decision loses its target", async () => {
  let attempts = 0;
  const start = page('- button "Save" [ref=e1]');
  const result = await runFastBrowserTask({
    ...defaults({
      snapshot: async () => start,
      act: async () => {
        attempts++;
        return {
          ok: false,
          recovery: "observe",
          snapshot: start,
          message: "Target moved before dispatch",
        };
      },
    }),
    decide: async () => pick("CLICK", "e1"),
  });
  assert.equal(attempts, 3);
  assert.equal(result.usage.decision.calls, 3);
  assert.equal(result.status, "handoff");
  assert.ok(result.trace.every((step) => step.outcome === "rejected"));
});
