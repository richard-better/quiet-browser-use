/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- Test frames are hand-built Pi Durable records. */
import { describe, expect, test } from "bun:test";
import type {
  DurableConversationSummary,
  DurableEntry,
} from "@quietlabs/durable-conversation/contracts";
import { answerContent, helperTabId } from "@quietlabs/contract";
import { projectQuietMessageAuthorship } from "../snapshot/authorship";
import { isRuntimeNotice } from "../messages/presentation";
import { routeConversationId, type ConversationFrame } from "./frame";
import { messagePosition, durableThreadId, threadTarget, projectConversation } from "./projection";
import { runDiagnostics, runDiagnosticsLines } from "../snapshot/run-diagnostics";

const identity = {
  ownerId: "owner",
  datasetId: "dataset",
  conversationKey: "chat",
  conversationId: routeConversationId(1),
};
const summary: DurableConversationSummary = {
  ...identity,
  metadata: { title: "Weather", archived: false, pinned: true },
  message_count: 2,
  preview: "What is the weather?",
  latest_assistant_preview: "Sunny.",
  last_message_at: 3_000,
  started_by: "owner",
};

function entry(id: number, kind: string, fields: Partial<DurableEntry> = {}): DurableEntry {
  // SAFETY: test entries use the Pi Durable record shape with plain numeric ids.
  return { id, conversationId: 1, kind, ...fields } as DurableEntry;
}

function frame(
  entries: DurableEntry[],
  extra: {
    live?: object;
    inbox?: object;
    documents?: ConversationFrame["documents"];
    tasks?: object;
  } = {},
): ConversationFrame {
  // SAFETY: test frames carry the documents the projection reads in their Pi Durable shapes.
  return {
    identity,
    subscriptionId: "test",
    sequence: 0,
    view: {
      conversation: { id: 1 },
      entries,
      docs: {
        "pi.live": extra.live ?? {},
        "pi.inbox": extra.inbox ?? { items: [] },
        "pi.agent": {
          model: { provider: "openai-codex", modelId: "gpt-6-luna" },
          thinkingLevel: "high",
          cwd: "/workspace",
        },
      },
    },
    tasks: extra.tasks ?? { tasks: {} },
    documents: extra.documents ?? {},
  } as unknown as ConversationFrame;
}

const user = (id: number, text: string, timestamp: number) =>
  entry(id, "pi.user", { model: [{ role: "user", content: text, timestamp }] as never });
const toolCall = (id: number, callId: string, timestamp: number) =>
  entry(id, "pi.assistant", {
    model: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Checking the forecast" },
          { type: "toolCall", id: callId, name: "bash", arguments: { command: "forecast" } },
        ],
        stopReason: "toolUse",
        timestamp,
      },
    ] as never,
  });
const toolResult = (id: number, callId: string, timestamp: number) =>
  entry(id, "pi.tool-result", {
    model: [
      {
        role: "toolResult",
        toolCallId: callId,
        toolName: "bash",
        content: [{ type: "text", text: "sunny" }],
        isError: false,
        timestamp,
      },
    ] as never,
  });
const reply = (id: number, text: string, timestamp: number, stopReason = "stop") =>
  entry(id, "pi.assistant", {
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason,
        errorMessage: stopReason === "error" ? "Provider failed" : undefined,
        timestamp,
      },
    ] as never,
  });

describe("thread ids", () => {
  test("a root conversation is its key and a child adds its Pi Durable id", () => {
    expect(durableThreadId(identity)).toBe("chat");
    expect(durableThreadId({ conversationKey: "chat", conversationId: 4 })).toBe("chat:4");
    expect(threadTarget("chat:4")).toEqual({ conversationKey: "chat", conversationId: 4 });
    expect(threadTarget("3f2a-key")).toEqual({
      conversationKey: "3f2a-key",
      conversationId: 1,
    });
  });

  test("a catalog record previews the conversation and hides children from the chat list", () => {
    expect(projectConversation({ summary }).thread).toMatchObject({
      id: "chat",
      title: "Weather",
      pinned: true,
      activity: { messageCount: 2, opening: "What is the weather?", latestReply: "Sunny." },
    });
    expect(
      projectConversation({ summary: { ...summary, conversationId: routeConversationId(3) } })
        .thread,
    ).toMatchObject({
      id: "chat:3",
      source: "helper",
      sourceId: "chat",
      visibility: "background",
    });
  });

  test("a catalog record carries the conversation's own approval choices", () => {
    expect(projectConversation({ summary }).thread.approvalMode).toBeUndefined();
    expect(
      projectConversation({
        summary: { ...summary, approvalMode: "yolo", approvalEscalation: "ask" },
      }).thread,
    ).toMatchObject({ approvalMode: "yolo", approvalEscalation: "ask" });
  });

  test("a chat the catalog says a run started carries that start", () => {
    const started_from = {
      kind: "schedule",
      id: "schedule-1",
      name: "Morning",
      runId: "run-1",
      homeThreadId: "chat",
      createdAt: 9,
    } as const;
    const record = projectConversation({
      summary: { ...summary, conversationKey: "thread-1", started_from },
    }).thread;
    expect(record).toMatchObject({ id: "thread-1", startedFrom: started_from });
    expect(record.visibility).toBeUndefined();
  });

  test("a thread a schedule or signal started names what started it, with its trigger", () => {
    const startedFrom = {
      kind: "schedule",
      id: "schedule-email",
      name: "Email triage",
      runId: "run-9",
      homeThreadId: "thread-1",
      createdAt: 50,
      trigger: { kind: "email", from: "Gábor", subject: "Boiler service" },
    } as const;
    const record = projectConversation({
      summary,
      frame: frame([], { documents: { "quiet.owner-thread": { startedFrom } } }),
    }).thread;
    expect(record.startedFrom).toEqual(startedFrom);
    expect(projectConversation({ summary }).thread.startedFrom).toBeUndefined();
  });
});

