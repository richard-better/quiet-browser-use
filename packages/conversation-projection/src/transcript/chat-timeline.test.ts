import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chatTimelineRows,
  isPlainChatBubble,
  splitChatBubbles,
  workLineStatus,
  workLineTitle,
  workRowRun,
} from "./chat-timeline";
import { anchorConnectOffers } from "./connect-offer-anchors";
import { projectQuietTranscript } from "./transcript";
import type { ChatMessage } from "../messages/messages";

/** A tool call that has not returned yet. */
function started(id: string, name: string, args: Record<string, string>) {
  return { id, name, args };
}

/** A tool call that returned with a preview of its result. */
function call(id: string, name: string, args: Record<string, string>, preview: string) {
  return { id, name, args, preview };
}

function rows(input: ChatMessage[], running = false) {
  const { entries } = projectQuietTranscript(input, { settled: !running, groupActivities: false });
  return { entries, rows: chatTimelineRows(entries, running) };
}

function timeline(input: ChatMessage[], running = false) {
  return rows(input, running).rows.map((row) => {
    if (row.kind === "message") return row.key;
    if (row.kind === "divider") return `divider(${row.label})`;
    return `${row.running ? "running" : "done"}(${workLineTitle(row)}, ${row.rows.length})`;
  });
}

const booking: ChatMessage[] = [
  { role: "user", message_id: "u", timestamp: 100, content: "Book two physio slots" },
  {
    role: "assistant",
    message_id: "a1",
    timestamp: 101,
    content: "",
    tool_calls: [
      call("open", "web_extract", { url: "https://medicare.hu/booking" }, "ok"),
      call("search", "web_search", { query: "Monostory Ágota" }, "ok"),
    ],
  },
  {
    role: "assistant",
    message_id: "said",
    timestamp: 172,
    content: "Tuesday is booked. Now Thursday.",
  },
  {
    role: "assistant",
    message_id: "a2",
    timestamp: 173,
    content: "",
    tool_calls: [call("read", "read", { path: "/notes/physio.md" }, "ok")],
  },
  { role: "assistant", message_id: "final", timestamp: 231, content: "Both are booked." },
];

test("text beside tool calls is the work line's status, and only the answer is a bubble (#275)", () => {
  const result = rows(booking);
  assert.deepEqual(timeline(booking), ["u", "done(Tuesday is booked, 4)", "final"]);
  const first = result.rows[1];
  assert.ok(first?.kind === "work");
  assert.equal(first.request, "Book two physio slots");
  assert.equal(first.startedAt, 100_000);
  assert.equal(first.endedAt, 231_000);
  // The agent's words stay readable in the work log, and are not counted as a step.
  assert.deepEqual(
    first.rows.map((logged) => `${logged.kind} | ${logged.title}`),
    [
      "look | Read medicare.hu/booking",
      "look | Searched “Monostory Ágota”",
      "note | Tuesday is booked. Now Thursday.",
      "look | Read physio.md",
    ],
  );
  // While running, the line follows the latest narration.
  assert.deepEqual(timeline(booking.slice(0, 4), true), ["u", "running(Tuesday is booked, 4)"]);
});

test("a stretch with a denied step shows the failure and reads as the whole stretch", () => {
  const input: ChatMessage[] = [
    { role: "user", message_id: "u", timestamp: 100, content: "Draft the passport email" },
    {
      role: "assistant",
      message_id: "a1",
      timestamp: 110,
      content: "",
      tool_calls: [
        {
          id: "bash",
          name: "bash",
          args: { command: "sips -s format jpeg IMG_5618.HEIC" },
          preview: "bash was not approved: converting files is not needed for a draft",
          is_error: true,
        },
        call("read", "read", { path: "/files/IMG_5618.HEIC" }, "\u0000\u0001ftypheic"),
      ],
    },
    {
      role: "assistant",
      message_id: "a2",
      timestamp: 111,
      content: "",
      tool_calls: [call("accounts", "email_accounts", { context: "User email accounts" }, "ok")],
    },
    { role: "assistant", message_id: "final", timestamp: 118, content: "Here's the draft." },
  ];
  const work = rows(input).rows[1];
  assert.ok(work?.kind === "work");
  assert.equal(work.title, "Email accounts");
  assert.equal(work.failed, true);
});

test("a stretch of one step that worked reads as that step", () => {
  const input = [booking[0]!, booking[3]!, booking[4]!];
  const work = rows(input).rows[1];
  assert.ok(work?.kind === "work");
  assert.equal(work.failed, false);
});

