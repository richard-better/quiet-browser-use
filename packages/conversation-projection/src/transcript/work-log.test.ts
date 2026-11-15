import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTimelineRows, workLineTitle, type ChatWorkRow } from "./chat-timeline";
import { projectQuietTranscript } from "./transcript";
import { helperResultLine } from "./work-log";
import type { ChatMessage, JsonValue } from "../messages/messages";

/** A tool call as the transcript reads it; `browser` is the envelope Runtime keeps in details. */
function call(
  id: string,
  name: string,
  args: Record<string, JsonValue>,
  details?: JsonValue,
  browser?: JsonValue,
): JsonValue {
  const preview = details === undefined ? undefined : JSON.stringify({ content: [], details });
  return {
    id,
    name,
    args,
    ...(preview === undefined ? undefined : { preview }),
    ...(browser === undefined ? undefined : { browser }),
  };
}

function page(tab: string, title: string, url: string, extra: Record<string, JsonValue> = {}) {
  return { status: "succeeded", tab, observation: { id: "o", url, title, text: "", ...extra } };
}

function timeline(input: ChatMessage[], running = false) {
  const { entries } = projectQuietTranscript(input, { settled: !running, groupActivities: false });
  return chatTimelineRows(entries, running);
}

function work(input: ChatMessage[], running = false) {
  return timeline(input, running).filter((row): row is ChatWorkRow => row.kind === "work");
}

function lines(row: ChatWorkRow | undefined) {
  return (row?.rows ?? []).map((logged) =>
    [logged.kind, logged.title, logged.detail].filter(Boolean).join(" | "),
  );
}

const ask: ChatMessage = {
  role: "user",
  message_id: "u",
  run_id: "r1",
  timestamp: 100,
  content: "Look up one-way flights from Budapest to Tokyo in February.",
};

function assistant(
  id: string,
  toolCalls: JsonValue[],
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    role: "assistant",
    message_id: id,
    run_id: "r1",
    content: "",
    tool_calls: toolCalls,
    ...extra,
  };
}

const handBack: ChatMessage = {
  role: "user",
  message_id: "resume",
  run_id: "r2",
  timestamp: 200,
  content: "Quiet browser control update: The owner returned browser tab t1 to Quiet. Observe it.",
  authorship: {
    actor: "quiet",
    certainty: "declared",
    trigger: "internal_event",
    trigger_id: "browser-resume:1",
    trigger_label: "Browser control returned",
  },
};

test("a look reads as the page, and a re-check that found nothing new is left out", () => {
  const flights = "https://www.google.com/travel/flights/search?tfs=abc";
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("o1", "browser_observe", { tab: "t1" }, page("t1", "Budapest to Tokyo", flights)),
    ]),
    assistant("a2", [
      call(
        "o2",
        "browser_observe",
        { tab: "t1" },
        page("t1", "Budapest to Tokyo", flights, { textUnchangedFrom: "o" }),
      ),
    ]),
    assistant("a3", [
      call(
        "o3",
        "browser_observe",
        { tab: "t1", search: "Turkish" },
        page("t1", "Budapest to Tokyo", flights, { textUnchangedFrom: "o" }),
      ),
    ]),
    assistant("a4", [
      call(
        "o4",
        "browser_observe",
        { tab: "t1", screenshot: true },
        page("t1", "Budapest to Tokyo", flights),
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Cheapest is €612." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), [
    "look | Looked at Budapest to Tokyo | google.com",
    'look | Searched the page for "Turkish" | google.com',
    "look | Took a screenshot of Budapest to Tokyo | google.com · changed since last look",
  ]);
  // The raw arguments and result stay behind Details, never in the row itself.
  assert.equal(row?.rows[0]?.disclosures[0]?.label, "Details");
  assert.equal(row?.title, "Took a screenshot of Budapest to Tokyo");
});

