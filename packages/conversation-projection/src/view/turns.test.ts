/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- Test entries are hand-built Pi Durable records. */
import { expect, test } from "bun:test";
import type {
  DurableConversationSummary,
  DurableEntry,
  DurableInboxState,
  DurableLiveState,
} from "@quietlabs/durable-conversation/contracts";
import { answerContent } from "@quietlabs/contract";
import type { JsonValue } from "../messages/messages";
import { askRecord, askRecords } from "../conversation/asks";
import { helperThreadIds } from "../conversation/projection";
import { conversationTurns } from "./conversation-turns";
import { projectTurns } from "./test-fixtures/project-turns";
import { FIRST_TURN_CARRY, projectTurn, splitTurns, type TurnContext } from "./turns";

const summary: DurableConversationSummary = {
  ownerId: "owner",
  datasetId: "dataset",
  conversationKey: "chat",
  conversationId: 0 as DurableConversationSummary["conversationId"],
  metadata: { title: "Kayak", archived: false },
  message_count: 0,
};

let clock = 1_000;
function user(id: number, text: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "pi.user",
    model: [{ role: "user", content: text, timestamp: (clock += 1_000) }],
  } as unknown as DurableEntry;
}
function reply(id: number, text: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason: "stop",
        timestamp: (clock += 1_000),
      },
    ],
  } as unknown as DurableEntry;
}
function call(id: number, callId: string, name: string, args: JsonValue): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name, arguments: args }],
        stopReason: "toolUse",
        timestamp: (clock += 1_000),
      },
    ],
  } as unknown as DurableEntry;
}
function result(id: number, callId: string, name: string, text: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "pi.tool-result",
    byTaskId: 50 + id,
    model: [
      {
        role: "toolResult",
        toolCallId: callId,
        toolName: name,
        content: [{ type: "text", text }],
        isError: false,
        timestamp: (clock += 1_000),
      },
    ],
  } as unknown as DurableEntry;
}
function todoOpening(id: number, text: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "quiet.todo-opening",
    data: { todoId: "todo-1" },
    model: [{ role: "user", content: text, timestamp: (clock += 1_000) }],
  } as unknown as DurableEntry;
}

const report = JSON.stringify({
  origin: "helper",
  thread: "thread-7",
  report: { status: "done", answer: "Rental at the north shore, 25 EUR." },
});
const entries = [
  user(1, "Find me a kayak rental at Lake Bled."),
  call(2, "c1", "thread_start", { title: "Kayak shops", task: "List shops" }),
  result(3, "c1", "thread_start", JSON.stringify({ thread: "thread-7" })),
  reply(4, "A helper is looking."),
  user(5, report),
  reply(6, "The north shore rents for 25 EUR."),
  user(7, "Ask the helper about life vests."),
  call(8, "c2", "thread_message", { thread: "thread-7", message: "Life vests?" }),
  result(9, "c2", "thread_message", "Sent."),
  reply(10, "Asked."),
];

test("a turn runs from one of the owner's messages to the next, with the reports it waited for", () => {
  expect(splitTurns(entries).map((turn) => turn.map(({ id }) => Number(id)))).toEqual([
    [1, 2, 3, 4, 5, 6],
    [7, 8, 9, 10],
  ]);
});

test("a turn kept from an earlier projection hands the next turn what projecting it would", () => {
  const groups = splitTurns(entries);
  const projection = () => conversationTurns({ frame: undefined, threadId: "chat", asking: [] });
  const full = projection();
  const [first, second] = groups.map((group, index) =>
    full.project(group, { last: index === groups.length - 1 }),
  );
  const resumed = projection();
  resumed.keep(first!);
  expect(resumed.project(groups[1]!, { last: true })).toEqual(second!);
  expect(second!.carry.helpers).toEqual([["thread-7", "Kayak shops"]]);
});