function bookingRunId(index: number) {
  if (index < 3) return "run-1";
  if (index < 4) return "run-2";
  return "run-3";
}

test("a run finds its work line, and a run that only spoke finds the closest one", () => {
  const byRun = booking.map((message, index) => ({
    ...message,
    run_id: bookingRunId(index),
  }));
  const { entries, rows: result } = rows(byRun);
  const [first, second] = result.filter((row) => row.kind === "work");
  assert.ok(first?.kind === "work" && second?.kind === "work");
  assert.equal(workRowRun(first, entries), "run-1");
});

test("a work line is titled by the task its calls served, the latest when there are two (#276)", () => {
  const invoice = "Reply to Anna about the invoice.";
  const step = (id: string, intent: string, done = true): ChatMessage => ({
    role: "assistant",
    message_id: id,
    timestamp: 101,
    content: "",
    tool_calls: [
      done
        ? call(id, "bash", { command: "curl -s https://api.fastmail.com", intent }, "ok")
        : started(id, "bash", { command: "curl -s https://api.fastmail.com", intent }),
    ],
  });
  const plain: ChatMessage = {
    role: "assistant",
    message_id: "plain",
    timestamp: 102,
    content: "",
    tool_calls: [call("plain", "read", { path: "/notes/physio.md" }, "ok")],
  };
  const final: ChatMessage = { role: "assistant", message_id: "final", content: "Sent." };
  const ask = booking[0]!;
  assert.deepEqual(timeline([ask, step("a1", invoice, false)], true), [
    "u",
    "running(Reply to Anna about the invoice, 1)",
  ]);
  assert.deepEqual(timeline([ask, step("a1", invoice), plain, final]), [
    "u",
    "done(Reply to Anna about the invoice, 2)",
    "final",
  ]);
  assert.deepEqual(timeline([ask, step("a1", invoice), step("a2", "Book the dentist"), final]), [
    "u",
    "done(Book the dentist, 2)",
    "final",
  ]);
  assert.deepEqual(timeline([ask, plain, final]), ["u", "done(Read physio.md, 1)", "final"]);
});

test("a message that speaks and calls tools folds its words into the work line", () => {
  const input: ChatMessage[] = [
    booking[0]!,
    {
      role: "assistant",
      message_id: "on-it",
      timestamp: 101,
      content: "On it.",
      reasoning: "The owner wants two slots.",
      tool_calls: [call("open", "web_extract", { url: "https://medicare.hu" }, "ok")],
    },
    {
      role: "assistant",
      message_id: "final",
      timestamp: 140,
      content: "Booked.",
      reasoning: "Both confirmations came back.",
    },
  ];
  const result = rows(input);
  assert.deepEqual(timeline(input), ["u", "done(On it, 2)", "final"]);
  const work = result.rows[1];
  assert.ok(work?.kind === "work");
  // The final answer's reasoning is the last thing that happened in the work before it.
  assert.deepEqual(work.parts, [
    { index: 1, scope: "all" },
    { index: 2, scope: "reasoning" },
  ]);
});

test("the live line follows the latest step and starts before the first one", () => {
  assert.deepEqual(timeline(booking.slice(0, 1), true), ["u", "running(Thinking, 0)"]);
  const input: ChatMessage[] = [
    booking[0]!,
    {
      role: "assistant",
      message_id: "a1",
      timestamp: 101,
      content: "",
      tool_calls: [started("open", "web_extract", { url: "https://medicare.hu/booking" })],
    },
  ];
  assert.deepEqual(timeline(input, true), ["u", "running(Reading medicare.hu/booking, 1)"]);
  // The line keeps its key as its first step arrives, so it updates in place.
  assert.equal(rows(input, true).rows[1]?.key, rows(booking.slice(0, 1), true).rows[1]?.key);
  assert.deepEqual(timeline(booking.slice(0, 3), true), [
    "u",
    "done(Searched “Monostory Ágota”, 2)",
    "said",
  ]);
});

test("approval and reviewer notes fold into the work; a pending request stays visible", () => {
  const input: ChatMessage[] = [
    booking[0]!,
    booking[1]!,
    { role: "system", message_id: "review", content: "review:Allowed: reads a public page" },
    { role: "system", message_id: "approved", content: "Approved: Open the booking page" },
    { role: "system", message_id: "ask", content: "Approval requested: Pay for the booking" },
  ];
  // The reviewer's note is bookkeeping; the owner's approval reads as something they did.
  assert.deepEqual(timeline(input, true), ["u", "done(Searched “Monostory Ágota”, 3)", "ask"]);
  assert.deepEqual(timeline(input), ["u", "done(Searched “Monostory Ágota”, 3)"]);
});