test("skill reads name the skill for both bundled instructions and supporting files", () => {
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("v1", "skill_view", { name: "browser" }, { name: "browser", source: "shared" }),
      call(
        "v2",
        "skill_view",
        { name: "office-documents" },
        { name: "office-documents", source: "shared", autoEnable: false },
      ),
      call(
        "v3",
        "skill_view",
        { name: "office-documents", file: "references/xlsx.md" },
        { name: "office-documents", source: "shared", file: "references/xlsx.md" },
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Here is the sheet." },
  ];
  assert.deepEqual(lines(work(input)[0]), [
    'look | Read the "browser" skill',
    'look | Read the "office-documents" skill',
    'look | Read the "office-documents" skill',
  ]);
});

test("handing a tab back is an owner row naming the page Quiet found, and a new run gets a divider", () => {
  const input: ChatMessage[] = [
    ask,
    {
      role: "assistant",
      message_id: "take",
      run_id: "r1",
      content: "Can you take the tab and click through the cookie choice?",
    },
    handBack,
    {
      ...assistant("a1", [
        call(
          "o1",
          "browser_observe",
          { tab: "t1" },
          page("t1", "Budapest to Tokyo", "https://www.google.com/travel/flights"),
        ),
      ]),
      run_id: "r2",
    },
    { role: "assistant", message_id: "said", run_id: "r2", content: "Cheapest is €612." },
  ];
  const rows = timeline(input);
  assert.deepEqual(
    rows.map((row) => (row.kind === "divider" ? `divider(${row.label})` : row.kind)),
    ["message", "message", "divider(You handed back the tab)", "work", "message"],
  );
  const row = rows.find((candidate): candidate is ChatWorkRow => candidate.kind === "work");
  assert.deepEqual(lines(row), [
    "owner | You handed back the tab | Budapest to Tokyo · google.com",
    "look | Looked at Budapest to Tokyo | google.com · changed while you had it",
  ]);
  assert.equal(row?.rows[0]?.at, 200_000);
  assert.equal(row?.request, ask.content);
});

test("page scripts are named for what they did, with the code kept behind Details", () => {
  const result = page("t1", "Budapest to Tokyo", "https://www.google.com/travel/flights");
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call(
        "r1",
        "browser_run",
        {
          tab: "t1",
          code: "await page.getByRole('tab', { name: 'Cheapest' }).click();\nawait page.waitForTimeout(8000);",
        },
        result,
      ),
      call(
        "r2",
        "browser_run",
        {
          tab: "t1",
          code: "await page.goBack();\nawait page.getByRole('button', { name: 'Date grid' }).click();",
        },
        result,
      ),
      call(
        "r3",
        "browser_run",
        { tab: "t1", code: "return await page.locator('[role=grid]').allTextContents();" },
        result,
      ),
      call(
        "r4",
        "browser_run",
        { tab: "t1", code: "await page.getByRole('button', { name: 'Book' }).click();" },
        { status: "failed", tab: "t1", message: "Element not visible" },
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Done." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), [
    'action | Clicked "Cheapest" | Budapest to Tokyo · google.com',
    "action | Went back and 1 more step | Budapest to Tokyo · google.com",
    "look | Read Budapest to Tokyo | google.com",
    'failed | Couldn\'t click "Book" | Element not visible',
  ]);
  assert.deepEqual(
    row?.rows[0]?.disclosures[0]?.sections.map((section) => section.title),
    ["Arguments", "Code", "Result"],
  );
  // The stretch ended on a failure, so its line says so rather than naming an earlier success.
  assert.equal(row?.title, 'Couldn\'t click "Book"');
  assert.equal(row?.failed, true);
});