describe("message positions", () => {
  test("a reply's message id names its entry and model message", () => {
    const answer = entry(4, "pi.assistant", {
      model: [
        { role: "assistant", content: [{ type: "text", text: "First" }], timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "Second" }], timestamp: 2 },
      ] as never,
    });
    const { messages } = projectConversation({ summary, frame: frame([answer]) });
    const second = messages.find(({ content }) => content === "Second");
    expect(messagePosition(second!.id)).toEqual({ entryId: 4, messageIndex: 1 });
    expect(messagePosition("approval:send:denied")).toBeUndefined();
  });
});

describe("helpers", () => {
  test("Quiet's own specialized work is not listed as a helper", () => {
    const child = (id: number, purpose: string | undefined) => ({
      [`child:${id}:assignment`]: {
        value: {
          id: `thread:${id}`,
          coordinatorTaskId: 7,
          parentConversationId: 1,
          childConversationId: id,
          title: purpose ?? "Research",
          task: "Look into it",
          purpose,
          role: {
            name: purpose ?? "researcher",
            access: "public",
            tools: null,
            model: null,
            thinking: null,
          },
          scope: { workspace: "/workspace" },
        },
      },
      [`child:${id}:state`]: { status: "running", reports: [] },
    });
    const { children } = projectConversation({
      summary,
      frame: frame([user(1, "Look into it", 1)], {
        documents: {
          ...child(2, undefined),
          ...child(3, "title"),
        } as unknown as ConversationFrame["documents"],
      }),
    });
    expect(children.map(({ id }) => id)).toEqual(["chat:2"]);
  });

  const kayak = (extra: ConversationFrame["documents"] = {}) =>
    ({
      "child:4:assignment": {
        value: {
          id: "native:7",
          coordinatorTaskId: 7,
          parentConversationId: 1,
          childConversationId: 4,
          title: "Kayak",
          task: "Find flights",
          role: { name: "browser", access: "public", tools: null, model: null, thinking: null },
          scope: { workspace: "/workspace" },
        },
      },
      "child:4:state": { status: "running", reports: [] },
      ...extra,
    }) as unknown as ConversationFrame["documents"];

  test("helper tools name a helper by its thread", () => {
    const start = entry(2, "pi.assistant", {
      model: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "start", name: "thread_start", arguments: {} }],
        },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "wait",
              name: "thread_wait",
              arguments: { threads: ["native:7"] },
            },
          ],
        },
      ] as never,
    });
    const started = entry(3, "pi.tool-result", {
      model: [
        {
          role: "toolResult",
          toolCallId: "start",
          toolName: "thread_start",
          content: [{ type: "text", text: '{"thread":"native:7","running":["native:7"]}' }],
        },
      ] as never,
    });
    const { messages } = projectConversation({
      summary,
      frame: frame([user(1, "Find flights", 1), start, started], { documents: kayak() }),
    });
    expect(
      messages.flatMap(({ toolName, toolInput, content }) =>
        toolName ? [{ toolName, toolInput, content }] : [],
      ),
    ).toEqual([
      { toolName: "thread_start", toolInput: {}, content: "" },
      { toolName: "thread_wait", toolInput: { threads: ["chat:4"] }, content: "" },
      {
        toolName: "thread_start",
        toolInput: undefined,
        content: '{"thread":"chat:4","running":["chat:4"]}',
      },
    ]);
  });

  test("a helper holds the tab it browses, as its parent's browser lists it", () => {
    const { children } = projectConversation({
      summary,
      frame: frame([user(1, "Find flights", 1)], {
        documents: kayak({
          "child:4:browser-binding": { tab: "k1", url: "https://www.kayak.com" },
        }),
      }),
    });
    expect(children[0]?.helper?.tabs).toEqual([helperTabId(4, "k1")]);
  });

  test("a helper's report reads as a report from the helper, not as the owner's message", () => {
    const report = entry(2, "pi.user", {
      model: [
        {
          role: "user",
          content: JSON.stringify({
            origin: "helper",
            thread: "native:7",
            report: { status: "needs_owner", answer: "A robot check is blocking.", tab: "k1" },
          }),
          timestamp: 2,
        },
      ] as never,
    });
    const { messages, runs } = projectConversation({
      summary,
      frame: frame([user(1, "Find flights", 1), report], { documents: kayak() }),
    });
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      origin: { actor: "agent", trigger: "internal", label: "Report from Kayak" },
      content:
        '[Report from helper "Kayak" (chat:4), status needs_owner]\nA robot check is blocking.' +
        `\nIt holds tab ${helperTabId(4, "k1")} while it waits; stopping it gives the tab back to you.` +
        "\nIt is waiting for your reply: answer with thread_message to chat:4, or stop it with thread_stop." +
        "\nTell the owner only what they need to know or do now. If this report needs nothing from them, deal with the helper and end your turn without a message to the owner.",
    });
    expect(runs.map(({ trigger }) => trigger)).toEqual(["user", "agent"]);
  });

  test("a helper's report waiting in the inbox is marked as Quiet's own, not the owner's message", () => {
    const projection = projectConversation({
      summary,
      frame: frame([user(1, "Find flights", 1_000)], {
        live: { run: { taskId: 9, inputs: [1] } },
        documents: kayak(),
        inbox: {
          items: [
            {
              id: 7,
              mode: "steer",
              content: JSON.stringify({
                origin: "helper",
                thread: "native:7",
                report: { status: "blocked", answer: "A robot check is blocking." },
              }),
            },
            { id: 8, mode: "followUp", content: "Then book it" },
          ],
        },
      }),
      submissions: new Map([[8, "request-8"]]),
    });
    expect(projection.thread.inbox).toEqual([
      expect.objectContaining({
        runId: "submission:7",
        origin: { actor: "agent", trigger: "internal", label: "Report from Kayak" },
      }),
      expect.not.objectContaining({ origin: expect.anything() }),
    ]);
    expect(projection.thread.inbox?.[0]?.content).not.toContain('"origin"');
  });

  test("a helper opened at its own address is a helper of its parent", () => {
    const helper = frame([user(1, "Find flights", 1)], {
      documents: {
        "quiet.child-assignment": {
          value: {
            id: "thread:4",
            coordinatorTaskId: 7,
            parentConversationId: 1,
            childConversationId: 4,
            title: "Kayak",
            task: "Find flights",
            role: { name: "browser", access: "public", tools: null, model: null, thinking: null },
            scope: { workspace: "/workspace" },
          },
        },
        "quiet.child-state": { status: "running", reports: [] },
      } as unknown as ConversationFrame["documents"],
    });
    const { thread } = projectConversation({
      summary: { ...summary, conversationId: routeConversationId(4) },
      frame: { ...helper, identity: { ...identity, conversationId: routeConversationId(4) } },
    });
    expect(thread).toMatchObject({
      id: "chat:4",
      title: "Kayak",
      sourceId: "chat",
      helper: { role: "browser", state: "running", depth: 1 },
    });
  });
});