test("Quiet's own events join the work around them instead of breaking the chat", () => {
  const input: ChatMessage[] = [
    booking[0]!,
    booking[1]!,
    {
      role: "user",
      message_id: "resume",
      timestamp: 150,
      content: "Quiet browser control update: The owner returned browser tab 1 to Quiet.",
      authorship: {
        actor: "quiet",
        certainty: "declared",
        trigger: "internal_event",
        trigger_id: "browser-resume:1",
        trigger_label: "Browser control returned",
      },
    },
    {
      role: "user",
      message_id: "exit",
      timestamp: 160,
      content: "[IMPORTANT: Background process fare-watch exited with code 0\nChecked 14 fares.]",
    },
    booking[3]!,
    booking[4]!,
  ];
  const result = rows(input);
  assert.deepEqual(timeline(input), ["u", "done(Read physio.md, 5)", "final"]);
  const work = result.rows[1];
  assert.ok(work?.kind === "work");
  assert.equal(work.request, "Book two physio slots");
  assert.deepEqual(
    work.rows.map((step) => step.title),
    [
      "Read medicare.hu/booking",
      "Searched “Monostory Ágota”",
      "You handed back the tab",
      "Background process fare-watch exited with code 0",
      "Read physio.md",
    ],
  );
});

test("a stretch of only thinking, notices, and approval notes gets no line of its own", () => {
  const resume: ChatMessage = {
    role: "user",
    message_id: "resume",
    timestamp: 150,
    content: "Quiet browser control update: The owner returned browser tab 1 to Quiet.",
    authorship: {
      actor: "quiet",
      certainty: "declared",
      trigger: "internal_event",
      trigger_id: "browser-resume:1",
      trigger_label: "Browser control returned",
    },
  };
  const input: ChatMessage[] = [
    booking[0]!,
    { role: "assistant", message_id: "said", timestamp: 101, content: "Tuesday is booked." },
    resume,
    { role: "system", message_id: "approved", content: "Approved: Open the booking page" },
    { role: "assistant", message_id: "held", timestamp: 160, content: "Still holding the tab." },
    { role: "assistant", message_id: "final", timestamp: 170, content: "Done.", reasoning: "Ok." },
  ];
  assert.deepEqual(timeline(input), ["u", "said", "held", "final"]);
  // While Quiet is still at it, the live line shows even before a real step arrives.
  assert.deepEqual(timeline(input.slice(0, 3), true), ["u", "said", "running(Thinking, 1)"]);
});

test("images and asks stay in the chat, where they were asked", () => {
  const input: ChatMessage[] = [
    booking[0]!,
    // What Quiet says just before it asks is the status of the work that leads to the ask.
    { role: "assistant", message_id: "say", content: "One thing first." },
    {
      role: "assistant",
      message_id: "ask",
      content: "",
      tool_calls: [call("ask", "ask_user", { message: "Which week?" }, "Asked (ask ask).")],
    },
    booking[3]!,
    booking[4]!,
  ];
  assert.deepEqual(timeline(input), [
    "u",
    "done(One thing first, 1)",
    "ask",
    "done(Read physio.md, 1)",
    "final",
  ]);
});

test("message_user is a Quiet bubble mid-turn, and intent still beats narration", () => {
  const input: ChatMessage[] = [
    booking[0]!,
    { ...booking[2]!, run_id: "r" },
    {
      role: "assistant",
      message_id: "tell",
      run_id: "r",
      content: "",
      tool_calls: [call("tell", "message_user", { content: "Heads-up: slow site." }, "ok")],
    },
    {
      role: "assistant",
      message_id: "told",
      run_id: "r",
      content: "Heads-up: slow site.",
      authorship: { actor: "agent", certainty: "declared", trigger: "internal_event" },
    },
    {
      role: "assistant",
      message_id: "a2",
      run_id: "r",
      content: "Checking Thursday now.",
      tool_calls: [
        call("read", "read", { path: "/notes/physio.md", intent: "Book two physio slots" }, "ok"),
      ],
    },
    { ...booking[4]!, run_id: "r" },
  ];
  assert.deepEqual(timeline(input), [
    "u",
    "done(Tuesday is booked, 1)",
    "told",
    "done(Book two physio slots, 2)",
    "final",
  ]);
});