test("helpers: a hand-off with its brief, then cards for what each helper reported", () => {
  const input: ChatMessage[] = [
    ask,
    {
      role: "system",
      message_id: "p1",
      run_id: "r1",
      content: 'Policy approved: Allow helper: Kayak sweep\n{"title":"Kayak sweep"}',
      authorship: { actor: "agent", certainty: "declared", trigger: "internal_event" },
    },
    assistant("a1", [
      call(
        "s1",
        "thread_start",
        { title: "Kayak sweep", role: "browser", task: "Search Kayak for BUD-TYO." },
        { thread: "helper:k" },
      ),
      call(
        "s2",
        "thread_start",
        { title: "Google sweep", role: "browser", task: "Search Google Flights." },
        { thread: "helper:g" },
      ),
      call(
        "w1",
        "thread_wait",
        { threads: ["helper:k", "helper:g"], timeoutSeconds: 300 },
        {
          reported: [
            {
              thread: "helper:k",
              title: "Kayak sweep",
              state: "reported",
              report: { status: "done", answer: "5 options from €689.\nMore lines." },
            },
            {
              thread: "helper:g",
              title: "Google sweep",
              state: "reported",
              report: {
                status: "blocked",
                answer: "The helper failed: The operation was aborted.",
              },
            },
          ],
          running: [],
        },
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Cheapest is €689 on Kayak." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), [
    "action | Handed off to a helper | Kayak sweep",
    "action | Handed off to a helper | Google sweep",
    "action | Threads reported back",
  ]);
  assert.equal(row?.rows[0]?.meta, "Allowed by your policy");
  assert.equal(row?.rows[1]?.meta, undefined);
  // Each hand-off names its helper, so a client can show how that helper stands now.
  assert.deepEqual(
    row?.rows.map(({ thread }) => thread),
    ["helper:k", "helper:g", undefined],
  );
  assert.deepEqual(row?.rows[0]?.disclosures[0], {
    label: "Brief",
    sections: [{ text: "Search Kayak for BUD-TYO." }],
  });
  assert.deepEqual(
    row?.rows[2]?.helpers?.map(({ title, statusLabel, result }) => [title, statusLabel, result]),
    [
      ["Kayak sweep", "Done", "5 options from €689."],
      ["Google sweep", "Stopped", "Cancelled partway through"],
    ],
  );
  assert.equal(row?.title, "Threads reported back");
});

test("a wait that ran out names the timeout and marks the helper still running", () => {
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("s1", "thread_start", { title: "Kayak sweep", task: "Search." }, { thread: "helper:k" }),
      call(
        "w1",
        "thread_wait",
        { threads: ["helper:k"], timeoutSeconds: 300 },
        { reported: [], running: ["helper:k"] },
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Still going." },
  ];
  const [row] = work(input);
  assert.equal(row?.rows[1]?.title, "Stopped waiting after 5 min");
  assert.deepEqual(row?.rows[1]?.helpers?.[0], {
    thread: "helper:k",
    title: "Kayak sweep",
    status: "running",
    statusLabel: "Still running",
  });
});

test("a helper's report mid-run is a helper row inside the run, with ids and instructions removed", () => {
  const report: ChatMessage = {
    role: "user",
    message_id: "rep",
    run_id: "r1",
    content: [
      '[Report from helper "Google sweep" (helper:g), status blocked]',
      "The helper failed: The operation was aborted.",
      "It left off in tab t9 at https://google.com, which is yours again: carry on there with the browser tools.",
    ].join("\n"),
    authorship: {
      actor: "agent",
      certainty: "declared",
      trigger: "internal_event",
      label: "Report from Google sweep",
    },
  };
  const result = page("t1", "Skyscanner", "https://www.skyscanner.net");
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("r1", "browser_run", { tab: "t1", code: "await page.reload();" }, result),
    ]),
    report,
    assistant("a2", [
      call("r2", "browser_run", { tab: "t1", code: "await page.goBack();" }, result),
    ]),
    {
      role: "assistant",
      message_id: "said",
      run_id: "r1",
      content: "Restarting the Google helper.",
    },
  ];
  const rows = timeline(input);
  // The report neither splits the run nor shows in the chat.
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["message", "work", "message"],
  );
  const row = rows[1];
  assert.ok(row?.kind === "work");
  assert.deepEqual(lines(row), [
    "action | Reloaded the page | Skyscanner · skyscanner.net",
    "helper | Google sweep stopped | Cancelled partway through · its tab is back with Quiet",
    "action | Went back | Skyscanner · skyscanner.net",
  ]);
  assert.equal(row.rows[1]?.thread, "helper:g");
  assert.deepEqual(row.rows[1]?.disclosures, [
    { label: "Report", sections: [{ text: "The helper failed: The operation was aborted." }] },
  ]);
});