describe("Quiet's reactions", () => {
  test("show on the owner's message Quiet reacted to", () => {
    const { messages } = projectConversation({
      summary,
      frame: frame([user(1, "Thanks", 1), user(2, "Bye", 2)], {
        documents: { "quiet.reactions": { messages: { "1:0": "👍" } } },
      }),
    });
    expect(messages.map(({ content, reactions }) => ({ content, reactions }))).toEqual([
      { content: "Thanks", reactions: [{ author: "assistant", emoji: "👍" }] },
      { content: "Bye", reactions: undefined },
    ]);
  });

  test("show the owner's reaction on a reply and Quiet's on a tool result", () => {
    const { messages } = projectConversation({
      summary,
      frame: frame(
        [
          user(1, "Forecast?", 1),
          toolCall(2, "call", 2),
          toolResult(3, "call", 3),
          reply(4, "Sunny.", 4),
        ],
        {
          documents: {
            "quiet.reactions": { messages: { "3:0": "🎉" }, owner: { "4:0": "❤️" } },
          },
        },
      ),
    });
    expect(
      messages
        .filter(({ reactions }) => reactions)
        .map(({ kind, reactions }) => ({ kind, reactions })),
    ).toEqual([
      { kind: "tool-end", reactions: [{ author: "assistant", emoji: "🎉" }] },
      { kind: "text", reactions: [{ author: "user", emoji: "❤️" }] },
    ]);
  });
});

describe("a final answer after message_user", () => {
  const outreach = (id: number, content: string, at: number) =>
    entry(id, "quiet.owner-message", { data: { content, createdAt: at } } as Partial<DurableEntry>);
  const texts = (entries: DurableEntry[]) =>
    projectConversation({ summary, frame: frame(entries) })
      .messages.filter(({ role }) => role === "assistant")
      .map(({ content }) => content);

  test.each([
    ["REVISED", ["REVISED"]],
    ["Additional detail.", ["REVISED", "Additional detail."]],
  ])("shows %p without repeating the run's message", (answer, expected) => {
    const run = [user(1, "Revise it", 1), outreach(2, "REVISED", 2), reply(3, answer, 3)];
    expect(texts(run)).toEqual(expected);
    // A later run saying the same again is a new answer.
    expect(texts([...run, user(4, "Again", 4), reply(5, answer, 5)])).toEqual([
      ...expected,
      answer,
    ]);
  });
});

describe("outreach attention", () => {
  test("an unread outreach names the message that reading marks it read through", () => {
    const outreach = entry(3, "quiet.owner-message", {
      data: { content: "Your flight moved.", createdAt: 3 },
    } as Partial<DurableEntry>);
    const { thread } = projectConversation({
      summary,
      frame: frame([user(1, "Watch my flight", 1), outreach]),
    });
    expect(thread.activity?.attention).toMatchObject({
      unreadOutreach: 1,
      latestOutreachId: "entry:3:0",
    });
  });

  test("of a conversation that is not open comes from the catalog", () => {
    const record = projectConversation({
      summary: { ...summary, attention: { approvals: 1, questions: 0, unreadOutreachEntryId: 3 } },
    }).thread;
    expect(record.activity?.attention).toEqual({
      approvals: 1,
      questions: 0,
      unreadOutreach: 1,
      latestOutreachId: "entry:3:0",
    });
    expect(projectConversation({ summary }).thread.activity?.attention).toBeUndefined();
  });

  test("a reader report keeps its label and shows it repeats what Quiet read", () => {
    const report = entry(2, "quiet.owner-message", {
      data: {
        content: "[Reader result: ...]",
        createdAt: 2,
        label: "Reader report",
        provenance: "external",
      },
    } as Partial<DurableEntry>);
    const { messages } = projectConversation({ summary, frame: frame([report]) });
    expect(messages[0]).toMatchObject({
      origin: { label: "Reader report" },
      provenance: "external",
    });
  });
});

