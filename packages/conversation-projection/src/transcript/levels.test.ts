import { describe, expect, test } from "bun:test";
import {
  chatViewSchema,
  stepDetailSchema,
  turnWorkLogSchema,
} from "@quietlabs/contract/conversation-view";
import { conversationLevels } from "./levels";
import type { ChatMessage } from "../messages/messages";

const RESULT = "Manteigaria opens at 08:00 and sells out of nata by noon.";

const search: ChatMessage[] = [
  { role: "user", message_id: "entry:1:0", timestamp: 100, content: "When does Manteigaria open?" },
  {
    role: "assistant",
    message_id: "entry:2:0",
    run_id: "run:1",
    timestamp: 101,
    content: "",
    reasoning: "Look it up.",
    tool_calls: [
      {
        tid: "call-1",
        name: "web_search",
        args: { query: "Manteigaria opening hours" },
        preview: RESULT,
        event_type: "tool_complete",
      },
    ],
  },
  {
    role: "assistant",
    message_id: "entry:3:0",
    run_id: "run:1",
    timestamp: 130,
    content: "It opens at 08:00.",
    reactions: [
      { author: "agent", emoji: "☕" },
      { author: "user", emoji: "👍" },
    ],
  },
];

test("the chat shows bubbles and one work line; steps and their text wait behind it", () => {
  const levels = conversationLevels(search, { running: false });
  const chat = chatViewSchema.parse({ items: levels.items });
  expect(chat.items.map(({ kind }) => kind)).toEqual(["owner", "work", "reply"]);
  expect(chat.items[2]).toMatchObject({
    text: "It opens at 08:00.",
    run: "run:1",
    quietReaction: "☕",
    ownerReaction: "👍",
    at: 130_000,
  });
  const work = chat.items[1]!;
  if (work.kind !== "work") throw new Error("Expected a work line.");
  expect(work).toMatchObject({ steps: 1, failures: 0, running: false, run: "run:1" });
  // Neither the reasoning nor the tool's result reach the chat.
  expect(JSON.stringify(chat)).not.toContain(RESULT);
  expect(JSON.stringify(chat)).not.toContain("Look it up.");

  const log = turnWorkLogSchema.parse(levels.worklog(work.key));
  expect(log.request).toBe("When does Manteigaria open?");
  expect(log.steps).toHaveLength(1);
  const [step] = log.steps;
  expect(step?.more).toEqual(["Details"]);
  expect(step?.key.startsWith("entry:2:0:")).toBe(true);
  expect(JSON.stringify(log)).not.toContain(RESULT);

  const detail = stepDetailSchema.parse(levels.step(work.key, step!.key));
  const text = detail.disclosures.flatMap(({ sections }) =>
    sections.map((section) => section.text),
  );
  expect(text.join("\n")).toContain(RESULT);
  expect(text.join("\n")).toContain("Look it up.");
  expect(levels.step(work.key, "entry:9:0")).toBeUndefined();
  expect(levels.worklog("work:nowhere")).toBeUndefined();
});

test("while Quiet writes a message that is not saved yet, its work line says so", () => {
  const asked: ChatMessage = {
    role: "user",
    message_id: "entry:1:0",
    timestamp: 100,
    content: "Hi",
  };
  const said: ChatMessage = {
    role: "assistant",
    message_id: "entry:2:0",
    run_id: "run:1",
    timestamp: 101,
    content: "Hello.",
  };
  const shown = (messages: ChatMessage[], writing: boolean) =>
    conversationLevels(messages, { running: true, writing }).items.map((item) =>
      item.kind === "work" ? `${item.title}${item.running ? " (running)" : ""}` : item.kind,
    );
  expect(shown([asked], false)).toEqual(["owner", "Thinking (running)"]);
  expect(shown([asked], true)).toEqual(["owner", "Writing (running)"]);
  // After a message it saved, the run writing another one still shows it works.
  expect(shown([asked, said], false)).toEqual(["owner", "reply"]);
  expect(shown([asked, said], true)).toEqual(["owner", "reply", "Writing (running)"]);
  // After a step, writing replaces the step as what the run is doing now.
  expect(shown(search.slice(0, 2), true)).toEqual(["owner", "Writing (running)"]);
});

test("a scheduled prompt shows where the conversation started, with what started it", () => {
  const { items } = conversationLevels(
    [
      {
        role: "user",
        message_id: "entry:1:0",
        timestamp: 100,
        content: "Summarize my inbox.",
        authorship: {
          actor: "quiet",
          trigger: "cron",
          trigger_id: "schedule-7",
          label: "Quiet",
          certainty: "declared",
        },
      },
      {
        role: "user",
        message_id: "entry:2:0",
        timestamp: 101,
        content: "Can you check the build?",
        authorship: {
          actor: "agent",
          trigger: "internal_event",
          label: "Builder",
          certainty: "declared",
        },
      },
    ],
    { running: false },
  );
  expect(items[0]).toMatchObject({
    kind: "event",
    event: "start",
    sender: "Quiet",
    text: "Summarize my inbox.",
    start: { reason: "Scheduled run", source: "schedule-7" },
  });
  expect(items[1]).toMatchObject({
    kind: "event",
    event: "agent",
    sender: "Builder",
    label: "From Builder",
  });
});