test("a todo opening is a hidden run boundary in the chat view", () => {
  const openingText = 'The owner added a todo: "Check the release notes"';
  const opening = todoOpening(1, openingText);
  const firstCall = call(2, "todo-command", "bash", { command: "pwd" });
  const frameFor = (live?: DurableLiveState) =>
    ({
      identity: {
        ownerId: summary.ownerId,
        datasetId: summary.datasetId,
        conversationKey: summary.conversationKey,
        conversationId: summary.conversationId,
      },
      subscriptionId: "todo-opening",
      sequence: 0,
      view: {
        conversation: { id: 0 },
        entries: [],
        docs: { "pi.live": live ?? {}, "pi.inbox": { items: [] } },
      },
      tasks: { tasks: {} },
      documents: {},
    }) as unknown as import("../conversation/frame").ConversationFrame;

  const running = projectTurns({
    summary,
    history: { items: [opening, firstCall], attachments: {} },
    frame: frameFor({
      run: { taskId: 9, inputs: [1] },
      tools: [{ callId: "todo-command", name: "bash", status: "running" }],
    } as unknown as DurableLiveState),
  });
  const runningWork = running.items.find((item) => item.kind === "work");
  expect(runningWork).toMatchObject({ kind: "work", running: true, run: "run:1" });
  expect(running.items.some((item) => item.kind === "owner")).toBe(false);
  expect(JSON.stringify(running.items)).not.toContain(openingText);

  const completed = projectTurns({
    summary,
    history: {
      items: [
        opening,
        firstCall,
        result(3, "todo-command", "bash", "/workspace"),
        reply(4, "The release notes are ready."),
      ],
      attachments: {},
    },
  });
  expect(completed.items.find((item) => item.kind === "work")).toMatchObject({
    kind: "work",
    running: false,
    run: "run:1",
  });
  expect(completed.items.find((item) => item.kind === "reply")).toMatchObject({
    kind: "reply",
    run: "run:1",
    text: "The release notes are ready.",
  });
  expect(completed.items.some((item) => item.kind === "owner")).toBe(false);
  expect(JSON.stringify(completed.items)).not.toContain(openingText);

  const stopped = projectTurns({
    summary,
    history: {
      items: [
        opening,
        firstCall,
        {
          id: 3,
          conversationId: 0,
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking the release notes." }],
              stopReason: "aborted",
              timestamp: (clock += 1_000),
            },
          ],
        } as unknown as DurableEntry,
      ],
      attachments: {},
    },
  });
  expect(stopped.items.find((item) => item.kind === "work")).toMatchObject({
    kind: "work",
    running: false,
    run: "run:1",
    stopped: true,
  });
  expect(stopped.items.some((item) => item.kind === "owner")).toBe(false);
  expect(JSON.stringify(stopped.items)).not.toContain(openingText);
});

test("a turn names a helper an earlier turn started", () => {
  const view = projectTurns({ summary, history: { items: entries, attachments: {} } });
  const work = view.items.findLast((item) => item.kind === "work")!;
  expect(view.worklog(work.key)?.steps).toContainEqual(
    expect.objectContaining({ title: "Messaged a helper", detail: "Kayak shops" }),
  );
});

/** An owner input that answers an ask, as Runtime stores it: the question it names, then the owner's words. */
function answer(id: number, ask: string, text: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "pi.user",
    model: [
      {
        role: "user",
        content: answerContent(ask, "Which friend's diet wins?", text),
        timestamp: (clock += 1_000),
      },
    ],
  } as unknown as DurableEntry;
}
const askArgs = {
  message: "Which friend's diet wins?",
  choices: ["Anna is vegan", "Ben has a nut allergy"],
  default: "Ben has a nut allergy",
};
const running = (tools: DurableLiveState["tools"] = []) =>
  ({ run: { taskId: 9, inputs: [] }, tools }) as unknown as DurableLiveState;

