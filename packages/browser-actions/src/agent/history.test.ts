import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelMessage } from "ai";
import { EFFECT_LINES, SNAPSHOT_MARKER, SUPERSEDED } from "../page";
import { KEPT_SNAPSHOT, requestHistory } from "./history";

const result = (id: string, value: string): ModelMessage => ({
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: id, toolName: "page_read", output: { type: "text", value } },
  ],
});
const page = (name: string, size: number) =>
  `Done.\nPage: ${name}${SNAPSHOT_MARKER}${name.repeat(Math.ceil(size / name.length)).slice(0, size)}`;
const texts = (messages: ModelMessage[]) =>
  messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" && part.output.type === "text" ? [part.output.value] : [],
        )
      : message.role === "user" && typeof message.content === "string"
        ? [message.content]
        : [],
  );

test("a large snapshot leaves the request once a later one supersedes it; a small one stays", () => {
  const big = page("A", KEPT_SNAPSHOT + 100);
  const small = page("B", 100);
  const latest = page("C", KEPT_SNAPSHOT + 100);
  const history: ModelMessage[] = [
    { role: "user", content: "Task" },
    result("1", big),
    result("2", "Search found: one line"),
    result("3", small),
    result("4", latest),
  ];
  const sent = texts(requestHistory(history));
  assert.equal(sent[1], `Done.\nPage: A${SNAPSHOT_MARKER}${SUPERSEDED}`);
  assert.equal(sent[2], "Search found: one line");
  assert.equal(sent[3], small);
  assert.equal(sent[4], latest);
  // The stored history keeps every snapshot, and the same history gives the same request.
  assert.equal(texts(history)[1], big);
  assert.deepEqual(requestHistory(history), requestHistory(history));
});

test("another part of the same page stays; the same part again, or another page, supersedes it", () => {
  const part = (url: string, number: number) =>
    `Done.\nPage: Standings <${url}>${SNAPSHOT_MARKER}${number ? `[Part ${number} of the page]\n` : ""}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
  const standings = "https://example.test/standings";
  const reading = texts(
    requestHistory([
      { role: "user", content: "Task" },
      result("1", part(standings, 0)),
      result("2", part(standings, 1)),
    ]),
  );
  // Both halves of the page the agent is reading stay.
  assert.equal(reading[1], part(standings, 0));
  assert.equal(reading[2], part(standings, 1));
  const reread = texts(
    requestHistory([
      { role: "user", content: "Task" },
      result("1", part(standings, 0)),
      result("2", part(standings, 1)),
      result("3", part(standings, 0)),
      result("4", part("https://example.test/other", 0)),
    ]),
  );
  assert.ok(reread.slice(1, 4).every((text) => text.endsWith(SUPERSEDED)));
  assert.equal(reread[4], part("https://example.test/other", 0));
});

test("an action's result on the page supersedes every earlier part of it", () => {
  const standings = "https://example.test/standings";
  const part = (number: number, head = "Done.") =>
    `${head}\nPage: Standings <${standings}>${SNAPSHOT_MARKER}${number ? `[Part ${number} of the page]\n` : ""}${"row ".repeat(KEPT_SNAPSHOT / 2)}`;
  const sent = texts(
    requestHistory([
      { role: "user", content: "Task" },
      result("1", part(0)),
      result("2", part(1)),
      result("3", part(2, `Done.\n${EFFECT_LINES.changed}\n- button "Sort Most helpful"`)),
    ]),
  );
  assert.ok(sent[1]!.endsWith(SUPERSEDED));
  assert.ok(sent[2]!.endsWith(SUPERSEDED));
  assert.ok(sent[3]!.includes("Sort Most helpful"));
});

test("the start page in the first message is superseded like any other snapshot", () => {
  const opening = `Task\n\nThe browser is open:\n${page("S", KEPT_SNAPSHOT + 10)}`;
  const sent = texts(
    requestHistory([{ role: "user", content: opening }, result("1", page("N", 10))]),
  );
  assert.match(sent[0]!, /^Task\n\nThe browser is open:\nDone\.\nPage: S/u);
  assert.ok(sent[0]!.endsWith(SUPERSEDED));
});

test("only the newest two screenshots stay as images", () => {
  const shot = (id: string): ModelMessage => ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        toolName: "page_screenshot",
        output: {
          type: "content",
          value: [
            { type: "text", text: `Screenshot ${id}` },
            { type: "file", mediaType: "image/jpeg", data: { type: "data", data: id } },
          ],
        },
      },
    ],
  });
  const sent = JSON.stringify(requestHistory([shot("one"), shot("two"), shot("three")]));
  assert.ok(!sent.includes('"data":"one"'));
  assert.ok(sent.includes('"data":"two"') && sent.includes('"data":"three"'));
  assert.match(sent, /Screenshot left out to keep the request small/u);
});

test("older large find results collapse while evidence refs and the newest find stay available", () => {
  const find = (id: string, text: string): ModelMessage => ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolName: "page_find",
        toolCallId: id,
        output: { type: "text", value: text },
      },
    ],
  });
  const big = "- paragraph [ref=k1:e2]: Found text\n".repeat(400);
  const history = [result("1", page("A", KEPT_SNAPSHOT + 100)), find("2", big), find("3", big)];
  const sent = texts(requestHistory(history));
  assert.match(sent[1]!, /Older page_find result removed.*evidenceRefs/u);
  assert.equal(sent[2], big);
  assert.equal(sent[0], texts(history)[0]);
  assert.equal(texts(history)[1], big);
  assert.match(
    texts(requestHistory([...history, result("4", page("B", 100))]))[2]!,
    /Older page_find/u,
  );
});