describe("browser control", () => {
  test("the owner taking a tab and Quiet taking it back read as conversation events", () => {
    const notice = (id: number, actor: string, title: string | null) =>
      entry(id, "quiet.browser-notice", {
        data: { actor, tab: "k1", title, createdAt: id },
      } as Partial<DurableEntry>);
    const { messages } = projectConversation({
      summary,
      frame: frame([
        user(1, "Book it", 1),
        notice(2, "human", "Checkout"),
        notice(3, "quiet", null),
      ]),
    });
    expect(
      messages.slice(1).map(({ role, content, origin }) => ({ role, content, origin })),
    ).toEqual([
      {
        role: "system",
        content: 'You took over the browser tab "Checkout".',
        origin: {
          actor: "human",
          trigger: "internal",
          triggerId: "k1",
          label: "You took over the browser tab",
        },
      },
      {
        role: "system",
        content: "Quiet took back the browser tab.",
        origin: {
          actor: "quiet",
          trigger: "internal",
          triggerId: "k1",
          label: "Quiet took back the browser tab",
        },
      },
    ]);
  });
});

describe("browser hand-back", () => {
  test("Quiet carrying on after the owner returns a tab reads as Quiet's, not the owner's", () => {
    const text =
      "Quiet browser control update: The owner returned browser tab k1 to Quiet. Observe its current state and continue the user's current task in this conversation. Do not repeat completed actions.";
    const { messages } = projectConversation({
      summary,
      frame: frame([user(1, "Book it", 1), user(2, text, 2)]),
    });
    expect(messages[1]).toMatchObject({
      role: "user",
      content: text,
      origin: { actor: "quiet", trigger: "internal", label: "Browser control returned" },
    });
  });
});

describe("run diagnostics", () => {
  test("show how the run stopped, what it ran on, its retries, its model window and its tokens", () => {
    const answer = entry(2, "pi.assistant", {
      byTaskId: 7 as never,
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Sunny." }],
          stopReason: "stop",
          timestamp: 2,
          api: "openai-completions",
          provider: "fixture",
          model: "fixture-model",
          usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 },
        },
      ] as never,
    });
    const { runs } = projectConversation({
      summary,
      frame: frame([user(1, "Forecast?", 1), answer], {
        documents: {
          "quiet.run-records": {
            runs: {
              "task:7": {
                modelRetries: 2,
                contextWindow: 10_000,
                configuration: {
                  model: "fixture/fixture-model",
                  reasoning: "high",
                  tools: ["read"],
                  adapter: { name: "pi-durable", version: "1.0.2" },
                  observedAt: 2,
                  attempt: 3,
                },
              },
              "entry:1": { stopReason: "inactivity-timeout" },
            },
          },
        },
      }),
    });
    const lines = runDiagnosticsLines(runDiagnostics(runs[0]!));
    expect(lines).toContain("Stopped: The run stopped responding (inactivity-timeout)");
    expect(lines).toContain("Model retries: 2");
    expect(lines).toContain("Ran on: fixture/fixture-model, reasoning high");
    expect(lines.join("\n")).toContain("Tokens:");
    expect(runs[0]!.context).toEqual({
      contextWindow: 10_000,
      compactions: 0,
      droppedToolHistoryCharacters: 0,
    });
  });

  test("show a background run's delivery, its model fallback, failed reviews, compactions and dropped tool history", () => {
    const answer = (id: number, task: number) =>
      entry(id, "pi.assistant", {
        byTaskId: task as never,
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Done." }],
            stopReason: "stop",
            timestamp: id,
          },
        ] as never,
      });
    const first = {
      background: true,
      reviewerFallbacks: { timeout: 1 },
      compactions: [9],
      droppedToolHistoryCharacters: 400,
    };
    const records = (delivered: boolean) => ({
      "quiet.run-records": {
        runs: {
          "task:7": delivered ? { ...first, delivered: true } : first,
          "task:8": {
            background: true,
            reviewerFallbacks: { timeout: 1, "provider-error": 2 },
            compactions: [9, 11],
            droppedToolHistoryCharacters: 1_200,
            modelFallback: {
              from: "google/gemini-flash",
              failed: ["google/gemini-flash"],
              to: "openai-codex/luna",
              reason: "quota exceeded",
              at: 3,
            },
          },
        },
      },
    });
    const project = (delivered: boolean) =>
      projectConversation({
        summary,
        frame: frame([user(1, "Check the flights", 1), answer(2, 7), answer(3, 8)], {
          documents: records(delivered),
        }),
      }).runs[0]!;
    const run = project(true);
    expect(run.delivery).toBe("delivered");
    expect(project(false).delivery).toBe("silent");
    const lines = runDiagnosticsLines(runDiagnostics(run));
    expect(lines).toContain("Delivery: sent you a message");
    expect(lines).toContain("Model fallback: google/gemini-flash to openai-codex/luna");
    expect(lines).toContain("Reviewer failures: timeout 2, provider-error 2");
    expect(lines).toContain("Compactions: 2");
    expect(lines).toContain("Past tool results dropped: 1,200 characters");
  });

  test("leave out delivery for a run in the owner's own chat", () => {
    const { runs } = projectConversation({
      summary,
      frame: frame([user(1, "Forecast?", 1), reply(2, "Sunny.", 2)], {
        documents: { "quiet.run-records": { runs: { "entry:1": { modelRetries: 1 } } } },
      }),
    });
    expect(runs[0]!.delivery).toBeUndefined();
  });
});

describe("feedback notes", () => {
  test("name the reply they refer to", () => {
    const { thread, messages } = projectConversation({
      summary,
      frame: frame([user(1, "Forecast?", 1), reply(2, "Sunny.", 2)], {
        documents: {
          "quiet.feedback": {
            notes: [{ id: "note", text: "Too short.", createdAt: 3, messageId: "2:0" }],
          },
        },
      }),
    });
    const answer = messages.find(({ content }) => content === "Sunny.")!;
    expect(thread.feedback).toEqual([
      { id: "note", text: "Too short.", createdAt: 3, messageId: answer.id },
    ]);
  });

  test("of a conversation that is not open come from the catalog", () => {
    const listed = {
      ...summary,
      feedback: [{ id: "note", text: "Too short.", createdAt: 3, messageId: "2:0" }],
    };
    expect(projectConversation({ summary: listed }).thread.feedback).toEqual([
      { id: "note", text: "Too short.", createdAt: 3 },
    ]);
    // The open conversation's own notes replace what the catalog last listed.
    expect(projectConversation({ summary: listed, frame: frame([]) }).thread.feedback).toBe(
      undefined,
    );
  });
});

