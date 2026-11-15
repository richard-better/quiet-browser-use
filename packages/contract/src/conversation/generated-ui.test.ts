import { expect, test } from "bun:test";
import {
  generatedUiBlockSchema,
  generatedUiResponseSchema,
  uiAssistantResponseSchema,
  uiBatchResponseSchema,
  uiBatchResultSchema,
  uiQueryResponseSchema,
  uiQueryResultSchema,
  uiRetryResponseSchema,
  uiRetryResultSchema,
  uiStateResponseSchema,
  uiStateResultSchema,
} from "./generated-ui";
import { chatReplyItemSchema } from "./conversation-view";

const block = {
  id: "entry-123:0",
  fenceOrdinal: 0,
  extends: "entry-100:1",
  source: 'root = Text("hi")',
  state: { $search: "" },
  fallback: "hi",
  status: "ready",
  readOnly: false,
  mutations: [
    {
      requestId: "r1",
      toolName: "user_email_archive",
      status: "succeeded",
      taskId: 4,
      updatedAt: 10,
    },
  ],
};

test("a reply without ui still parses, and one with ui keeps its blocks", () => {
  const reply = { kind: "reply", key: "k", text: "hello" };
  expect(chatReplyItemSchema.parse(reply).ui).toBeUndefined();
  expect(chatReplyItemSchema.parse({ ...reply, ui: [block] }).ui).toEqual([block]);
});

test("a block roundtrips through its schema and extends is optional", () => {
  expect(generatedUiBlockSchema.parse(JSON.parse(JSON.stringify(block)))).toEqual(block);
  const { extends: _extends, ...root } = block;
  expect(generatedUiBlockSchema.parse(root)).toEqual(root);
});

test("a block rejects bad variable names, oversized state and removed statuses", () => {
  expect(generatedUiBlockSchema.safeParse({ ...block, state: { search: "" } }).success).toBe(false);
  expect(
    generatedUiBlockSchema.safeParse({ ...block, state: { $a: "x".repeat(70_000) } }).success,
  ).toBe(false);
  expect(generatedUiBlockSchema.safeParse({ ...block, status: "superseded" }).success).toBe(false);
  expect(generatedUiBlockSchema.safeParse({ ...block, readOnly: undefined }).success).toBe(false);
});

test("each response kind parses and bad ones fail", () => {
  const state = { kind: "ui-state", blockId: "entry-123:0", changes: { $search: "a" } };
  const query = {
    kind: "ui-query",
    blockId: "entry-123:0",
    toolName: "user_email_search",
    arguments: { query: "a" },
  };
  const retiredMutation = {
    kind: "ui-mutation",
    blockId: "entry-123:0",
    toolName: "user_email_archive",
    arguments: { id: "1" },
    label: "Archive",
  };
  const assistant = { kind: "ui-assistant", blockId: "entry-123:0", text: "Tell me more" };
  expect(uiStateResponseSchema.parse(state)).toEqual(state);
  expect(uiQueryResponseSchema.parse(query)).toEqual(query);
  expect(uiAssistantResponseSchema.parse(assistant)).toEqual(assistant);
  for (const response of [state, query, assistant]) {
    expect(generatedUiResponseSchema.parse(response).kind).toBe(response.kind);
  }
  expect(uiStateResponseSchema.safeParse({ ...state, changes: { bad: 1 } }).success).toBe(false);
  expect(uiStateResponseSchema.safeParse({ ...state, replyKey: "k" }).success).toBe(false);
  expect(uiQueryResponseSchema.safeParse({ ...query, toolName: "" }).success).toBe(false);
  expect(uiAssistantResponseSchema.safeParse({ ...assistant, text: "" }).success).toBe(false);
  expect(generatedUiResponseSchema.safeParse({ ...query, kind: "ui-call" }).success).toBe(false);
  expect(generatedUiResponseSchema.safeParse(retiredMutation).success).toBe(false);
});

test("the results carry only what the call needs", () => {
  expect(uiStateResultSchema.parse({ seq: 3 })).toEqual({ seq: 3 });
  expect(uiStateResultSchema.safeParse({ seq: 3, state: {} }).success).toBe(false);
  expect(uiQueryResultSchema.parse({ data: { rows: [1] } })).toEqual({ data: { rows: [1] } });
  expect(uiQueryResultSchema.safeParse({ data: "x".repeat(300_000) }).success).toBe(false);
});

