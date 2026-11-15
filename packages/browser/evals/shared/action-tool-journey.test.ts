import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { BrowserAction, Snapshot } from "@quietlabs/browser-actions";
import { runActionToolJourney } from "./action-tool-journey";

const page = (text: string): Snapshot => ({
  url: "https://example.test",
  title: "Example",
  text,
  full: text,
  tabs: [],
});
const reply = (
  toolName: string,
  input: string,
): Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>> => ({
  content: [{ type: "tool-call", toolCallId: crypto.randomUUID(), toolName, input }],
  finishReason: { unified: "tool-calls", raw: "tool-calls" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 2, text: 2, reasoning: 0 },
  },
  warnings: [],
});

test("ordinary chooser recovers rejected stale refs with fresh context and independently verifies finish", async () => {
  for (const verified of [true, false]) {
    let current = page('- button "Initial-only page text" [ref=e1]');
    const dispatched: BrowserAction[] = [];
    let requests = 0;
    let checks = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (request) => {
        requests++;
        if (requests === 1) return reply("browser_action", '{"type":"click","ref":"e1"}');
        assert.ok(
          !JSON.stringify(request.prompt).includes("Initial-only page text"),
          "old full snapshots do not accumulate in model history",
        );
        if (requests === 2) {
          assert.ok(JSON.stringify(request.prompt).includes("Fresh control"));
          return reply("browser_action", '{"type":"click","ref":"e2"}');
        }
        return reply("finish", "{}");
      },
    });
    const result = await runActionToolJourney({
      goal: "Open the result",
      model,
      signal: new AbortController().signal,
      maxSteps: 5,
      session: {
        snapshot: async () => current,
        async act(action) {
          dispatched.push(action);
          if (dispatched.length === 1) {
            current = page('- button "Fresh control" [ref=e2]');
            return {
              ok: false,
              recovery: "observe",
              snapshot: current,
              message: "Stale target rejected before dispatch",
            };
          }
          current = page('- heading "Result receipt"');
          return { ok: true, snapshot: current };
        },
      },
      verify(observed) {
        checks++;
        assert.equal(observed.text, '- heading "Result receipt"');
        return verified;
      },
    });
    assert.deepEqual(dispatched, [
      { type: "click", ref: "e1" },
      { type: "click", ref: "e2" },
    ]);
    assert.equal(checks, 1);
    assert.equal(requests, 3);
    assert.equal(result.status, verified ? "done" : "handoff");
  }
});

test("an uncertain applied action stops the ordinary chooser without a duplicate mutation", async () => {
  let writes = 0;
  const current = page('- button "Save" [ref=e1]');
  const model = new MockLanguageModelV4({
    doGenerate: async () => reply("browser_action", '{"type":"click","ref":"e1"}'),
  });
  const result = await runActionToolJourney({
    goal: "Save the form",
    model,
    signal: new AbortController().signal,
    maxSteps: 5,
    session: {
      snapshot: async () => current,
      async act() {
        writes++;
        throw new Error("Observation lost after save");
      },
    },
    verify() {
      throw new Error("An uncertain result cannot be verified");
    },
  });
  assert.equal(result.status, "handoff");
  assert.match(result.reason, /uncertain/);
  assert.equal(writes, 1);
  assert.equal(model.doGenerateCalls.length, 1);
});

test("malformed tool calls retain repair feedback and observations survive context pruning", async () => {
  let current = page('- button "Open result" [ref=e1]');
  let requests = 0;
  let writes = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async (request) => {
      requests++;
      if (requests === 1) return reply("browser_action", '{"type":"click","wrong_ref":"e1"}');
      const context = JSON.stringify(request.prompt);
      assert.ok(
        context.includes("browser_action: tool error:"),
        "the next model request needs the rejected tool's error",
      );
      assert.ok(context.includes("wrong_ref"), "the model can identify its malformed argument");
      if (requests === 2) return reply("browser_action", '{"type":"click","ref":"e1"}');
      if (requests === 3) return reply("browser_observe", "{}");
      assert.ok(context.includes("browser_observe: observed current page"));
      return reply("finish", "{}");
    },
  });
  const result = await runActionToolJourney({
    goal: "Open the result",
    model,
    signal: new AbortController().signal,
    maxSteps: 5,
    session: {
      snapshot: async () => current,
      async act() {
        writes++;
        current = page('- heading "Result receipt"');
        return { ok: true, snapshot: current };
      },
    },
    verify: (observed) => observed.text === '- heading "Result receipt"',
  });
  assert.equal(result.status, "done");
  assert.equal(writes, 1);
  assert.equal(requests, 4);
});
