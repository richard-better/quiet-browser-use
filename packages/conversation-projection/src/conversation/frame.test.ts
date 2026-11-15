import { expect, test } from "bun:test";
import {
  conversationIdentityFixture,
  emptyConversationFixture,
} from "@quietlabs/durable-conversation/testing";
import { conversationPresentation, conversationCards } from "./frame";

const identity = conversationIdentityFixture;
const frame = (subscriptionId: string, sequence: number) => ({
  identity,
  subscriptionId,
  sequence,
  view: emptyConversationFixture,
  tasks: { tasks: {} },
  documents: {},
});

test("committed partial text and reasoning disappear on settled replacement, with explicit wait cards", () => {
  const partial = conversationPresentation({
    ...emptyConversationFixture,
    docs: {
      "pi.live": {
        generation: {
          attempt: 1,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Draft" },
              { type: "thinking", thinking: "Considering" },
            ],
            api: "openai-completions",
            provider: "fixture",
            model: "conversation",
            timestamp: 1,
            stopReason: "stop",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        },
      },
    },
  });
  expect(
    partial.bubbles.map(({ text, reasoning, pending }) => ({ text, reasoning, pending })),
  ).toEqual([{ text: "Draft", reasoning: "Considering", pending: true }]);
  expect(conversationPresentation(emptyConversationFixture).bubbles).toEqual([]);
  // SAFETY: the fixture models the validated decimal durable task ID and exact graph node shape from the wire.
  const taskId = 1 as import("@earendil-works/pi-durable").TaskId;
  const task = {
    id: taskId,
    kind: "pi.tool",
    conversationId: identity.conversationId,
    background: false,
    abortRequested: false,
    state: { status: "running" as const, phase: "invoke" },
    conversations: [],
  };
  const waiting = {
    ...frame("mount", 0),
    tasks: { tasks: { [taskId]: task } },
    documents: {
      wait: {
        value: {
          phase: "owner",
          taskId: 1,
          card: {
            id: "approval",
            runId: "fixture-run",
            toolCallId: "fixture-tool-call",
            status: "pending",
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_060_000,
            title: "Allow action",
            detail: "Owner decision required",
          },
        },
      },
    },
  };
  expect(conversationCards(waiting).map(({ id }) => id)).toEqual(["approval"]);
  expect(conversationCards({ ...waiting, tasks: { tasks: {} } })).toEqual([]);
  expect(
    conversationCards({
      ...waiting,
      tasks: { tasks: { [taskId]: { ...task, abortRequested: true } } },
    }),
  ).toEqual([]);
  expect(
    conversationCards({
      ...waiting,
      tasks: {
        tasks: { [taskId]: { ...task, state: { status: "completing", outcome: "completed" } } },
      },
    }),
  ).toEqual([]);
  expect(conversationCards({ ...waiting, documents: { wait: null } })).toEqual([]);
  expect(
    conversationCards({
      ...waiting,
      documents: { wait: { value: { ...waiting.documents.wait.value, phase: "answered" } } },
    }),
  ).toEqual([]);
});