test("an ask is Quiet's message where it was asked, and the work after it carries on", () => {
  const asked = [
    user(1, "Book a table for Friday."),
    call(2, "a1", "ask_user", askArgs),
    result(3, "a1", "ask_user", "Asked (ask 53)."),
    call(4, "s1", "web_search", { query: "Friday restaurants" }),
    result(5, "s1", "web_search", "Three places."),
    reply(6, "Found three places."),
  ];
  const turn = projectTurn(asked, {
    ...turnContext,
    asks: askRecords(asked, running()),
    live: running(),
    last: true,
  });
  expect(turn.items.map((item) => item.kind)).toEqual(["owner", "reply", "work", "reply"]);
  expect(turn.items[1]).toMatchObject({
    kind: "reply",
    text: askArgs.message,
    run: "run:1",
    ask: { id: "53", choices: askArgs.choices, default: askArgs.default, open: true },
  });
  expect(turn.items[1]).not.toHaveProperty("ask.message");
});

test("an ask_user call whose result is not in yet shows its message, not answerable", () => {
  const asked = [user(1, "Book a table."), call(2, "a1", "ask_user", askArgs)];
  const view = projectTurns({ summary, history: { items: asked, attachments: {} } });
  expect(view.items.find((item) => item.kind === "reply")).toMatchObject({
    kind: "reply",
    text: askArgs.message,
  });
  expect(view.items.find((item) => item.kind === "reply")?.ask).toBeUndefined();
  expect(askRecords(asked, running()).size).toBe(0);
});

test("an ask Quiet waits on is open and waiting, and one it kept working past is only open", () => {
  const asked = [
    user(1, "Book a table."),
    call(2, "a1", "ask_user", askArgs),
    result(3, "a1", "ask_user", "Asked (ask 53)."),
  ];
  const waiting = (live: DurableLiveState) => askRecords(asked, live).get("53")?.ask;
  expect(waiting(running())).toMatchObject({ open: true });
  expect(waiting(running())?.waiting).toBeUndefined();
  expect(
    waiting(
      running([{ callId: "w", name: "ask_user_wait", taskId: 4, status: "running" }] as never),
    ),
  ).toMatchObject({ open: true, waiting: true });
  // Once the run has ended, nothing is left to do but answer.
  expect(waiting({} as DurableLiveState)).toMatchObject({ open: true, waiting: true });
});

test("an answer waiting for the run to take it closes its ask", () => {
  const asked = [
    user(1, "Book a table."),
    call(2, "a1", "ask_user", askArgs),
    result(3, "a1", "ask_user", "Asked (ask 53)."),
  ];
  const queued = (content: string | ReturnType<typeof answerContent>) =>
    ({ items: [{ id: 7, mode: "steer", content }] }) as unknown as DurableInboxState;
  const ask = (inbox: DurableInboxState) => askRecords(asked, running(), inbox).get("53")?.ask;
  expect(ask(queued(answerContent("53", askArgs.message, "Anna is vegan")))).toMatchObject({
    open: false,
  });
  expect(ask(queued("Also, somewhere quiet."))).toMatchObject({ open: true });
});

test("a tap or a typed answer closes its ask, shows the owner's words and names the ask", () => {
  const asked = [
    user(1, "Book a table."),
    call(2, "a1", "ask_user", askArgs),
    result(3, "a1", "ask_user", "Asked (ask 53)."),
    answer(4, "53", "Anna is vegan"),
    reply(5, "Booked for Friday."),
  ];
  const view = projectTurns({ summary, history: { items: asked, attachments: {} } });
  expect(view.items.find((item) => item.kind === "owner" && item.answering)).toMatchObject({
    kind: "owner",
    text: "Anna is vegan",
    answering: "53",
  });
  expect(view.items.find((item) => item.kind === "reply" && item.ask)).toMatchObject({
    ask: { id: "53", open: false },
  });
});

test("two open asks stay open until each is answered, and an answer names only its ask", () => {
  const asked = [
    user(1, "Plan the trip."),
    call(2, "a1", "ask_user", { message: "Which dates?" }),
    result(3, "a1", "ask_user", "Asked (ask 53)."),
    call(4, "a2", "ask_user", { message: "Which city?" }),
    result(5, "a2", "ask_user", "Asked (ask 55)."),
    answer(6, "55", "Lisbon, please"),
  ];
  const view = projectTurns({ summary, history: { items: asked, attachments: {} } });
  const asks = view.items.flatMap((item) => (item.kind === "reply" && item.ask ? [item.ask] : []));
  expect(asks.map(({ id, open }) => [id, open])).toEqual([
    ["53", true],
    ["55", false],
  ]);
  expect(view.items.at(-1)).toMatchObject({
    kind: "owner",
    text: "Lisbon, please",
    answering: "55",
  });
});

