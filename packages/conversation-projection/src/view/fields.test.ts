/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- Test frames are hand-built Pi Durable records. */
import { expect, test } from "bun:test";
import type {
  DurableConversationSummary,
  DurableEntry,
} from "@quietlabs/durable-conversation/contracts";
import { chatViewSchema } from "@quietlabs/contract/conversation-view";
import { routeConversationId, type ConversationFrame } from "../conversation/frame";
import { projectTurns } from "./test-fixtures/project-turns";

const identity = {
  ownerId: "owner",
  datasetId: "dataset",
  conversationKey: "chat",
  conversationId: routeConversationId(4),
};
const summary: DurableConversationSummary = {
  ...identity,
  metadata: { title: "Kayak", archived: false },
  message_count: 1,
};

function entry(id: number, kind: string, fields: Partial<DurableEntry> = {}): DurableEntry {
  return { id, conversationId: 4, kind, ...fields } as DurableEntry;
}

function frame(
  entries: DurableEntry[],
  documents: ConversationFrame["documents"],
  tasks: ConversationFrame["tasks"] = { tasks: {} },
): ConversationFrame {
  return {
    identity,
    subscriptionId: "test",
    sequence: 0,
    view: {
      conversation: { id: 4 },
      entries,
      docs: {
        "pi.live": { run: { taskId: 9, inputs: [] } },
        "pi.inbox": { items: [] },
        "pi.agent": { model: { provider: "google", modelId: "flash" }, cwd: "/workspace" },
      },
    },
    tasks,
    documents,
  } as unknown as ConversationFrame;
}

const brief = "Find flights to Tokyo under 700 EUR.";
const workingContext = `${brief}\n\nThe browser is open:\n--- page snapshot ---\n- generic [ref=e1]`;

test("a helper's chat opens with its brief, not the context its model was given", () => {
  const { items, fields } = projectTurns({
    summary,
    frame: frame(
      [
        entry(1, "pi.user", {
          model: [{ role: "user", content: workingContext, timestamp: 1 }] as never,
        }),
      ],
      {
        "quiet.child-assignment": {
          value: {
            id: "thread:4",
            coordinatorTaskId: 7,
            parentConversationId: 1,
            childConversationId: 4,
            title: "Kayak",
            task: brief,
            role: { name: "browser", access: "public", tools: null, model: null, thinking: null },
            scope: { workspace: "/workspace" },
          },
        },
        "quiet.child-state": { status: "running", reports: [] },
      } as unknown as ConversationFrame["documents"],
    ),
  });
  const chat = { items, ...fields };
  expect(chatViewSchema.parse(chat)).toEqual(chat);
  expect(items[0]).toMatchObject({ kind: "owner", text: brief });
  expect(JSON.stringify(chat)).not.toContain("page snapshot");
  expect(fields.helper).toMatchObject({ id: "chat:4", parent: "chat", state: "running" });
  expect(fields.run?.status).toBe("running");
});

