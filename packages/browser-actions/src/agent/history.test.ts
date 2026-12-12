import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { EFFECT_LINES, SNAPSHOT_MARKER, SUPERSEDED } from "../page";
import { KEPT_CHANGES, KEPT_SNAPSHOT, requestHistory, STALE_SNAPSHOTS } from "./history";

const result = (id: string, text: string, toolName = "page_read"): AgentMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName,
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 0,
});
const task = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
const page = (name: string, size: number) =>
  `Done.\nPage: ${name}${SNAPSHOT_MARKER}${name.repeat(Math.ceil(size / name.length)).slice(0, size)}`;
const texts = (messages: AgentMessage[]) =>
  messages.flatMap((message) =>
    message.role === "toolResult"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : message.role === "user" && typeof message.content === "string"
        ? [message.content]
        : [],
  );

test("a large snapshot leaves the request once a later one supersedes it; a small one stays", () => {
  const big = page("A", KEPT_SNAPSHOT + 100);
  const small = page("B", 100);
  const latest = page("C", KEPT_SNAPSHOT + 100);
  const history: AgentMessage[] = [
    task("Task"),
    result("1", big),
    result("2", "Search found: one line"),
    result("3", small),
    result("4", latest),
  ];
  const sent = texts(requestHistory(history, 0));
  assert.equal(sent[1], `Done.\nPage: A${SNAPSHOT_MARKER}${SUPERSEDED}`);
  assert.equal(sent[2], "Search found: one line");
  assert.equal(sent[3], small);
  assert.equal(sent[4], latest);
  // The stored history keeps every snapshot, and the same history gives the same request.
  assert.equal(texts(history)[1], big);
  assert.deepEqual(requestHistory(history, 0), requestHistory(history, 0));
});

test("another part of the same page stays; the same part again, or another page, supersedes it", () => {
  const part = (url: string, number: number) =>
    `Done.\nPage: Standings <${url}>${SNAPSHOT_MARKER}${number ? `[Part ${number} of the page]\n` : ""}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
  const standings = "https://example.test/standings";
  const reading = texts(
    requestHistory(
      [task("Task"), result("1", part(standings, 0)), result("2", part(standings, 1))],
      0,
    ),
  );
  // Both halves of the page the agent is reading stay.
  assert.equal(reading[1], part(standings, 0));
  assert.equal(reading[2], part(standings, 1));
  const reread = texts(
    requestHistory(
      [
        task("Task"),
        result("1", part(standings, 0)),
        result("2", part(standings, 1)),
        result("3", part(standings, 0)),
        result("4", part("https://example.test/other", 0)),
      ],
      0,
    ),
  );
  assert.ok(reread.slice(1, 4).every((text) => text.endsWith(SUPERSEDED)));
  assert.equal(reread[4], part("https://example.test/other", 0));
});

test("an action's result on the page supersedes every earlier part of it", () => {
  const standings = "https://example.test/standings";
  const part = (number: number, head = "Done.") =>
    `${head}\nPage: Standings <${standings}>${SNAPSHOT_MARKER}${number ? `[Part ${number} of the page]\n` : ""}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
  const sent = texts(
    requestHistory(
      [
        task("Task"),
        result("1", part(0)),
        result("2", part(1)),
        result("3", part(2, `Done.\n${EFFECT_LINES.changed}\n- button "Sort Most helpful"`)),
      ],
      0,
    ),
  );
  assert.ok(sent[1]!.endsWith(SUPERSEDED));
  assert.ok(sent[2]!.endsWith(SUPERSEDED));
  assert.ok(sent[3]!.includes("Sort Most helpful"));
});

test("the start page in the first message is superseded like any other snapshot", () => {
  const opening = `Task\n\nThe browser is open:\n${page("S", KEPT_SNAPSHOT + 10)}`;
  const sent = texts(requestHistory([task(opening), result("1", page("N", 10))], 0));
  assert.match(sent[0]!, /^Task\n\nThe browser is open:\nDone\.\nPage: S/u);
  assert.ok(sent[0]!.endsWith(SUPERSEDED));
});

test("screenshots expire together and the newest pair stays across cuts", () => {
  const shot = (id: string): AgentMessage => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "page_screenshot",
    content: [
      { type: "text", text: `Screenshot ${id}` },
      { type: "image", mimeType: "image/jpeg", data: id },
    ],
    isError: false,
    timestamp: 0,
  });
  const messages = Array.from({ length: 8 }, (_, i) => shot(String(i)));
  const requests = messages.map((_, i) => requestHistory(messages.slice(0, i + 1)));
  const ids = (request: AgentMessage[]) =>
    request
      .flatMap((m) =>
        m.role === "toolResult"
          ? m.content.flatMap((p) => (p.type === "image" ? [p.data] : []))
          : [],
      )
      .join("");
  assert.deepEqual(requests.map(ids), ["0", "01", "012", "0123", "34", "345", "3456", "67"]);
  for (const i of [1, 2, 3, 5, 6]) assert.deepEqual(requests[i]!.slice(0, -1), requests[i - 1]);
  assert.match(JSON.stringify(requests[4]), /Screenshot left out/u);
  assert.equal(ids(messages), "01234567");
});