test("work a stopped run did says so, and a connect offer shows at the end of its exchange", () => {
  const { items, offers } = conversationLevels(
    [
      {
        role: "user",
        message_id: "entry:1:0",
        run_id: "run:1",
        timestamp: 100,
        content: "Read my mail",
      },
      {
        role: "assistant",
        message_id: "entry:2:0",
        run_id: "run:1",
        timestamp: 101,
        content: "",
        tool_calls: [
          { tid: "connect-1", name: "integration_connect", args: { integration: "gmail" } },
        ],
      },
      {
        role: "assistant",
        message_id: "entry:3:0",
        run_id: "run:1",
        timestamp: 102,
        content: "Connect Gmail first.",
      },
      {
        role: "user",
        message_id: "entry:4:0",
        run_id: "run:4",
        timestamp: 103,
        content: "Search the web",
      },
      {
        role: "assistant",
        message_id: "entry:5:0",
        run_id: "run:4",
        timestamp: 104,
        content: "",
        tool_calls: [
          { tid: "search-1", name: "web_search", args: { query: "x" }, status: "failed" },
        ],
      },
    ],
    { running: false, stoppedRuns: new Set(["run:4"]) },
  );
  expect(offers.get("connect-1")).toBe("entry:3:0");
  expect(items.findLast((item) => item.kind === "work")).toMatchObject({
    run: "run:4",
    stopped: true,
  });
  expect(items.find((item) => item.kind === "work")).not.toHaveProperty("stopped", true);
});

describe("reports delivered into a thread", () => {
  const report = (
    delivered: ChatMessage["delivered"],
    content = "Now 598 EUR return.",
  ): ChatMessage => ({
    role: "system",
    message_id: "entry:7:0",
    timestamp: 700,
    content,
    delivered,
  });
  const eventOf = (message: ChatMessage) => {
    const item = conversationLevels([message], { running: false }).items[0];
    if (item?.kind !== "event") throw new Error("Expected a report event.");
    return item;
  };

  test("a wake report from a background task is labelled by its sender", () => {
    expect(
      eventOf(report({ mode: "wake", sender: "Fare watch", kind: "task", id: "task-1" })),
    ).toMatchObject({
      label: "Report from Fare watch",
      event: "report",
      delivery: "wake",
      sender: "Fare watch",
      text: "Now 598 EUR return.",
    });
  });

  test("a report from a chat is labelled From the chat, and opens it", () => {
    expect(
      eventOf(report({ mode: "silent", sender: "Japan chat", kind: "thread", id: "thread-japan" })),
    ).toMatchObject({
      label: "From Japan chat",
      event: "agent",
      delivery: "silent",
      sender: "Japan chat",
      thread: "thread-japan",
    });
    expect(
      eventOf(report({ mode: "wake", sender: "Japan chat", kind: "thread", id: "thread-japan" })),
    ).toMatchObject({ label: "From Japan chat", delivery: "wake", thread: "thread-japan" });
  });

  test("a silent report from another kind of sender says the sender added to the thread", () => {
    expect(
      eventOf(report({ mode: "silent", sender: "Email triage", kind: "signal", id: "s" })),
    ).toMatchObject({ label: "Email triage added this", delivery: "silent" });
  });

  test("a refused send's row shows its text and its send action, ready or sent", () => {
    const row = (state: "ready" | "sent") => ({
      ...report({ mode: "silent", sender: "Email triage", kind: "schedule", id: "email" }),
      refusedSend: { entryId: 7, threadId: "todo-1", title: "Order the Sony headphones", state },
    });
    expect(eventOf(row("ready"))).toMatchObject({
      label: "Report from Email triage",
      text: "Now 598 EUR return.",
      send: { entryId: 7, threadId: "todo-1", title: "Order the Sony headphones", state: "ready" },
    });
    expect(eventOf(row("sent"))).toMatchObject({ send: { state: "sent" } });
  });

  test("a message the thread sent is a process line that opens the target", () => {
    const sent: ChatMessage = {
      role: "system",
      message_id: "entry:8:0",
      timestamp: 800,
      content: "",
      sentTo: { threadId: "pin-1", title: "Japan trip" },
    };
    expect(eventOf(sent)).toMatchObject({
      label: "Sent to Japan trip",
      event: "process",
      thread: "pin-1",
    });
  });

  test("a silent schedule report is labelled by its sender", () => {
    expect(
      eventOf(report({ mode: "silent", sender: "Morning", kind: "schedule", id: "s" })).label,
    ).toBe("Morning ran");
  });

  test("a wake into a pinned thread carries the echo flag to Chats", () => {
    expect(
      eventOf(
        report({
          mode: "wake",
          sender: "Fare watch",
          kind: "task",
          id: "task-1",
          sentToChats: true,
        }),
      ),
    ).toMatchObject({ sentToChats: true });
    expect(
      eventOf(report({ mode: "wake", sender: "Fare watch", kind: "task", id: "task-1" })),
    ).not.toHaveProperty("sentToChats");
  });
});
