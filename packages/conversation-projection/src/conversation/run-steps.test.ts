import { expect, test } from "bun:test";
import type { DurableEntry, DurableLiveState } from "@quietlabs/durable-conversation/contracts";
import { runSteps, runningStepText } from "./run-steps";

function entry(id: number, kind: string, fields: Partial<DurableEntry> = {}): DurableEntry {
  // SAFETY: test entries use the Pi Durable record shape with plain numeric ids.
  return { id, conversationId: 1, kind, ...fields } as DurableEntry;
}
const user = (id: number, text: string, data?: DurableEntry["data"]) =>
  // SAFETY: a user message with only the fields the helpers read.
  entry(id, "pi.user", { model: [{ role: "user", content: text }] as never, data });
const call = (id: number, callId: string, name: string, args: Record<string, string> = {}) =>
  // SAFETY: an assistant message with only the fields the helpers read.
  entry(id, "pi.assistant", {
    model: [
      { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }] },
    ] as never,
  });

test("a run's steps are the tool calls since the owner's latest input, without bookkeeping calls", () => {
  const entries = [
    user(1, "old"),
    call(2, "a", "web_search", { query: "old" }),
    user(3, "new"),
    user(4, "keep going", { continuation: true }),
    call(5, "b", "web_search", { query: "kayak" }),
    call(6, "c", "message_user", { content: "hi" }),
    call(7, "d", "browser_manage", { operation: "open", url: "https://kayak.com" }),
  ];
  // Runtime pages entries from the run's start; here that is the owner's latest input.
  expect(runSteps(entries.slice(2)).map((step) => step.id)).toEqual(["b", "d"]);
});

test("the running step reads as the work log would word it, and is absent when nothing runs", () => {
  const steps = runSteps([
    call(1, "d", "browser_manage", { operation: "open", url: "https://kayak.com/flights" }),
  ]);
  const live = (status: "running" | "done"): DurableLiveState => ({
    tools: [{ callId: "d", name: "browser_manage", status }],
  });
  expect(runningStepText(steps, live("running"))).toBe("Opening kayak.com…");
  expect(runningStepText(steps, live("done"))).toBeUndefined();
  expect(runningStepText(steps, undefined)).toBeUndefined();
});