test("a block carries an optional lifecycle and snapshot", () => {
  expect(generatedUiBlockSchema.parse(block).lifecycle).toBeUndefined();
  const applied = {
    ...block,
    readOnly: true,
    lifecycle: "applied",
    snapshot: { data: { rows: [1] }, inputs: { $picked: ["a"] }, sources: [] },
  };
  expect(generatedUiBlockSchema.parse(applied)).toEqual(applied);
  expect(generatedUiBlockSchema.safeParse({ ...block, lifecycle: "done" }).success).toBe(false);
  expect(
    generatedUiBlockSchema.safeParse({ ...block, snapshot: { x: "x".repeat(70_000) } }).success,
  ).toBe(false);
});

test("a batch receipt names its batch, item and attempt", () => {
  const receipt = {
    ...block.mutations[0],
    status: "denied",
    batchId: "b1",
    itemKey: "row-1",
    attempt: 2,
    argumentsDigest: "sha256:abc",
    reason: "The owner did not approve it.",
    retryable: true,
  };
  expect(generatedUiBlockSchema.parse({ ...block, mutations: [receipt] }).mutations).toEqual([
    receipt,
  ]);
  for (const bad of [{ attempt: 0 }, { reason: "x".repeat(501) }, { retryable: "yes" }]) {
    expect(
      generatedUiBlockSchema.safeParse({ ...block, mutations: [{ ...receipt, ...bad }] }).success,
    ).toBe(false);
  }
});

test("ui-batch and ui-retry parse, and a batch is bounded", () => {
  const item = (itemKey: string) => ({
    itemKey,
    toolName: "user_calendar_update_event",
    arguments: { eventId: itemKey },
  });
  const batch = {
    kind: "ui-batch",
    blockId: "entry-123:0",
    items: [item("a"), item("b")],
    label: "Apply 2 changes",
    completesBlock: true,
  };
  const retry = { kind: "ui-retry", blockId: "entry-123:0", batchId: "b1", itemKey: "a" };
  expect(uiBatchResponseSchema.parse(batch)).toEqual(batch);
  expect(uiRetryResponseSchema.parse(retry)).toEqual(retry);
  expect(generatedUiResponseSchema.parse(batch).kind).toBe("ui-batch");
  expect(generatedUiResponseSchema.parse(retry).kind).toBe("ui-retry");
  const many = Array.from({ length: 101 }, (_, index) => item(`k${index}`));
  expect(uiBatchResponseSchema.safeParse({ ...batch, items: many }).success).toBe(false);
  expect(uiBatchResponseSchema.safeParse({ ...batch, items: many.slice(0, 100) }).success).toBe(
    true,
  );
  expect(uiBatchResponseSchema.safeParse({ ...batch, items: [] }).success).toBe(false);
  expect(uiBatchResponseSchema.safeParse({ ...batch, items: [item("a"), item("a")] }).success).toBe(
    false,
  );
  expect(uiBatchResponseSchema.safeParse({ ...batch, completesBlock: undefined }).success).toBe(
    false,
  );
  expect(uiRetryResponseSchema.safeParse({ ...retry, itemKey: "" }).success).toBe(false);
  expect(uiBatchResultSchema.parse({ batchId: "b1", status: "pending" })).toEqual({
    batchId: "b1",
    status: "pending",
  });
  expect(uiRetryResultSchema.parse({ status: "waiting-approval" })).toEqual({
    status: "waiting-approval",
  });
});

test("a query result may carry metadata about its sources", () => {
  const metadata = {
    fetchedAt: 100,
    observedAt: 90,
    sources: [{ label: "Work calendar", reference: "calendar:work", url: "https://example.com/c" }],
    verification: "verified",
  };
  expect(uiQueryResultSchema.parse({ data: { rows: [] }, metadata }).metadata).toEqual(metadata);
  expect(
    uiQueryResultSchema.parse({
      data: 1,
      metadata: { fetchedAt: 1, sources: [], verification: "unverified" },
    }).metadata?.observedAt,
  ).toBeUndefined();
  expect(
    uiQueryResultSchema.safeParse({ data: 1, metadata: { ...metadata, verification: "maybe" } })
      .success,
  ).toBe(false);
  expect(
    uiQueryResultSchema.safeParse({ data: 1, metadata: { ...metadata, extra: true } }).success,
  ).toBe(false);
});