describe("connect offer outcomes", () => {
  test("keep the label of what the owner chose", () => {
    const { messages } = projectConversation({
      summary,
      frame: frame([
        user(1, "I connected Strava in Quiet.", 1),
        user(2, "I declined connecting Notion.", 2),
        user(3, "Connecting Gmail failed: Gmail rejected the sign-in.", 3),
        user(4, "I connected the dots", 4),
      ]),
    });
    expect(messages.map(({ origin }) => origin?.label)).toEqual([
      "Connected Strava",
      "Declined connecting Notion",
      "Connecting Gmail failed",
      undefined,
    ]);
  });
});

describe("Quiet's own notices", () => {
  test("a labelled runtime notice shows as a notice, not as Quiet's words", () => {
    const { messages } = projectConversation({
      summary,
      frame: frame([
        entry(2, "quiet.owner-message", {
          data: {
            content: "New destination: this is the first time a task has sent to anna@example.com.",
            createdAt: 2,
            author: "runtime",
            label: "New destination",
          },
        } as Partial<DurableEntry>),
        entry(3, "quiet.owner-message", {
          data: { content: "Your flight moved.", createdAt: 3 },
        } as Partial<DurableEntry>),
      ]),
    });
    expect(
      messages.map((message) =>
        isRuntimeNotice({
          role: "assistant",
          content: message.content,
          authorship: projectQuietMessageAuthorship(message),
        }),
      ),
    ).toEqual([true, false]);
  });
});

describe("answers to asks", () => {
  const askCall = (
    id: number,
    callId: string,
    args: { message: string; choices?: string[] },
    timestamp: number,
  ) =>
    entry(id, "pi.assistant", {
      model: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: callId, name: "ask_user", arguments: args }],
          stopReason: "toolUse",
          timestamp,
        },
      ] as never,
    });
  // The ask is known by its ask_user call's task: the result that closes the call names it.
  const askResult = (id: number, callId: string, task: number, timestamp: number) =>
    entry(id, "pi.tool-result", {
      byTaskId: task as never,
      model: [
        {
          role: "toolResult",
          toolCallId: callId,
          toolName: "ask_user",
          content: [{ type: "text", text: `Asked (ask ${task}).` }],
          isError: false,
          timestamp,
        },
      ] as never,
    });
  // An answer is an owner input: its bubble shows the owner's words, and the model reads the question too.
  const answer = (id: number, ask: string, text: string, timestamp: number) =>
    entry(id, "pi.user", {
      model: [
        {
          role: "user",
          content: answerContent(ask, "Which color?", text),
          timestamp,
        },
      ] as never,
    });

  test("show the owner's own words, not the question-naming text Quiet reads", () => {
    const { messages } = projectConversation({
      summary,
      frame: frame([
        askCall(1, "ask-1", { message: "Which color?", choices: ["Red", "Blue"] }, 1),
        askResult(2, "ask-1", 7, 2),
        answer(3, "7", "Blue", 3),
      ]),
    });
    expect(messages.filter(({ role }) => role === "user").map(({ content }) => content)).toEqual([
      "Blue",
    ]);
  });

  test("the thread's question count is the asks Quiet waits on, and it stops once answered", () => {
    const asking = [
      askCall(1, "ask-1", { message: "Which color?", choices: ["Red", "Blue"] }, 1),
      askResult(2, "ask-1", 7, 2),
      answer(3, "7", "Blue", 3),
      askCall(4, "ask-2", { message: "Which size?" }, 4),
      askResult(5, "ask-2", 8, 5),
    ];
    const live = (
      tools: { callId: string; name: string; taskId: number; status: "running" }[],
    ) => ({ run: { taskId: 9, inputs: [1] }, tools });
    expect(
      projectConversation({ summary, frame: frame(asking, { live: live([]) }) }).thread.activity
        ?.attention?.questions,
    ).toBe(0);
    expect(
      projectConversation({
        summary,
        frame: frame(asking, {
          live: live([{ callId: "wait", name: "ask_user_wait", taskId: 30, status: "running" }]),
        }),
      }).thread.activity?.attention?.questions,
    ).toBe(1);
    expect(
      projectConversation({ summary, frame: frame(asking, { live: {} }) }).thread.activity
        ?.attention?.questions,
    ).toBe(1);
  });
});

