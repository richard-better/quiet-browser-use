import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorConnectOffers } from "./connect-offer-anchors";
import { projectQuietTranscript } from "./transcript";
import { chatTimelineRows } from "./chat-timeline";
import type { ChatMessage } from "../messages/messages";

const messages: ChatMessage[] = [
  { role: "user", message_id: "ask-1", timestamp: 100, content: "Where are my sketches?" },
  {
    role: "assistant",
    message_id: "call-1",
    timestamp: 101,
    tool_calls: [{ id: "tc-1", name: "integration_connect", args: { integration: "miro" } }],
  },
  { role: "assistant", message_id: "reply-1", timestamp: 102, content: "Use the card above." },
  { role: "user", message_id: "ask-2", timestamp: 103, content: "And ClickUp too" },
  { role: "assistant", message_id: "reply-2", timestamp: 104, content: "Sure." },
];

test("anchors an offer to the last row of the turn that made it", () => {
  const entries = projectQuietTranscript(messages, {
    settled: true,
    groupActivities: false,
  }).entries;
  const rows = chatTimelineRows(entries, false);
  const anchored = anchorConnectOffers(rows, entries, [
    { offerId: "offer-miro", toolCallId: "tc-1" },
    { offerId: "offer-figma", toolCallId: "tc-missing" },
    { offerId: "offer-legacy" },
  ]);
  assert.deepEqual(
    [...anchored.entries()],
    [["reply-1", [{ offerId: "offer-miro", toolCallId: "tc-1" }]]],
  );
});

test("an unfinished turn anchors the offer after its last visible row", () => {
  const entries = projectQuietTranscript(messages.slice(0, 2), {
    settled: false,
    groupActivities: false,
  }).entries;
  const rows = chatTimelineRows(entries, true);
  const anchored = anchorConnectOffers(rows, entries, [
    { offerId: "offer-miro", toolCallId: "tc-1" },
  ]);
  assert.deepEqual([...anchored.keys()], [rows.at(-1)!.key]);
});