test("an approval waiting on the owner shows its card and what answering names, not its evidence", () => {
  const card = {
    id: "approval-1",
    runId: "run:1",
    toolCallId: "call-1",
    title: "Send email to Anna",
    detail: '{"to":"anna@example.com"}',
    status: "pending",
    createdAt: 1,
    policy: {
      version: 1,
      mode: "smart",
      actionDigest: "d".repeat(64),
      source: "smart-reviewer",
      reason: "The recipient is new.",
      ownerRequested: false,
      signals: ["unknown-recipient"],
      signalReasons: [
        { id: "unknown-recipient", reason: "anna@example.com has not been approved before." },
      ],
      tier: "critical",
      disposition: "confirm",
    },
  };
  const { fields } = projectTurns({
    summary: { ...summary, conversationId: routeConversationId(1) },
    frame: {
      ...frame(
        [
          entry(1, "pi.user", {
            conversationId: routeConversationId(1),
            model: [{ role: "user", content: "Email Anna", timestamp: 1 }] as never,
          }),
          entry(2, "quiet.approval-decision", {
            conversationId: routeConversationId(1),
            byTaskId: 12,
            data: {
              value: {
                card,
                reviewRequest: { untrustedContext: "the whole conversation" },
                reviewResult: { attempts: [] },
              },
            },
          } as never),
        ],
        {
          "approval:12": { value: { phase: "owner", taskId: 12, card } },
        } as unknown as ConversationFrame["documents"],
        {
          tasks: {
            "12": {
              id: 12,
              kind: "pi.tool",
              conversationId: 1,
              abortRequested: false,
              state: { status: "running" },
            },
          },
        } as unknown as ConversationFrame["tasks"],
      ),
      identity: { ...identity, conversationId: routeConversationId(1) },
    },
  });
  expect(fields.approvals).toEqual([
    {
      id: "approval-1",
      title: "Send email to Anna",
      detail: '{"to":"anna@example.com"}',
      wait: 12,
      digest: "d".repeat(64),
      reason: "The recipient is new.",
      signals: ["anna@example.com has not been approved before."],
      tier: "critical",
      confirm: true,
    },
  ]);
  const wire = JSON.stringify(fields);
  expect(wire).not.toContain("untrustedContext");
  expect(wire).not.toContain("smart-reviewer");
});

test("a compaction shows where it happened, with the summary that stands for what came before", () => {
  const summaryText = "## Goal\nFind a kayak rental near Lake Bled.";
  // The owner-statement ledger Quiet keeps for the next compaction is for the model, not the owner.
  const ledger = '<quiet-owner-context>\n["Find a kayak rental"]\n</quiet-owner-context>';
  const { items } = projectTurns({
    summary,
    frame: frame(
      [
        entry(1, "pi.user", {
          model: [{ role: "user", content: "Find a kayak rental", timestamp: 1 }] as never,
        }),
        entry(2, "pi.assistant", {
          model: [
            { role: "assistant", content: [{ type: "text", text: "Two shops." }], timestamp: 2 },
          ] as never,
        }),
        entry(3, "pi.compaction", {
          model: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summaryText}\n\n${ledger}\n</summary>`,
                },
              ],
              timestamp: 3,
            },
          ] as never,
          data: { reason: "manual" } as never,
        }),
      ],
      {},
    ),
  });
  expect(items.map((item) => item.kind)).toEqual(["owner", "reply", "compaction"]);
  expect(items[2]).toEqual({
    kind: "compaction",
    key: "entry:3:0",
    summary: summaryText,
    at: 3000,
  });
});

test("a compaction measures Quiet's context before it, even in an earlier turn, and after it", () => {
  const usage = (input: number, cacheRead: number, output: number) => ({
    input,
    output,
    cacheRead,
    cacheWrite: 0,
  });
  const { items } = projectTurns({
    summary,
    frame: frame(
      [
        entry(1, "pi.user", {
          model: [{ role: "user", content: "Find a kayak rental", timestamp: 1 }] as never,
        }),
        entry(2, "pi.assistant", {
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Two shops." }],
              usage: usage(20_000, 160_000, 2_000),
              timestamp: 2,
            },
          ] as never,
        }),
        entry(3, "pi.user", {
          model: [{ role: "user", content: "Book the cheaper one", timestamp: 3 }] as never,
        }),
        entry(4, "pi.compaction", {
          model: [
            {
              role: "user",
              content: [{ type: "text", text: "<summary>\nKayak shops near Bled.\n</summary>" }],
              timestamp: 4,
            },
          ] as never,
          data: { reason: "threshold" } as never,
        }),
        entry(5, "pi.assistant", {
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Booked." }],
              usage: usage(4_000, 20_000, 300),
              timestamp: 5,
            },
          ] as never,
        }),
      ],
      {},
    ),
  });
  expect(items.find((item) => item.kind === "compaction")).toMatchObject({
    tokensBefore: 182_000,
    tokensAfter: 24_000,
  });
});