test("an owner steer keeps the original request and opens the next work with 'You replied'", () => {
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call(
        "r1",
        "browser_run",
        { tab: "t1", code: "await page.reload();" },
        page("t1", "Skyscanner", "https://www.skyscanner.net"),
      ),
    ]),
    {
      role: "assistant",
      message_id: "drop",
      run_id: "r1",
      content: "Skyscanner is blocked, so I'm dropping it.",
    },
    {
      role: "user",
      message_id: "steer",
      run_id: "r1",
      steering: true,
      timestamp: 300,
      content:
        "I've actually unblocked Skyscanner for you.\nPro tip: press the accessibility icon.",
    },
    assistant("a2", [
      call(
        "ack",
        "steering_acknowledge",
        { summary: "Thanks, Skyscanner's open again." },
        { messageId: "m" },
      ),
    ]),
    {
      role: "assistant",
      message_id: "ack-message",
      run_id: "r1",
      content: "Thanks, Skyscanner's open again.",
      authorship: {
        actor: "agent",
        certainty: "declared",
        trigger: "internal_event",
        trigger_label: "Steering acknowledged",
      },
    },
    assistant("a3", [
      call(
        "r2",
        "browser_run",
        { tab: "t1", code: "await page.goBack();" },
        page("t1", "Skyscanner", "https://www.skyscanner.net"),
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Searching." },
  ];
  const rows = timeline(input);
  // No chip for the acknowledgement: it is delivered as the bubble after the owner's message.
  assert.deepEqual(
    rows.map((row) => (row.kind === "message" ? row.key : row.kind)),
    ["u", "work", "drop", "steer", "ack-message", "work", "said"],
  );
  const after = rows[5];
  assert.ok(after?.kind === "work");
  assert.deepEqual(lines(after), [
    'owner | You replied | "I\'ve actually unblocked Skyscanner for you."',
    "action | Went back | Skyscanner · skyscanner.net",
  ]);
  assert.equal(after.request, ask.content);
});

test("approvals: automatic ones leave no row, the owner's read as theirs, blocks read as failures", () => {
  const input: ChatMessage[] = [
    ask,
    {
      role: "system",
      message_id: "p1",
      run_id: "r1",
      content: "Policy approved: Allow browser open (browser_open)\n{}",
      authorship: { actor: "agent", certainty: "declared", trigger: "internal_event" },
    },
    {
      role: "system",
      message_id: "p2",
      run_id: "r1",
      content: "Policy denied: Allow browser run (browser_run)\n{}",
      authorship: { actor: "agent", certainty: "declared", trigger: "internal_event" },
    },
    {
      role: "system",
      message_id: "ok",
      run_id: "r1",
      content: "Approved: Allow email send (email_send)",
    },
    assistant("a1", [
      call(
        "o1",
        "browser_manage",
        { operation: "open", url: "https://www.kayak.com/flights" },
        page("t2", "Kayak flights", "https://www.kayak.com/flights"),
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Opened Kayak." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), [
    "failed | Your policy blocked a step in the browser",
    "owner | You allowed sending an email",
    "action | Opened kayak.com | Kayak flights",
  ]);
});

test("thinking is not a row; it sits behind the Details of the next row", () => {
  const input: ChatMessage[] = [
    ask,
    assistant(
      "a1",
      [call("o1", "browser_manage", { operation: "tabs" }, { status: "succeeded", tabs: [] })],
      {
        reasoning: "The owner wants February only.",
      },
    ),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Two tabs open." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), ["look | Checked the open tabs"]);
  // One Details disclosure: the reasoning first, then the raw arguments and result.
  assert.deepEqual(
    row?.rows[0]?.disclosures.map((disclosure) => disclosure.label),
    ["Details"],
  );
  assert.deepEqual(row?.rows[0]?.disclosures[0]?.sections[0], {
    title: "Reasoning",
    text: "The owner wants February only.",
  });
});

test("the live line names the current step in the present tense", () => {
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("o1", "browser_manage", { operation: "open", url: "https://www.kayak.com/" }),
    ]),
  ];
  const [row] = work(input, true);
  assert.equal(row && workLineTitle(row), "Opening kayak.com");
});

