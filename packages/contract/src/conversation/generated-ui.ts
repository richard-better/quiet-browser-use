import { z } from "zod";

/**
 * The interface a reply carries: OpenUI programs the runtime validated from the model's fenced
 * blocks, the owner's saved state for them, and the receipts of the mutations they made. A block
 * id is `<entryId>:<fenceOrdinal>`, so it names the journal entry and the fence it came from.
 * Clients render a block from `source` and `state`; if they cannot, they show `fallback`.
 */

export const GENERATED_UI_SOURCE_MAX_BYTES = 64 * 1024;
export const GENERATED_UI_STATE_MAX_BYTES = 64 * 1024;
export const GENERATED_UI_SNAPSHOT_MAX_BYTES = 64 * 1024;
export const GENERATED_UI_BATCH_MAX_ITEMS = 100;
export const GENERATED_UI_BATCH_MAX_BYTES = 256 * 1024;

const id = z.string().min(1).max(128);
const timestamp = z.number().int().nonnegative();
const encoder = new TextEncoder();

type Json = z.infer<ReturnType<typeof z.json>>;

function withinBytes(value: Json, limit: number): boolean {
  const json = JSON.stringify(value);
  return json !== undefined && encoder.encode(json).length <= limit;
}

/** A UI variable name, including its `$`. */
export const generatedUiVariableNameSchema = z.string().regex(/^\$[A-Za-z_][A-Za-z0-9_]{0,63}$/);

/** The values of a block's variables by name, bounded so one block cannot bloat the journal. */
export const generatedUiStateSchema = z
  .record(generatedUiVariableNameSchema, z.json())
  .refine((state) => withinBytes(state, GENERATED_UI_STATE_MAX_BYTES), {
    message: "UI state is too large.",
  });
export type GeneratedUiState = z.infer<typeof generatedUiStateSchema>;

export const generatedUiBlockStatusSchema = z.enum(["ready", "invalid"]);

export const generatedUiDiagnosticSchema = z.object({
  statementId: id.optional(),
  message: z.string().max(500),
});

export const generatedUiMutationStatusSchema = z.enum([
  "pending",
  "waiting-approval",
  "succeeded",
  "failed",
  "denied",
  "expired",
  "cancelled",
]);
export type GeneratedUiMutationStatus = z.infer<typeof generatedUiMutationStatusSchema>;

/**
 * What became of one mutation a block made. Never carries the call's data or provenance. A receipt
 * of a batch write names its batch and item, so a table can show each row's outcome.
 */
export const generatedUiMutationReceiptSchema = z.object({
  requestId: id,
  toolName: id,
  status: generatedUiMutationStatusSchema,
  taskId: z.number().int().positive().optional(),
  error: z.string().max(500).optional(),
  updatedAt: timestamp,
  batchId: id.optional(),
  /** The `itemKey` of the batch item, which is the row key when the item belongs to a table row. */
  itemKey: id.optional(),
  /** 1 for the first try of an item, one more for each retry. */
  attempt: z.number().int().positive().optional(),
  /** Digest of the frozen arguments the attempt ran with. */
  argumentsDigest: z.string().min(1).max(128).optional(),
  /** Why the item was not applied, in plain words. */
  reason: z.string().max(500).optional(),
  /** True when the owner can try the item again with a fresh approval. */
  retryable: z.boolean().optional(),
});
export type GeneratedUiMutationReceipt = z.infer<typeof generatedUiMutationReceiptSchema>;

/**
 * Where a block is in its life, derived on the server. `live` takes input. `applied` is done: the
 * button that completes the block ran and every write it froze succeeded. `superseded` has been
 * replaced by a block that extends it. Superseded wins over applied.
 */
export const generatedUiLifecycleSchema = z.enum(["live", "applied", "superseded"]);
export type GeneratedUiLifecycle = z.infer<typeof generatedUiLifecycleSchema>;

export const generatedUiBlockSchema = z.object({
  /** `<entryId>:<fenceOrdinal>`. */
  id,
  fenceOrdinal: z.number().int().nonnegative(),
  /** The block this one edits. The parent is read-only once a block extends it. */
  extends: id.optional(),
  /** The program, after the runtime validated it. */
  source: z.string().max(GENERATED_UI_SOURCE_MAX_BYTES),
  state: generatedUiStateSchema,
  /** The block as plain text, for clients and surfaces that cannot render it. */
  fallback: z.string().max(GENERATED_UI_SOURCE_MAX_BYTES),
  status: generatedUiBlockStatusSchema,
  /** True when the block is applied or superseded: clients show it but take no input. */
  readOnly: z.boolean(),
  lifecycle: generatedUiLifecycleSchema.optional(),
  /**
   * What the block showed when it was applied or superseded (data, inputs, sources), so it still
   * reads the same after its Queries would answer differently.
   */
  snapshot: z
    .json()
    .refine((snapshot) => withinBytes(snapshot, GENERATED_UI_SNAPSHOT_MAX_BYTES), {
      message: "UI snapshot is too large.",
    })
    .optional(),
  diagnostics: z.array(generatedUiDiagnosticSchema).max(20).optional(),
  mutations: z.array(generatedUiMutationReceiptSchema).max(100),
});
export type GeneratedUiBlock = z.infer<typeof generatedUiBlockSchema>;