test("an owner message that asks is open until an answer names its message", () => {
  const asking = {
    id: 2,
    conversationId: 0,
    kind: "quiet.owner-message",
    data: {
      content: "A table is free at 19:00. Book it?",
      createdAt: (clock += 1_000),
      ask: { choices: ["Book it", "Not now"] },
    },
  } as unknown as DurableEntry;
  const open = projectTurns({
    summary,
    history: { items: [user(1, "Table?"), asking], attachments: {} },
  });
  expect(open.items.at(-1)).toMatchObject({
    kind: "reply",
    text: "A table is free at 19:00. Book it?",
    ask: { id: "entry:2:0", choices: ["Book it", "Not now"], open: true },
  });
  const answered = projectTurns({
    summary,
    history: {
      items: [user(1, "Table?"), asking, answer(3, "entry:2:0", "Book it")],
      attachments: {},
    },
  });
  expect(answered.items.find((item) => item.kind === "reply")).toMatchObject({
    ask: { id: "entry:2:0", open: false },
  });
});

test("an ask record is read from the entries that ask or answer, and no others", () => {
  expect(askRecord(user(1, "Hello"))).toBeUndefined();
  expect(askRecord(answer(2, "53", "Yes"))).toBeDefined();
  expect(askRecord(call(3, "a1", "ask_user", askArgs))).toBeDefined();
  expect(askRecord(call(4, "s1", "web_search", { query: "x" }))).toBeUndefined();
});

test("a finished turn projects the same once later turns follow it", () => {
  const [first] = splitTurns(entries);
  const context: TurnContext = {
    threadId: "chat",
    references: {},
    asks: new Map(),
    helperIds: helperThreadIds(undefined),
    carry: FIRST_TURN_CARRY,
  };
  const alone = projectTurn(first!, context);
  const view = projectTurns({ summary, history: { items: entries, attachments: {} } });
  expect(view.items.slice(0, alone.items.length)).toEqual(alone.items);
  expect(alone.carry.helpers).toEqual([["thread-7", "Kayak shops"]]);
});

test("the owner's message names the command that sent it and the run it started", () => {
  const turn = projectTurn([user(5, "Find a kayak"), reply(6, "Found one")], {
    threadId: "chat",
    references: {},
    asks: new Map(),
    helperIds: helperThreadIds(undefined),
    carry: FIRST_TURN_CARRY,
    requests: new Map([[5, "request-5"]]),
  });
  expect(turn.items[0]).toMatchObject({ kind: "owner", request: "request-5", run: "run:5" });
  expect(turn.items.at(-1)).toMatchObject({ kind: "reply", run: "run:5" });
});

