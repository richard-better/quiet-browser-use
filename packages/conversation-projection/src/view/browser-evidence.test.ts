/* eslint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- Test entries are hand-built Pi Durable records. */
import { expect, test } from "bun:test";
import type {
  DurableConversationSummary,
  DurableEntry,
} from "@quietlabs/durable-conversation/contracts";
import { browserDetailsOf } from "@quietlabs/browser-contract";
import type { JsonValue } from "../messages/messages";
import { projectTurns } from "./test-fixtures/project-turns";

const summary: DurableConversationSummary = {
  ownerId: "owner",
  datasetId: "dataset",
  conversationKey: "chat",
  conversationId: 0 as DurableConversationSummary["conversationId"],
  metadata: { title: "Flights", archived: false },
  message_count: 0,
};

const MILESTONE = {
  artifactId: "5d3c9f7e-8a51-4c2b-9f0e-2b7c1a4d6e80",
  tab: "t1",
  title: "Budapest to Tokyo",
  url: "https://www.google.com/travel/flights",
  capturedAt: 1_000,
};

/** The files a browser result saved, as the browser returns them; evidence is tagged by kind. */
const RECORDING_FILE = {
  id: "9a1e0c3b-7f2d-4e8a-8b6c-1d2e3f4a5b6c",
  name: "browser-recording-t1-1.mp4",
  size: 2048,
  mediaType: "video/mp4" as const,
  evidence: "recording" as const,
};
const WEBM_RECORDING_FILE = {
  id: "3c4d5e6f-1a2b-4c3d-9e8f-7a6b5c4d3e2f",
  name: "browser-recording-t1-2.webm",
  size: 4096,
  mediaType: "video/webm" as const,
  evidence: "recording" as const,
};
const NETWORK_FILE = {
  id: "0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f",
  name: "browser-network-t1-1.har",
  size: 512,
  mediaType: "application/json" as const,
  evidence: "network-log" as const,
};
/** An ordinary download of the same type as a recording; it carries no evidence tag. */
const DOWNLOAD_FILE = {
  id: "7e6d5c4b-3a29-4180-8f7e-6d5c4b3a2918",
  name: "clip.mp4",
  size: 8192,
  mediaType: "video/mp4",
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
/** The details Runtime stores for a browser result: its envelope, as the durable record keeps it. */
function browserDetails(result: Parameters<typeof browserDetailsOf>[0]): JsonValue {
  return JSON.parse(JSON.stringify({ browser: browserDetailsOf(result) ?? {} }));
}
/** A tool result as Runtime persists it: the text the model reads, and the envelope in details. */
function result(
  id: number,
  callId: string,
  name: string,
  text: string,
  details?: JsonValue,
  isError = false,
): DurableEntry {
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
        ...(details === undefined ? undefined : { details }),
        isError,
        timestamp: (clock += 1_000),
      },
    ],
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

/** The steps of the last work line the entries make up, as the served work log shows them. */
function stepsOf(entries: DurableEntry[], of: DurableConversationSummary = summary) {
  const view = projectTurns({ summary: of, history: { items: entries, attachments: {} } });
  const work = view.items.findLast((item) => item.kind === "work");
  if (!work) throw new Error("Expected a work line.");
  return view.worklog(work.key)?.steps ?? [];
}

/** A file as a step serves it: its artifact, name, type and size. */
function served<Media extends string>(file: {
  id: string;
  name: string;
  size: number;
  mediaType: Media;
}) {
  return { artifactId: file.id, name: file.name, size: file.size, mediaType: file.mediaType };
}