describe("projectConversation", () => {
  test("a finished run shows its prompt, reasoning, tool work and reply in order", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "What is the weather?", 1_000),
        toolCall(2, "call-1", 1_100),
        toolResult(3, "call-1", 1_200),
        reply(4, "Sunny.", 1_300),
      ]),
    });
    expect(
      projection.messages.map(({ role, kind, content, toolCallId, runId }) => [
        role,
        kind,
        content,
        toolCallId,
        runId,
      ]),
    ).toEqual([
      ["user", "text", "What is the weather?", undefined, "run:1"],
      ["assistant", "thinking", "Checking the forecast", undefined, "run:1"],
      ["assistant", "tool-start", "", "call-1", "run:1"],
      ["tool", "tool-end", "sunny", "call-1", "run:1"],
      ["assistant", "text", "Sunny.", undefined, "run:1"],
    ]);
    expect(projection.runs).toEqual([
      expect.objectContaining({
        id: "run:1",
        status: "completed",
        promptMessageId: "entry:1:0",
        createdAt: 1_000,
        updatedAt: 1_300,
      }),
    ]);
    expect(projection.thread).toMatchObject({
      model: "openai-codex/gpt-6-luna",
      reasoning: "high",
      workspace: "/workspace",
    });
  });

  test("what a rewind took out is no longer in the conversation", () => {
    const shown = (projection: ReturnType<typeof projectConversation>) =>
      projection.messages.map(({ role, content }) => [role, content]);
    const entries = [
      user(1, "First", 1_000),
      reply(2, "One", 1_100),
      user(3, "Second", 1_200),
      reply(4, "Two", 1_300),
      entry(5, "quiet.rewind", { data: { from: 3, through: 4 } }),
      user(6, "Third", 1_400),
      reply(7, "Three", 1_500),
    ];
    const projection = projectConversation({ summary, frame: frame(entries) });
    expect(shown(projection)).toEqual([
      ["user", "First"],
      ["assistant", "One"],
      ["user", "Third"],
      ["assistant", "Three"],
    ]);
    expect(projection.runs.map(({ id }) => id)).toEqual(["run:1", "run:6"]);
    // The same holds when the removed messages arrive in an older history page.
    expect(
      shown(
        projectConversation({
          summary,
          frame: frame(entries.slice(4)),
          history: { items: entries.slice(0, 4).reverse(), attachments: {} },
        }),
      ),
    ).toEqual(shown(projection));
  });

  test("a run sent from this device keeps the request id its sender streams", () => {
    const aliases = new Map<number, string>();
    const running = projectConversation({
      summary,
      frame: frame([user(1, "Hi", 1_000)], {
        live: {
          run: { taskId: 9, inputs: [42] },
          generation: { attempt: 1, message: { content: [{ type: "text", text: "Hel" }] } },
        },
      }),
      submissions: new Map([[42, "request-1"]]),
      aliases,
    });
    expect(running.runs).toEqual([
      expect.objectContaining({ id: "request-1", status: "running", partialContent: "" }),
    ]);
    expect(running.messages[0]?.id).toBe("message:request-1");
    for (const [entryId, request] of running.learnedAliases) aliases.set(entryId, request);
    const finished = projectConversation({
      summary,
      frame: frame([user(1, "Hi", 1_000), reply(2, "Hello", 1_100)]),
      aliases,
    });
    expect(finished.runs).toEqual([
      expect.objectContaining({ id: "request-1", status: "completed" }),
    ]);
  });

  test("failed and stopped replies end their runs that way", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "One", 1_000),
        reply(2, "", 1_100, "error"),
        user(3, "Two", 1_200),
        reply(4, "Partial", 1_300, "aborted"),
      ]),
    });
    expect(projection.runs.map(({ status, error }) => [status, error])).toEqual([
      ["failed", "Provider failed"],
      ["cancelled", undefined],
    ]);
    expect(projection.messages.find(({ content }) => content === "Provider failed")?.isError).toBe(
      true,
    );
    expect(projection.messages.find(({ content }) => content === "Partial")?.interrupted).toBe(
      true,
    );
  });

  test("Quiet's notices about its own work are system lines in their run", () => {
    const notice = (id: number, content: string, failure: boolean) =>
      entry(id, "quiet.notice", { data: { content, failure, createdAt: 1_100 } } as never);
    const { messages } = projectConversation({
      summary,
      frame: frame([
        user(1, "One", 1_000),
        notice(
          2,
          "google/gemini-flash kept failing, so this continues on openai-codex/luna.",
          false,
        ),
        notice(3, "The response failed: overloaded", true),
      ]),
    });
    expect(
      messages.map(({ role, kind, content, isError, runId }) => ({
        role,
        kind,
        content,
        isError,
        runId,
      })),
    ).toEqual([
      { role: "user", kind: "text", content: "One", isError: undefined, runId: "run:1" },
      {
        role: "system",
        kind: "text",
        content: "google/gemini-flash kept failing, so this continues on openai-codex/luna.",
        isError: undefined,
        runId: "run:1",
      },
      {
        role: "system",
        kind: "text",
        content: "The response failed: overloaded",
        isError: true,
        runId: "run:1",
      },
    ]);
  });

  test("a failure notice stands for the raw provider error, after what the reply streamed", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "One", 1_000),
        reply(2, "", 1_100, "error"),
        entry(3, "quiet.notice", {
          data: { content: "The response failed: overloaded", failure: true, createdAt: 1_100 },
        } as never),
        user(4, "Two", 1_200),
        reply(5, "Half an answer", 1_300, "error"),
        entry(6, "quiet.notice", {
          data: { content: "The response failed: dropped", failure: true, createdAt: 1_300 },
        } as never),
      ]),
    });
    expect(projection.messages.map(({ content }) => content)).toEqual([
      "One",
      "The response failed: overloaded",
      "Two",
      "Half an answer",
      "The response failed: dropped",
    ]);
    expect(projection.runs.map(({ status, error }) => [status, error])).toEqual([
      ["failed", "The response failed: overloaded"],
      ["failed", "The response failed: dropped"],
    ]);
  });

  test("the runtime's own prompt to continue a turn is not an owner message", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "Read the file", 1_000),
        reply(2, "I'll now read the file.", 1_100),
        entry(3, "pi.user", {
          model: [{ role: "user", content: "Continue now.", timestamp: 1_200 }] as never,
          data: { continuation: true } as never,
        }),
        reply(4, "The file holds a document.", 1_300),
      ]),
    });
    expect(projection.messages.map(({ role, content, runId }) => [role, content, runId])).toEqual([
      ["user", "Read the file", "run:1"],
      ["assistant", "I'll now read the file.", "run:1"],
      ["assistant", "The file holds a document.", "run:1"],
    ]);
    expect(projection.runs).toHaveLength(1);
  });

  test("an attempt that failed or was cut off gives way to the turn's next attempt", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "One", 1_000),
        reply(2, "Half an ans", 1_100, "error"),
        reply(3, "Restarted after a cr", 1_200, "aborted"),
        reply(4, "The full answer.", 1_300),
        user(5, "Two", 1_400),
        reply(6, "Stopped by the owner", 1_500, "aborted"),
      ]),
    });
    expect(projection.messages.map(({ content }) => content)).toEqual([
      "One",
      "The full answer.",
      "Two",
      "Stopped by the owner",
    ]);
    expect(projection.runs.map(({ status }) => status)).toEqual(["completed", "cancelled"]);
  });

  test("a pending approval waits on the open run with its wait target", () => {
    const card = {
      id: "approval-1",
      runId: "approval-run",
      toolCallId: "approval-call",
      title: "Allow network access",
      detail: "example.com",
      status: "pending",
      createdAt: 1_100,
      policy: {
        version: 1,
        mode: "smart",
        actionDigest: "a".repeat(64),
        source: "owner",
        reason: "Network access is the owner's decision.",
        ownerRequested: false,
      },
    };
    const projection = projectConversation({
      summary,
      frame: frame([user(1, "Fetch it", 1_000)], {
        live: { run: { taskId: 9, inputs: [1] } },
        tasks: {
          tasks: {
            "12": {
              id: 12,
              kind: "pi.tool",
              conversationId: 1,
              background: false,
              abortRequested: false,
              state: { status: "running", phase: "execute" },
              conversations: [],
            },
          },
        },
        documents: { "approval:12": { value: { phase: "owner", taskId: 12, card } } },
      }),
    });
    expect(projection.runs[0]?.status).toBe("waiting-approval");
    expect(projection.approvals).toEqual([
      expect.objectContaining({ id: "approval-1", status: "pending", runId: "run:1" }),
    ]);
    expect(projection.approvalTargets.get("approval-1")).toEqual({
      taskId: 12,
      actionDigest: "a".repeat(64),
    });
    expect(projection.thread.activity?.attention).toEqual({
      approvals: 1,
      questions: 0,
      unreadOutreach: 0,
    });
  });

  test("a decided approval is a transcript notice and a resolved record", () => {
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "Run it", 1_000),
        entry(2, "quiet.approval-decision", {
          data: {
            value: {
              card: {
                id: "approval-2",
                runId: "approval-run",
                toolCallId: "approval-call",
                title: "Allow bash",
                detail: "ls",
                status: "approved",
                createdAt: 1_050,
                resolvedAt: 1_060,
                policy: {
                  version: 1,
                  mode: "smart",
                  actionDigest: "b".repeat(64),
                  source: "owner",
                  reason: "Owner approved.",
                  ownerRequested: false,
                },
              },
            },
          },
        }),
      ]),
    });
    expect(projection.approvals).toEqual([
      expect.objectContaining({ id: "approval-2", status: "approved", runId: "run:1" }),
    ]);
    expect(projection.messages.at(-1)).toMatchObject({
      id: "approval:approval-2:approved",
      role: "system",
      kind: "approval",
      content: "Approved: Allow bash\nls",
      origin: { actor: "human", trigger: "composer", triggerId: "approval-2" },
    });
  });

  test("a card recorded when asked and again when it expired is one expired approval", () => {
    const card = (status: string) => ({
      value: {
        card: {
          id: "approval-3",
          runId: "approval-run",
          toolCallId: "approval-call",
          title: "Allow network access",
          detail: "example.com",
          status,
          createdAt: 1_050,
        },
      },
    });
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "Fetch it", 1_000),
        entry(2, "quiet.approval-decision", { data: card("pending") }),
        entry(3, "quiet.approval-decision", { data: card("expired") }),
      ]),
    });
    expect(projection.approvals.map(({ id, status }) => [id, status])).toEqual([
      ["approval-3", "expired"],
    ]);
  });

  test("a card the owner was asked ends with its tool's result", () => {
    const asked = (id: string, expiresAt: number) => ({
      value: {
        card: {
          id,
          runId: "approval-run",
          toolCallId: "approval-call",
          title: "Allow network access",
          detail: id,
          status: "pending",
          createdAt: 1_050,
          expiresAt,
          policy: {
            version: 1,
            mode: "smart",
            actionDigest: "e".repeat(64),
            source: "owner",
            reason: "Network access is the owner's decision.",
            ownerRequested: false,
          },
        },
      },
    });
    const result = (id: number, task: number, isError: boolean, timestamp: number) =>
      entry(id, "pi.tool-result", {
        byTaskId: task as never,
        model: [
          {
            role: "toolResult",
            toolCallId: `call-${task}`,
            toolName: "request_network_access",
            content: [{ type: "text", text: isError ? "denied" : "granted" }],
            isError,
            timestamp,
          },
        ] as never,
      });
    const projection = projectConversation({
      summary,
      frame: frame([
        user(1, "Fetch", 1_000),
        entry(2, "quiet.approval-decision", {
          byTaskId: 10 as never,
          data: asked("denied", 9_000),
        }),
        result(3, 10, true, 1_200),
        entry(4, "quiet.approval-decision", {
          byTaskId: 11 as never,
          data: asked("allowed", 9_000),
        }),
        result(5, 11, false, 1_300),
        entry(6, "quiet.approval-decision", { byTaskId: 12 as never, data: asked("late", 1_350) }),
        result(7, 12, true, 1_400),
      ]),
    });
    expect(projection.approvals.map(({ id, status }) => [id, status])).toEqual([
      ["denied", "denied"],
      ["allowed", "approved"],
      ["late", "expired"],
    ]);
    expect(
      projection.messages.filter(({ kind }) => kind === "approval").map(({ content }) => content),
    ).toEqual(["Denied: Allow network access\ndenied", "Approved: Allow network access\nallowed"]);
  });

  test("a run that waits in ask_user_wait is waiting for input, and one that works on is running", () => {
    const asking = [
      user(1, "Ask me", 1_000),
      entry(2, "pi.assistant", {
        model: [
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "ask-1",
                name: "ask_user",
                arguments: { message: "Red or blue?" },
              },
              { type: "toolCall", id: "wait", name: "ask_user_wait", arguments: {} },
            ],
            stopReason: "toolUse",
            timestamp: 1_100,
          },
        ] as never,
      }),
    ];
    const waiting = projectConversation({
      summary,
      frame: frame(asking, {
        live: {
          run: { taskId: 9, inputs: [1] },
          tools: [{ callId: "wait", name: "ask_user_wait", taskId: 30, status: "running" }],
        },
      }),
    });
    expect(waiting.runs[0]?.status).toBe("waiting-input");
    const working = projectConversation({
      summary,
      frame: frame(asking, {
        live: {
          run: { taskId: 9, inputs: [1] },
          tools: [{ callId: "web", name: "web_search", taskId: 30, status: "running" }],
        },
      }),
    });
    expect(working.runs[0]?.status).toBe("running");
  });

  test("messages waiting in the inbox are the thread's queued messages", () => {
    const projection = projectConversation({
      summary,
      frame: frame([user(1, "First", 1_000)], {
        live: { run: { taskId: 9, inputs: [1] } },
        inbox: {
          items: [
            { id: 7, mode: "followUp", content: "Second" },
            { id: 8, mode: "steer", content: [{ type: "text", text: "Faster" }] },
            {
              id: 9,
              mode: "steer",
              content: [{ type: "image", data: "aQ==", mimeType: "image/png" }],
            },
          ],
        },
        documents: {
          "quiet.input-attachments": {
            inputs: [
              {
                requestId: "request-9",
                submissionId: 9,
                references: [
                  {
                    attachmentId: "photo",
                    name: "photo.png",
                    mediaType: "image/png",
                    byteLength: 1,
                    sha256: "a".repeat(64),
                  },
                ],
              },
            ],
          },
        },
      }),
      submissions: new Map([[7, "request-7"]]),
    });
    expect(projection.thread.inbox).toEqual([
      expect.objectContaining({
        runId: "request-7",
        messageId: "message:request-7",
        content: "Second",
      }),
      expect.objectContaining({ runId: "submission:8", content: "Faster", steerInto: "run:1" }),
      expect.objectContaining({
        runId: "submission:9",
        content: "",
        attachments: ["photo"],
        steerInto: "run:1",
      }),
    ]);
    expect(projection.attachments).toContainEqual(
      expect.objectContaining({ id: "photo", name: "photo.png", mediaType: "image/png", size: 1 }),
    );
  });

  test("Quiet's own messages are outreach with their cards, and history pages merge in order", () => {
    const projection = projectConversation({
      summary,
      history: {
        items: [
          entry(1, "quiet.owner-message", {
            data: {
              content: "Your package shipped.",
              createdAt: 500,
              sourceConversationId: 1,
              sourceTaskId: 3,
            },
          }),
        ],
      },
      frame: frame([user(2, "Thanks", 1_000)]),
    });
    expect(projection.messages.map(({ content, outreach }) => [content, outreach])).toEqual([
      ["Your package shipped.", true],
      ["Thanks", undefined],
    ]);
  });
});