test("each message Quiet writes shows whole once saved, after the work before it", () => {
  const writing = (text: string) =>
    ({
      run: { taskId: 9, inputs: [] },
      generation: { message: { role: "assistant", content: [{ type: "text", text }] } },
    }) as unknown as DurableLiveState;
  const narrated = {
    ...call(2, "r1", "read", { path: "/workspace/calendar.md", intent: "Check the calendar" }),
  } as DurableEntry;
  // The model says what it is about to do beside its call; that narrates the work line.
  narrated.model![0]!.content = [
    { type: "text", text: "Checking the calendar." },
    ...(narrated.model![0]!.content as unknown[]),
  ] as never;
  const turn = [
    user(1, "Am I free on Friday?"),
    narrated,
    result(3, "r1", "read", "Friday: nothing planned."),
  ];
  const shown = (entries: DurableEntry[], live?: DurableLiveState) =>
    projectTurn(entries, {
      threadId: "chat",
      references: {},
      asks: new Map(),
      helperIds: helperThreadIds(undefined),
      carry: FIRST_TURN_CARRY,
      live,
      last: true,
    }).items.map((item) => {
      if (item.kind === "work") return `work: ${item.title}${item.running ? " (running)" : ""}`;
      if ("text" in item) return `${item.kind}: ${item.text}`;
      if ("label" in item) return `${item.kind}: ${item.label}`;
      return `${item.kind}: `;
    });

  expect(shown(turn.slice(0, 2), writing("Checking the"))).toEqual([
    "owner: Am I free on Friday?",
    "work: Writing (running)",
  ]);
  expect(shown(turn, writing("You are free"))).toEqual([
    "owner: Am I free on Friday?",
    "work: Writing (running)",
  ]);
  expect(shown([...turn, reply(4, "You are free on Friday.")])).toEqual([
    "owner: Am I free on Friday?",
    "work: Check the calendar",
    "reply: You are free on Friday.",
  ]);
  // A message a later run of the turn writes follows the first, whole once it is saved.
  const woken = [...turn, reply(4, "You are free on Friday."), user(5, report)];
  expect(shown(woken, writing("The north"))).toEqual([
    "owner: Am I free on Friday?",
    "work: Check the calendar",
    "reply: You are free on Friday.",
    "divider: A helper finished",
    "work: Writing (running)",
  ]);
  expect(shown([...woken, reply(6, "The north shore rents for 25 EUR.")]).slice(2)).toEqual([
    "reply: You are free on Friday.",
    "divider: A helper finished",
    "reply: The north shore rents for 25 EUR.",
  ]);
});

function memoryUpdate(id: number, data: { createdAt: number } = memoryUpdateData): DurableEntry {
  return { id, conversationId: 0, kind: "quiet.memory-update", data } as unknown as DurableEntry;
}
const memoryUpdateData = {
  createdAt: 20_000,
  documents: [{ document: "user", added: ["Prefers aisle seats."], replaced: [] }],
  skills: [],
};

test("a memory update after the reply is an item of its own that passes its payload through", () => {
  const view = projectTurns({
    summary,
    history: {
      items: [user(1, "Book me a flight."), reply(2, "Booked."), memoryUpdate(3)],
      attachments: {},
    },
  });
  expect(view.items.map((item) => item.kind)).toEqual(["owner", "reply", "memory-update"]);
  const { createdAt: _createdAt, ...payload } = memoryUpdateData;
  expect(view.items.at(-1)).toMatchObject(payload);
});

test("a malformed memory update shows nothing", () => {
  const view = projectTurns({
    summary,
    history: {
      items: [user(1, "Book me a flight."), reply(2, "Booked."), memoryUpdate(3, { createdAt: 1 })],
      attachments: {},
    },
  });
  expect(view.items.map((item) => item.kind)).toEqual(["owner", "reply"]);
});

test("a memory update after the reply leaves the changed files and the edits flag on the reply", () => {
  const diff = JSON.stringify({ diff: "--- a/notes.md\n+++ b/notes.md\n-old\n+new\n+newer" });
  const turn = [
    user(1, "Fix the notes."),
    call(2, "e1", "edit_file", { path: "/workspace/notes.md" }),
    result(3, "e1", "edit_file", diff),
    reply(4, "Fixed."),
    memoryUpdate(5),
  ];
  const projected = projectTurn(turn, {
    threadId: "chat",
    references: {},
    asks: new Map(),
    helperIds: helperThreadIds(undefined),
    carry: FIRST_TURN_CARRY,
    last: true,
  });
  expect(projected.items.map((item) => item.kind)).toEqual([
    "owner",
    "work",
    "reply",
    "memory-update",
  ]);
  expect(projected.items.find((item) => item.kind === "reply")).toMatchObject({
    files: [{ name: "notes.md", added: 2, removed: 1 }],
  });
  expect(projected.edits).toBe(true);
});

const turnContext: TurnContext = {
  threadId: "chat",
  references: {},
  asks: new Map(),
  helperIds: helperThreadIds(undefined),
  carry: FIRST_TURN_CARRY,
};
function scheduleReport(id: number, mode: "silent" | "wake", content: string): DurableEntry {
  return {
    id,
    conversationId: 0,
    kind: "quiet.owner-message",
    data: {
      content,
      cards: [],
      createdAt: (clock += 1_000),
      sourceConversationId: 4,
      sourceTaskId: 9,
      delivered: { mode, sender: "Flight prices", kind: "schedule", id: "prices" },
    },
  } as unknown as DurableEntry;
}