test("the typing bubble's status follows Quiet's latest narration over an intent, else its latest step", () => {
  const status = (input: ChatMessage[]) =>
    rows(input, true).rows.flatMap((row) => (row.kind === "work" ? [workLineStatus(row)] : []));
  const withIntent: ChatMessage[] = [
    booking[0]!,
    {
      role: "assistant",
      message_id: "a1",
      content: "Checking Thursday now.",
      tool_calls: [
        started("read", "read", { path: "/notes/physio.md", intent: "Book two physio slots" }),
      ],
    },
  ];
  assert.deepEqual(status(withIntent), ["Checking Thursday now"]);
  assert.deepEqual(status(booking.slice(0, 2)), ["Searched “Monostory Ágota”"]);
  assert.deepEqual(
    rows(booking).rows.flatMap((row) => (row.kind === "work" ? [workLineStatus(row)] : [])),
    [undefined],
  );
});

test("connect offers anchor after the work that made them", () => {
  const { entries, rows: result } = rows(booking.slice(0, 2));
  const anchored = anchorConnectOffers(result, entries, [{ offerId: "o", toolCallId: "search" }]);
  assert.deepEqual([...anchored.keys()], [result[1]?.key]);
});

test("answers split into one bubble per paragraph without breaking structure", () => {
  assert.deepEqual(
    splitChatBubbles(
      [
        "All done.",
        "",
        "## Bookings",
        "",
        "- Tue 16:00",
        "",
        "- Thu 09:20",
        "  with a hold",
        "",
        "```",
        "a",
        "",
        "b",
        "```",
        "",
        "Accept the invites.",
      ].join("\n"),
    ),
    [
      "All done.",
      "## Bookings\n\n- Tue 16:00\n\n- Thu 09:20\n  with a hold",
      "```\na\n\nb\n```",
      "Accept the invites.",
    ],
  );
  assert.deepEqual(splitChatBubbles("\n\n"), []);
});

test("a document quoted between two thematic breaks stays in one bubble", () => {
  const draft = [
    "Here's the draft.",
    "",
    "**To:** passport@bpcoffeeweek.hu",
    "**Attachments:** IMG_5618.HEIC, IMG_5619.PNG",
    "",
    "---",
    "",
    "Szia!",
    "",
    "Név: [NEVED]",
    "E-mail: [E-MAILED]",
    "",
    "Üdvözlettel,",
    "[NEVED]",
    "",
    "***",
    "",
    "The deadline is Sunday.",
  ].join("\n");
  assert.deepEqual(splitChatBubbles(draft), [
    "Here's the draft.",
    "**To:** passport@bpcoffeeweek.hu\n**Attachments:** IMG_5618.HEIC, IMG_5619.PNG",
    "Szia!\n\nNév: [NEVED]\nE-mail: [E-MAILED]\n\nÜdvözlettel,\n[NEVED]",
    "The deadline is Sunday.",
  ]);
});

test("a thematic break without a partner only splits and never shows", () => {
  assert.deepEqual(splitChatBubbles("First.\n\n- - -\n\nSecond.\n\nThird."), [
    "First.",
    "Second.",
    "Third.",
  ]);
  assert.deepEqual(
    splitChatBubbles("One.\n\n___\n\nTwo.\n\nThree.\n\n---\n\nFour.\n\n---\n\nFive.\n\nSix."),
    ["One.", "Two.\n\nThree.", "Four.", "Five.", "Six."],
  );
});

test("rules inside code and setext underlines are not thematic breaks", () => {
  assert.deepEqual(
    splitChatBubbles("Before.\n\n```yaml\n---\nkey: 1\n```\n\nAfter.\n\n---\n\nEnd."),
    ["Before.", "```yaml\n---\nkey: 1\n```", "After.", "End."],
  );
  assert.deepEqual(splitChatBubbles("Title\n---\n\nBody.\n\n---\n\nNext."), [
    "Title\n---",
    "Body.",
    "Next.",
  ]);
  // A list item's paragraph cannot take an underline, so the rule under it is a break.
  assert.deepEqual(splitChatBubbles("- item\n---\nAfter."), ["- item", "After."]);
});

test("only prose with inline marks counts as a plain bubble", () => {
  assert.equal(isPlainChatBubble("It's **real**, see [fly4free](https://fly4free.com)."), true);
  for (const rich of [
    "## Tue",
    "- a",
    "1. a",
    "> quote",
    "| a |",
    "```\nx\n```",
    "MEDIA:/a.png",
    "---",
    "Before\n***",
    "_ _ _",
  ])
    assert.equal(isPlainChatBubble(rich), false, rich);
});