describe("refused sends and what a thread sent", () => {
  const delivery = (id: number) =>
    entry(id, "quiet.owner-message", {
      data: {
        content: "DHL: shipped, arrives Thursday",
        createdAt: 1_000 + id,
        delivered: { mode: "silent", sender: "Email triage", kind: "schedule", id: "email" },
        refusedSend: {
          threadId: "todo-1",
          title: "Order the Sony headphones",
          mode: "silent",
        },
      },
    } as Partial<DurableEntry>);
  const sentMarker = (id: number, refused: number) =>
    entry(id, "quiet.refused-send-sent", {
      data: { refused, threadId: "todo-1", at: 1_500 },
    } as Partial<DurableEntry>);
  const audit = (id: number, decision: string, mode?: string) => {
    const data = {
      key: "run-1:report-1",
      sender: { kind: "thread", id: "chat-1", name: "Japan chat" },
      requestedMode: "silent",
      targetConversationId: 9,
      decision,
      targetThread: { threadId: "pin-1", title: "Japan trip" },
      at: 1_000,
    };
    return entry(id, "quiet.thread-message-audit", {
      data: mode ? { ...data, mode } : data,
    } as Partial<DurableEntry>);
  };

  test("a refused send's row carries its action until the owner sends it", () => {
    const ready = projectConversation({ summary, frame: frame([delivery(2)]) });
    expect(ready.messages).toEqual([
      expect.objectContaining({
        refusedSend: {
          entryId: 2,
          threadId: "todo-1",
          title: "Order the Sony headphones",
          state: "ready",
        },
      }),
    ]);
    const sent = projectConversation({ summary, frame: frame([delivery(2), sentMarker(3, 2)]) });
    expect(sent.messages).toEqual([
      expect.objectContaining({
        refusedSend: expect.objectContaining({ entryId: 2, state: "sent" }),
      }),
    ]);
  });

  test("a message the thread sent shows as a line naming its target; a refused one shows nothing", () => {
    const sent = projectConversation({ summary, frame: frame([audit(2, "granted", "silent")]) });
    expect(sent.messages).toEqual([
      expect.objectContaining({ sentTo: { threadId: "pin-1", title: "Japan trip" } }),
    ]);
    const refused = projectConversation({ summary, frame: frame([audit(2, "refused")]) });
    expect(refused.messages).toEqual([]);
  });
});