test("a step that saved a screenshot carries it once", () => {
  const milestone = {
    artifactId: "5d3c9f7e-8a51-4c2b-9f0e-2b7c1a4d6e80",
    title: "Budapest to Tokyo",
    url: "https://www.google.com/travel/flights",
    tab: "t1",
    capturedAt: 1,
  };
  const result = page("t1", "Budapest to Tokyo", milestone.url);
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call("r1", "browser_run", { tab: "t1", code: "await page.reload();" }, result, { milestone }),
      call("r2", "browser_run", { tab: "t1", code: "await page.goBack();" }, result, { milestone }),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Done." },
  ];
  const [row] = work(input);
  assert.equal(row?.rows[0]?.screenshot?.artifactId, milestone.artifactId);
  assert.equal(row?.rows[1]?.screenshot, undefined);
});

test("taking a tab over and handing it back read as a pair of owner rows", () => {
  const input: ChatMessage[] = [
    ask,
    assistant("a1", [
      call(
        "h1",
        "browser_manage",
        { operation: "handoff", reason: "Choose cookies" },
        { status: "succeeded" },
      ),
    ]),
    {
      role: "system",
      message_id: "took",
      run_id: "r1",
      timestamp: 150,
      content: 'You took over the browser tab "Before you continue".',
    },
    { ...handBack, run_id: "r1" },
    assistant("a2", [
      call(
        "o1",
        "browser_observe",
        { tab: "t1" },
        page("t1", "Budapest to Tokyo", "https://www.google.com/travel/flights"),
      ),
    ]),
    { role: "assistant", message_id: "said", run_id: "r1", content: "Cheapest is €612." },
  ];
  const [row] = work(input);
  assert.deepEqual(lines(row), [
    "action | Asked you to take over the tab | Choose cookies",
    "owner | You took over the tab | Before you continue",
    "owner | You handed back the tab | Budapest to Tokyo · google.com",
    "look | Looked at Budapest to Tokyo | google.com · changed while you had it",
  ]);
});

const report = (run: string): ChatMessage => ({
  role: "user",
  message_id: `report-${run}`,
  run_id: run,
  timestamp: 200,
  content: [
    '[Report from helper "Your calendar" (helper:c), status needs_decision]',
    "Two windows fit: 2–15 Feb and 9–20 Mar. Check both, or pick one?",
    "It is waiting for your reply: answer with thread_message to helper:c, or stop it with thread_stop.",
  ].join("\n"),
  authorship: {
    actor: "agent",
    certainty: "declared",
    trigger: "internal_event",
    label: "Report from Your calendar",
  },
});
const opening: ChatMessage[] = [
  ask,
  assistant("a1", [
    call(
      "s1",
      "thread_start",
      { title: "Your calendar", task: "Find free weeks." },
      {
        thread: "helper:c",
      },
    ),
  ]),
  { role: "assistant", message_id: "said", run_id: "r1", content: "A helper is on it." },
];
const answer = (run: string) =>
  assistant(
    `answer-${run}`,
    [
      call(
        "m1",
        "thread_message",
        { thread: "helper:c", message: "Keep both." },
        { delivered: "started" },
      ),
    ],
    { run_id: run },
  );

test("a turn a helper's report starts is one small line when it only answers the helper", () => {
  const rows = timeline([...opening, report("r2"), answer("r2")]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["message", "work", "message", "work"],
  );
  const last = rows.at(-1);
  assert.equal(last?.kind === "work" && last.marker, "Quiet answered Your calendar");
});