test("a silent schedule report shows collapsed and leaves the thread read", () => {
  const entries = [
    user(1, "Watch Tokyo fares."),
    reply(2, "Watching."),
    scheduleReport(3, "silent", "Fares unchanged at 980 EUR."),
  ];
  const { items } = projectTurns({ summary, history: { items: entries, attachments: {} } });
  expect(items.at(-1)).toEqual({
    kind: "event",
    key: expect.any(String),
    label: "Flight prices ran",
    text: "Fares unchanged at 980 EUR.",
    at: expect.any(Number),
    event: "report",
    delivery: "silent",
    sender: "Flight prices",
  });
  const [turn] = splitTurns(entries).map((group) =>
    projectTurn(group, { ...turnContext, last: true }),
  );
  expect(turn?.outreach).toBeUndefined();
});

test("a schedule report that woke the thread shows open and its turn's input stays hidden", () => {
  const input = JSON.stringify({
    origin: "delivery",
    mode: "wake",
    from: { kind: "schedule", name: "Flight prices", id: "prices", run: "run-1" },
    status: "needs_owner",
    report: "Fares dropped to 720 EUR.",
  });
  const entries = [
    user(1, "Watch Tokyo fares."),
    reply(2, "Watching."),
    scheduleReport(3, "wake", "Fares dropped to 720 EUR."),
    user(4, input),
    reply(5, "Tokyo fares fell to 720 EUR. Want me to book?"),
  ];
  const { items } = projectTurns({ summary, history: { items: entries, attachments: {} } });
  expect(items.filter((item) => item.kind !== "work").map((item) => item.kind)).toEqual([
    "owner",
    "reply",
    "event",
    "reply",
  ]);
  expect(items.find((item) => item.kind === "event")).toMatchObject({
    label: "Report from Flight prices",
    text: "Fares dropped to 720 EUR.",
    event: "report",
    delivery: "wake",
  });
  expect(JSON.stringify(items)).not.toContain('"origin"');
  const turns = splitTurns(entries).map((group) => projectTurn(group, turnContext));
  expect(turns.flatMap((turn) => turn.outreach ?? [])).toEqual([3]);
});

test("a wake into a pinned thread keeps its echo flag through the projection", () => {
  const echoed = scheduleReport(3, "wake", "Now 598 EUR return.");
  (echoed.data as { delivered: object }).delivered = {
    mode: "wake",
    sender: "Fare watch",
    kind: "task",
    id: "task-1",
    sentToChats: true,
  };
  const entries = [user(1, "Watch Tokyo fares."), reply(2, "Watching."), echoed];
  const { items } = projectTurns({ summary, history: { items: entries, attachments: {} } });
  expect(items.filter((item) => item.kind === "event")).toEqual([
    expect.objectContaining({ event: "report", sentToChats: true, text: "Now 598 EUR return." }),
  ]);
});

test("a human input stays visible when its conversation has a welcome-looking key", () => {
  const view = projectTurns({
    summary: { ...summary, conversationKey: "welcome:nonce:prompt" },
    history: { items: [user(1, "Begin onboarding")], attachments: {} },
  });
  expect(view.items).toMatchObject([{ kind: "owner", key: "entry:1:0", text: "Begin onboarding" }]);
});

test("an owner's saved attachment reaches the chat from durable entry references", () => {
  const turn = projectTurn([user(1, "Review the build")], {
    ...turnContext,
    references: {
      1: [
        {
          attachmentId: "build",
          name: "build.log",
          mediaType: "text/plain",
          byteLength: 6,
          sha256: "a".repeat(64),
        },
      ],
    },
  });
  expect(turn.items[0]).toMatchObject({
    kind: "owner",
    text: "Review the build",
    attachments: [{ id: "build", name: "build.log", mediaType: "text/plain", size: 6 }],
  });
});