test("a browser step's saved screenshot reaches its work step from the tool's details", () => {
  const steps = stepsOf([
    user(1, "Find flights"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(
      3,
      "c1",
      "browser_act",
      '{"status":"succeeded"}',
      browserDetails({ milestone: MILESTONE }),
    ),
    reply(4, "Found them."),
  ]);
  expect(steps[0]?.screenshot).toEqual({
    artifactId: MILESTONE.artifactId,
    title: MILESTONE.title,
    url: MILESTONE.url,
  });
});

test("a failed browser step keeps its recording and network log", () => {
  const steps = stepsOf([
    user(1, "Find flights"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(
      3,
      "c1",
      "browser_act",
      '{"status":"failed","message":"The button was not usable"}',
      browserDetails({ artifacts: [RECORDING_FILE, NETWORK_FILE] }),
      true,
    ),
    reply(4, "It failed."),
  ]);
  expect(steps[0]).toMatchObject({
    recording: served(RECORDING_FILE),
    networkLog: served(NETWORK_FILE),
  });
});

test("an uncertain browser step keeps its recording and network log", () => {
  const steps = stepsOf([
    user(1, "Send the form"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(
      3,
      "c1",
      "browser_act",
      '{"status":"uncertain","message":"The form may have been sent"}',
      browserDetails({ artifacts: [WEBM_RECORDING_FILE, NETWORK_FILE] }),
    ),
    reply(4, "I cannot tell whether it went through."),
  ]);
  expect(steps[0]).toMatchObject({
    recording: served(WEBM_RECORDING_FILE),
    networkLog: served(NETWORK_FILE),
  });
});

test("a network log without a recording shows alone", () => {
  const steps = stepsOf([
    user(1, "Read the page"),
    call(2, "c1", "browser_observe", {}),
    result(
      3,
      "c1",
      "browser_observe",
      '{"status":"succeeded"}',
      browserDetails({ artifacts: [NETWORK_FILE] }),
    ),
    reply(4, "Read."),
  ]);
  expect(steps[0]?.networkLog).toEqual(served(NETWORK_FILE));
  expect(steps[0]?.recording).toBeUndefined();
});

test("a batch and a browser run keep their evidence and their screenshot", () => {
  const steps = stepsOf([
    user(1, "Check two pages"),
    call(2, "c1", "browser_batch", { actions: [] }),
    result(
      3,
      "c1",
      "browser_batch",
      '{"status":"failed"}',
      browserDetails({ artifacts: [RECORDING_FILE] }),
      true,
    ),
    call(4, "c2", "browser_run", { code: "await browser.observe()" }),
    result(
      5,
      "c2",
      "browser_run",
      '{"status":"succeeded"}',
      browserDetails({ milestone: MILESTONE, artifacts: [NETWORK_FILE] }),
    ),
    reply(6, "Checked."),
  ]);
  expect(steps.find((step) => step.recording)?.recording).toEqual(served(RECORDING_FILE));
  expect(steps.find((step) => step.networkLog)?.networkLog).toEqual(served(NETWORK_FILE));
  expect(steps.find((step) => step.screenshot)?.screenshot?.artifactId).toBe(MILESTONE.artifactId);
});

test("a handoff keeps the recording of the browser step that handed the tab over", () => {
  const steps = stepsOf([
    user(1, "Sign in to the bank"),
    call(2, "c1", "browser_manage", { action: "handoff", tab: "t1" }),
    result(
      3,
      "c1",
      "browser_manage",
      '{"status":"needs_owner","handoff":{"reason":"Sign in"}}',
      browserDetails({ artifacts: [RECORDING_FILE] }),
    ),
    reply(4, "Over to you."),
  ]);
  expect(steps.find((step) => step.recording)?.recording).toEqual(served(RECORDING_FILE));
});

test("an ordinary download next to a recording leaves the download out", () => {
  const steps = stepsOf([
    user(1, "Get the clip"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(
      3,
      "c1",
      "browser_act",
      '{"status":"failed"}',
      browserDetails({ artifacts: [DOWNLOAD_FILE, RECORDING_FILE] }),
      true,
    ),
    reply(4, "It failed."),
  ]);
  expect(steps[0]?.recording).toEqual(served(RECORDING_FILE));
  expect(JSON.stringify(steps)).not.toContain(DOWNLOAD_FILE.id);
});

test("a recording a turn already showed is not shown again", () => {
  const steps = stepsOf([
    user(1, "Try twice"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(
      3,
      "c1",
      "browser_act",
      '{"status":"failed"}',
      browserDetails({ artifacts: [RECORDING_FILE] }),
      true,
    ),
    call(4, "c2", "browser_act", { type: "click", target: "e1" }),
    result(
      5,
      "c2",
      "browser_act",
      '{"status":"failed"}',
      browserDetails({ artifacts: [RECORDING_FILE] }),
      true,
    ),
    reply(6, "Both failed."),
  ]);
  expect(steps.map((step) => step.recording?.artifactId)).toEqual([RECORDING_FILE.id, undefined]);
});

test("a malformed envelope is ignored, not read as evidence", () => {
  const steps = stepsOf([
    user(1, "Find flights"),
    call(2, "c1", "browser_act", { type: "click", target: "e1" }),
    result(3, "c1", "browser_act", '{"status":"failed"}', {
      browser: {
        recording: { artifactId: "../secret", name: "x", size: 1, mediaType: "video/mp4" },
      },
    }),
    reply(4, "It failed."),
  ]);
  expect(steps[0]?.recording).toBeUndefined();
});

test("a helper's page step keeps its evidence on the helper's own steps, not its parent's", () => {
  const helper: DurableConversationSummary = { ...summary, conversationKey: "helper" };
  const helperSteps = stepsOf(
    [
      user(1, "Click through the form"),
      call(2, "c1", "page_click", { ref: "e1" }),
      result(
        3,
        "c1",
        "page_click",
        '{"ok":false}',
        browserDetails({ milestone: MILESTONE, artifacts: [RECORDING_FILE] }),
        true,
      ),
      reply(4, "The click failed."),
    ],
    helper,
  );
  expect(helperSteps[0]).toMatchObject({
    screenshot: { artifactId: MILESTONE.artifactId },
    recording: served(RECORDING_FILE),
  });
  const parentSteps = stepsOf([
    user(1, "Find flights"),
    call(2, "c1", "thread_start", { title: "Forms", task: "Click through the form" }),
    result(3, "c1", "thread_start", JSON.stringify({ thread: "helper-1" })),
    reply(4, "A helper is clicking."),
  ]);
  expect(JSON.stringify(parentSteps)).not.toContain(RECORDING_FILE.id);
  expect(JSON.stringify(parentSteps)).not.toContain(MILESTONE.artifactId);
});