/** The `waitId` of the durable `response` command that carries a UI interaction. */
export const GENERATED_UI_WAIT_ID = "ui";

const toolName = z.string().min(1).max(128);
const toolArguments = z
  .record(z.string().max(128), z.json())
  .refine((args) => withinBytes(args, GENERATED_UI_STATE_MAX_BYTES), {
    message: "Call arguments are too large.",
  });

/** The owner changed variables in a block. Last writer wins. */
export const uiStateResponseSchema = z.strictObject({
  kind: z.literal("ui-state"),
  blockId: id,
  changes: generatedUiStateSchema,
});
export type UiStateResponse = z.infer<typeof uiStateResponseSchema>;

/** A block runs one of its Queries: a plain read, answered at once. */
export const uiQueryResponseSchema = z.strictObject({
  kind: z.literal("ui-query"),
  blockId: id,
  toolName,
  arguments: toolArguments,
});
export type UiQueryResponse = z.infer<typeof uiQueryResponseSchema>;

/** One write of a batch. `itemKey` is unique in its batch and is the table row key for row writes. */
export const uiBatchItemSchema = z.strictObject({
  itemKey: id,
  toolName,
  arguments: toolArguments,
});
export type UiBatchItem = z.infer<typeof uiBatchItemSchema>;

/**
 * A block runs its `quiet_ui_apply` Mutation: up to 100 writes, each approved on its own. The
 * runtime freezes the items on admission, so later edits to the block change nothing.
 */
export const uiBatchResponseSchema = z.strictObject({
  kind: z.literal("ui-batch"),
  blockId: id,
  items: z
    .array(uiBatchItemSchema)
    .min(1)
    .max(GENERATED_UI_BATCH_MAX_ITEMS)
    .refine((items) => withinBytes(items, GENERATED_UI_BATCH_MAX_BYTES), {
      message: "The batch is too large.",
    })
    .refine((items) => new Set(items.map((item) => item.itemKey)).size === items.length, {
      message: "Item keys must be unique in a batch.",
    }),
  /** The label of the button that triggered the batch. */
  label: z.string().max(200),
  /** The button completes the block once every item of this batch has succeeded. */
  completesBlock: z.boolean(),
});

/** The owner retries one item of a batch. It gets a new attempt and a fresh approval. */
export const uiRetryResponseSchema = z.strictObject({
  kind: z.literal("ui-retry"),
  blockId: id,
  batchId: id,
  itemKey: id,
});

/** A button with `@ToAssistant` sends its literal text to the assistant. */
export const uiAssistantResponseSchema = z.strictObject({
  kind: z.literal("ui-assistant"),
  blockId: id,
  text: z.string().min(1).max(2000),
});

export const generatedUiResponseSchema = z.discriminatedUnion("kind", [
  uiStateResponseSchema,
  uiQueryResponseSchema,
  uiBatchResponseSchema,
  uiRetryResponseSchema,
  uiAssistantResponseSchema,
]);
export type GeneratedUiResponse = z.infer<typeof generatedUiResponseSchema>;

/** The state was saved; `seq` orders it among the saves of the conversation. */
export const uiStateResultSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
});
export type UiStateResult = z.infer<typeof uiStateResultSchema>;

export const GENERATED_UI_QUERY_RESULT_MAX_BYTES = 256 * 1024;

/** Where Query data came from and when. The server writes it; it never sits inside `data`. */
export const uiQueryMetadataSchema = z.strictObject({
  fetchedAt: timestamp,
  /** When the source last said this was true, if it says. */
  observedAt: timestamp.optional(),
  sources: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(200),
        reference: z.string().min(1).max(500).optional(),
        url: z.url().max(2000).optional(),
      }),
    )
    .max(20),
  /** `unverified` when the server has no evidence for the data. */
  verification: z.enum(["verified", "unverified"]),
});
export type UiQueryMetadata = z.infer<typeof uiQueryMetadataSchema>;

/** The data a Query read, as JSON and bounded, with where it came from. */
export const uiQueryResultSchema = z.strictObject({
  data: z.json().refine((data) => withinBytes(data, GENERATED_UI_QUERY_RESULT_MAX_BYTES), {
    message: "Query data is too large.",
  }),
  metadata: uiQueryMetadataSchema.optional(),
});
export type UiQueryResult = z.infer<typeof uiQueryResultSchema>;

/** The batch was admitted; the block follows the receipts of its items from here. */
export const uiBatchResultSchema = z.strictObject({
  batchId: id,
  status: generatedUiMutationStatusSchema,
});
export type UiBatchResult = z.infer<typeof uiBatchResultSchema>;

/** The retry was admitted as a new attempt. */
export const uiRetryResultSchema = z.strictObject({
  status: generatedUiMutationStatusSchema,
});
export type UiRetryResult = z.infer<typeof uiRetryResultSchema>;
