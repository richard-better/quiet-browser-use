import { expect, test } from "bun:test";
import {
  ROOT_CONVERSATION_ID,
  type DurableTaskRecord,
} from "@quietlabs/durable-conversation/contracts";
import { runStats } from "./run-stats";

function task(id: number, state: DurableTaskRecord["state"]): DurableTaskRecord {
  // SAFETY: fixture task IDs are positive durable task identifiers.
  const base = {
    id: id as DurableTaskRecord["id"],
    conversationId: ROOT_CONVERSATION_ID,
    kind: "pi.generation",
    version: 1,
    input: {},
    background: false,
    abortRequested: false,
  };
  if (state.status === "terminal" || state.status === "completing") return { ...base, state };
  return { ...base, state, memos: {} };
}

test("task stats distinguish persisted durable terminal outcomes from live work", () => {
  expect(
    runStats([
      task(1, { status: "terminal", outcome: { status: "completed", result: { entryId: 10 } } }),
      task(2, { status: "terminal", outcome: { status: "completed", result: { entryId: 11 } } }),
      task(3, { status: "terminal", outcome: { status: "aborted" } }),
      task(4, { status: "pending", checkpoint: { phase: "admitted" } }),
      task(5, { status: "running", checkpoint: { phase: "call" } }),
    ]),
  ).toEqual({ tasks: 5, live: 2, outcomes: { completed: 2, aborted: 1 } });
});