const observed = (tab: number, url: string, part = 0, effect = "") =>
  `Done.\n${effect}\nPage: Test <${url}>\nTabs:\n* [${tab}] Test <${url}>${SNAPSHOT_MARKER}${part ? `[Part ${part} of the page]\n` : ""}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
const find = (id: string, text: string) => result(id, text, "page_find");

test("tab switches retain the latest snapshot of every tab, even at the same URL", () => {
  for (const other of ["https://other.test", "https://example.test"]) {
    const first = observed(0, "https://example.test");
    const second = observed(1, other, 0, EFFECT_LINES.navigated);
    const third = observed(0, "https://example.test");
    const sent = texts(
      requestHistory([result("1", first), result("2", second), result("3", third)], 0),
    );
    assert.ok(sent[0]!.endsWith(SUPERSEDED));
    assert.equal(sent[1], second);
    assert.equal(sent[2], third);
  }
});

test("unchanged actions preserve other parts; changed and navigated actions replace them", () => {
  for (const effect of Object.values(EFFECT_LINES)) {
    const first = observed(0, "https://example.test", 0);
    const second = observed(0, "https://example.test", 1);
    const third = observed(0, "https://example.test", 2, effect);
    const sent = texts(
      requestHistory([result("1", first), result("2", second), result("3", third)], 0),
    );
    if (effect === EFFECT_LINES.unchanged) assert.deepEqual(sent, [first, second, third]);
    else assert.ok(sent.slice(0, 2).every((text) => text.endsWith(SUPERSEDED)));
  }
});

test("large finds survive reads, finds, unchanged actions and other tabs until their page changes", () => {
  const url = "https://example.test";
  const big = "- paragraph [ref=k1:e2]: Found text\n".repeat(400);
  const history = [
    result("1", observed(0, url)),
    find("2", big),
    { ...result("3", big, "page_run"), details: { observation: "find" } } as AgentMessage,
    result("4", observed(0, url, 1)),
    result("5", observed(0, url, 2, EFFECT_LINES.unchanged)),
    result("6", observed(1, "https://other.test", 0, EFFECT_LINES.navigated)),
  ];
  const sent = texts(requestHistory(history, 0));
  assert.equal(sent[1], big);
  assert.equal(sent[2], big);
  for (const changed of [
    observed(0, "https://new.test"),
    observed(0, url, 0, EFFECT_LINES.changed),
    observed(0, url, 0, EFFECT_LINES.navigated),
  ]) {
    const updated = texts(requestHistory([...history, result("7", changed)], 0));
    assert.match(updated[1]!, /Older page_find result removed.*evidenceRefs/u);
    assert.match(updated[2]!, /Older page_find result removed.*evidenceRefs/u);
  }
  assert.equal(texts(history)[1], big);
});

test("superseded snapshots stay until they pass the budget together, then all go at once", () => {
  const size = STALE_SNAPSHOTS / 3;
  const history: AgentMessage[] = [task("Task")];
  const requests: AgentMessage[][] = [];
  for (const name of ["A", "B", "C", "D", "E", "F"]) {
    history.push(result(name, page(name, size)));
    requests.push(requestHistory(history));
  }
  const cutIn = (request: AgentMessage[]) =>
    texts(request).flatMap((text, at) => (text.endsWith(SUPERSEDED) ? [at] : []));
  // A, B and C wait; D supersedes C and puts the three past the budget, so all three go.
  assert.deepEqual(requests.map(cutIn), [[], [], [], [1, 2, 3], [1, 2, 3], [1, 2, 3]]);
  // Between cuts, each request is the one before with the newest result added, which the
  // provider's cache serves whole.
  for (const at of [1, 2, 4, 5])
    assert.deepEqual(requests[at]!.slice(0, -1), requests[at - 1], `request ${at}`);
});

test("a removed snapshot's list of changes keeps its start and says the rest went with it", () => {
  const changed = Array.from(
    { length: 80 },
    (_, line) => `  - button "Day ${line}" [ref=e${line}]`,
  );
  const head = [
    "Done.",
    EFFECT_LINES.changed,
    ...changed,
    "[12 more changed lines are in the snapshot below.]",
    "Gone from the page:",
    '  - button "Search"',
    "Page: Flights <https://example.test>",
  ].join("\n");
  const first = `${head}${SNAPSHOT_MARKER}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
  const [, sent] = texts(
    requestHistory([task("Task"), result("1", first), result("2", page("N", 10))], 0),
  );
  const kept = sent!.split("\n").filter((line) => line.startsWith('  - button "Day'));
  assert.ok(kept.length > 0 && kept.join("\n").length <= KEPT_CHANGES);
  assert.deepEqual(kept, changed.slice(0, kept.length));
  assert.ok(!sent!.includes("are in the snapshot below"));
  assert.match(
    sent!,
    /More changes were listed with the snapshot that was removed\.\]\nGone from the page:\n  - button "Search"\nPage: Flights/u,
  );
  assert.ok(sent!.endsWith(SUPERSEDED));
});
