import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserInput, BrowserResult } from "@quietlabs/browser-contract";
import { browserToolSet } from "./tool-journey";
import type { JourneyTrace } from "./gemini";

function harness(results: BrowserResult[] = [{ status: "succeeded", tabs: [] }]) {
  const dispatched: { name: string; input: BrowserInput }[] = [];
  const trace: JourneyTrace[] = [];
  const { tools, endTurn } = browserToolSet({
    trace,
    identities: ["temporary"],
    browser: {
      async execute(name, input) {
        dispatched.push({ name, input });
        return results[Math.min(dispatched.length - 1, results.length - 1)]!;
      },
    },
  });
  /** One tool call, as the model's own call reaches it: the result is the trace, not the return. */
  const call = async (name: string, input: BrowserInput) => {
    const execute = tools[name]?.execute;
    if (!execute) throw new Error(`No such tool: ${name}`);
    await execute(input, { toolCallId: name, messages: [], context: undefined });
  };
  return { call, endTurn, dispatched, trace };
}

test("a model tool call reaches the browser under its real tool name", async () => {
  const { call, dispatched, trace } = harness();
  await call("browser_manage", { operation: "tabs" });
  assert.deepEqual(dispatched, [{ name: "browser_tabs", input: {} }]);
  assert.equal(trace[0]!.tool, "browser_manage");
  assert.equal(trace[0]!.result.status, "succeeded");
});

test("a malformed call is refused as a recoverable tool error, never dispatched", async () => {
  const { call, dispatched, trace } = harness();
  await call("browser_manage", { operation: "handoff" });
  assert.deepEqual(dispatched, []);
  assert.equal(trace[0]!.result.status, "failed");
  assert.match(trace[0]!.result.message!, /Invalid browser tool input/u);
});

test("a later call in a turn that opened a tab is refused until the next turn", async () => {
  const { call, endTurn, dispatched, trace } = harness([{ status: "succeeded", tab: "tab-1" }]);
  await call("browser_manage", { operation: "open", url: "http://127.0.0.1/" });
  await call("browser_observe", { tab: "tab-1" });
  assert.deepEqual(
    dispatched.map((entry) => entry.name),
    ["browser_open"],
  );
  assert.match(trace[1]!.result.message!, /Observe current state before continuing/u);
  endTurn();
  await call("browser_observe", { tab: "tab-1" });
  assert.deepEqual(
    dispatched.map((entry) => entry.name),
    ["browser_open", "browser_observe"],
  );
});

test("an uncertain result stops the rest of the turn as well", async () => {
  const { call, dispatched, trace } = harness([
    { status: "uncertain", tab: "tab-1", message: "not verified" },
  ]);
  await call("browser_observe", { tab: "tab-1" });
  await call("browser_observe", { tab: "tab-1" });
  assert.equal(dispatched.length, 1);
  assert.equal(trace[1]!.result.status, "failed");
});