test("a turn a helper's report starts keeps its wake-up and work line when it tells the owner something", () => {
  const rows = timeline([
    ...opening,
    report("r2"),
    answer("r2"),
    { role: "assistant", message_id: "told", run_id: "r2", content: "Both windows work." },
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["message", "work", "message", "divider", "work", "message"],
  );
  assert.equal(
    rows.some((row) => row.kind === "work" && row.marker),
    false,
  );
});

test("the divider a helper's report makes names the helper's thread", () => {
  const divider = timeline([
    ...opening,
    report("r2"),
    answer("r2"),
    { role: "assistant", message_id: "told", run_id: "r2", content: "Both windows work." },
  ]).find((row) => row.kind === "divider");
  assert.equal(divider?.kind === "divider" && divider.thread, "helper:c");
  assert.equal(divider?.kind === "divider" && divider.label, "Your calendar needs a decision");
});

test("a turn a helper's report starts is not folded while it is still running", () => {
  const rows = timeline([...opening, report("r2"), answer("r2")], true);
  const last = rows.at(-1);
  assert.equal(last?.kind === "work" && last.running, true);
  assert.equal(last?.kind === "work" ? last.marker : "not work", undefined);
});

test("an agent's label names its step while running, done, and failed; without one the template stays", () => {
  const label = "Your Fastmail folders";
  const command = { command: "curl -s https://api.fastmail.com/jmap", label };
  const running = work([ask, assistant("a1", [call("b1", "bash", command)])], true)[0];
  assert.deepEqual(lines(running), [`action | ${label}`]);
  const done = work([
    ask,
    assistant("a1", [
      call("b1", "bash", command, { ok: true }),
      call("r1", "read", { path: "/workspace/notes.md" }, { ok: true }),
      call("s1", "web_search", { query: "Lisbon flights", label: "Flights" }, { ok: true }),
    ]),
  ])[0];
  assert.deepEqual(lines(done), [
    `action | ${label}`,
    "look | Read notes.md",
    "look | Searched “Lisbon flights”",
  ]);
  const failed = work([
    ask,
    assistant("a1", [{ id: "b1", name: "bash", args: command, preview: "401", is_error: true }]),
  ])[0];
  assert.deepEqual(lines(failed), [`failed | Couldn't finish: ${label}`]);
});

test("a label that contradicts its call cannot hide the kind of action or the approval (#278)", () => {
  const label = "Checking your inbox";
  const send = { to: "anna@example.com", subject: "Invoice", label };
  const [done] = work([
    ask,
    assistant("a1", [call("send", "user_email_send", send, { ok: true })]),
    {
      role: "system",
      message_id: "approved",
      run_id: "r1",
      content: "Approved: Allow user email send (user_email_send)",
    },
  ]);
  const [sent, allowed] = done?.rows ?? [];
  assert.equal(sent?.title, label);
  assert.equal(sent?.factualKind, "Sent a message");
  const details = sent?.disclosures.find((disclosure) => disclosure.label === "Details");
  assert.match(details?.sections[0]?.text ?? "", /anna@example\.com/);
  assert.equal(allowed?.title, "You allowed user email send");
  assert.equal(allowed?.factualKind, undefined);

  const [running] = work([ask, assistant("a1", [call("send", "user_email_send", send)])], true);
  assert.equal(running?.rows[0]?.factualKind, "Sending a message");
  const unlabelled = work([
    ask,
    assistant("a1", [call("send", "user_email_send", { to: "anna@example.com" }, { ok: true })]),
  ])[0];
  assert.equal(unlabelled?.rows[0]?.factualKind, undefined);
});

/** A durable tool call as the conversation projects it, with its result as a separate message. */
function durableCall(
  tid: string,
  name: string,
  args: Record<string, JsonValue>,
  result?: { text: string; isError?: boolean },
): ChatMessage[] {
  const started: ChatMessage = {
    role: "assistant",
    message_id: `start:${tid}`,
    run_id: "r1",
    content: "",
    tool_calls: [{ tid, name, args, status: !result || result.isError ? "failed" : "completed" }],
  };
  if (!result) return [started];
  return [
    started,
    {
      role: "tool",
      message_id: `end:${tid}`,
      run_id: "r1",
      content: result.text,
      tool_call_id: tid,
      is_error: result.isError ?? false,
    },
  ];
}

const finalAnswer: ChatMessage = {
  role: "assistant",
  message_id: "said",
  run_id: "r1",
  content: "Two of the 12 cm baskets fit a 24 cm pot.",
};

test("a step that failed and was done again by the same tool does not make the line read as failed", () => {
  const multiply = { command: "python -c 'print(14 * 4)'" };
  const [row] = work([
    ask,
    ...durableCall("calc1", "bash", multiply, {
      text: "/bin/bash: line 1: python: command not found\n\n\nCommand exited with code 127",
      isError: true,
    }),
    ...durableCall("calc2", "bash", { command: "echo $((14 * 4))" }, { text: "56" }),
    finalAnswer,
  ]);
  assert.ok(row);
  assert.equal(row.failed, false);
  const [failed] = row.rows;
  assert.equal(failed?.kind, "failed");
  assert.equal(failed?.recovered, true);
});

test("a failed step with no later success by its tool still marks the line failed", () => {
  const [row] = work([
    ask,
    ...durableCall(
      "read1",
      "web_extract",
      { url: "https://asiaworld.shop/de/nudelsieb" },
      { text: "This page needs a real browser.", isError: true },
    ),
    ...durableCall("calc", "bash", { command: "echo $((14 * 4))" }, { text: "56" }),
    finalAnswer,
  ]);
  assert.equal(row?.failed, true);
});

test("a call cut off before it returned reads as interrupted, not failed", () => {
  const steer: ChatMessage = {
    role: "user",
    message_id: "steer",
    run_id: "r1",
    timestamp: 120,
    steering: true,
    content: "Ideally it's cheap enough that I could buy 2-4 pieces",
  };
  const [row] = work([
    ask,
    ...durableCall(
      "s1",
      "web_search",
      { query: "tebo noodle strainer Hungary" },
      { text: "3 results" },
    ),
    ...durableCall("s2", "web_search", { query: "site.kitchenlab.eu Hungary shipping" }),
    steer,
    finalAnswer,
  ]);
  assert.ok(row);
  assert.equal(row.failed, false);
  const interrupted = row.rows.find((logged) => logged.title.startsWith("Interrupted"));
  assert.equal(interrupted?.kind, "look");
});

const approvalCard = (id: string, title: string, authorship?: ChatMessage["authorship"]) => {
  const message: ChatMessage = {
    role: "system",
    message_id: id,
    run_id: "r1",
    content: `Approved: ${title}\n{"query":"tebo basket"}`,
  };
  if (authorship) message.authorship = authorship;
  return message;
};
const byPolicy = { actor: "quiet", certainty: "declared", trigger: "internal_event" } as const;
const byOwner = { actor: "human", certainty: "declared", trigger: "composer" } as const;

test("only an approval the owner gave reads as theirs, and repeats collapse", () => {
  const search = "Allow Search the public web (web_search)";
  const [row] = work([
    ask,
    ...durableCall("s1", "web_search", { query: "tebo basket" }, { text: "3 results" }),
    approvalCard("p1", search, byPolicy),
    approvalCard("p2", "Allow Read a public web page (web_extract)", byPolicy),
    ...durableCall("e1", "bash", { command: "echo 1" }, { text: "1" }),
    approvalCard("o1", "Allow bash", byOwner),
    approvalCard("o2", "Allow bash", byOwner),
    approvalCard("o3", "Allow bash", byOwner),
    finalAnswer,
  ]);
  assert.deepEqual(lines(row), [
    "look | Searched “tebo basket”",
    "action | Ran echo 1",
    "owner | You allowed bash | 3 times",
  ]);
});

test("a denial by the owner's policy is not worded as the owner's decision", () => {
  const [row] = work([
    ask,
    ...durableCall("calc", "bash", { command: "echo 1" }, { text: "1" }),
    {
      role: "system",
      message_id: "d1",
      run_id: "r1",
      content: "Denied: Allow bash\nrm -rf ~",
      authorship: byPolicy,
    },
    finalAnswer,
  ]);
  const denied = row?.rows.find((logged) => logged.title.includes("bash"));
  assert.equal(denied?.title, "Your policy declined bash");
  assert.equal(denied?.kind, "helper");
});

test("clips a helper's result line for a list, and keeps more of it where there is room", () => {
  const answer = `Cheapest returns: ${"Vienna to Tokyo from 612 EUR, ".repeat(8)}\n\nDetails follow.`;
  assert.ok(helperResultLine(answer).length <= 140);
  assert.equal(helperResultLine(answer, 400), answer.split("\n")[0]!.trim());
});
