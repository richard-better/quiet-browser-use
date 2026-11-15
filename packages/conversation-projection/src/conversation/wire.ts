import { z } from "zod";
import type {
  DurableEntry,
  DurableConversationSnapshot,
  DurableTaskGraph,
} from "@quietlabs/durable-conversation/contracts";
import { routeConversationId, type ConversationFrame, type HistoryPage } from "./frame";
type ConversationRecord = DurableConversationSnapshot["conversation"];
type TaskGraphNode = DurableTaskGraph["tasks"][string];

const id = z.number().int().positive().safe();
const durableTaskId = id.transform((value) => {
  // SAFETY: positive safe integers are the SDK's task identity representation.
  return value as TaskGraphNode["id"];
});
const jsonObject = z.record(z.string(), z.json());
export const wireIdentitySchema = z.object({
  ownerId: z.string().min(1),
  datasetId: z.string().min(1),
  conversationKey: z.string().min(1),
  conversationId: id.transform(routeConversationId),
});
const text = z
  .object({ type: z.literal("text"), text: z.string(), textSignature: z.string().optional() })
  .passthrough();
const image = z
  .object({ type: z.literal("image"), data: z.string(), mimeType: z.string() })
  .passthrough();
const thinking = z
  .object({
    type: z.literal("thinking"),
    thinking: z.string(),
    thinkingSignature: z.string().optional(),
    redacted: z.boolean().optional(),
  })
  .passthrough();
const call = z
  .object({ type: z.literal("toolCall"), id: z.string(), name: z.string(), arguments: jsonObject })
  .passthrough();
const usage = z
  .object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    totalTokens: z.number(),
    cost: z
      .object({
        input: z.number(),
        output: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
        total: z.number(),
      })
      .passthrough(),
  })
  .passthrough();
const message = z.discriminatedUnion("role", [
  z
    .object({
      role: z.literal("system"),
      content: z.union([z.string(), z.array(text)]),
      timestamp: z.number(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("user"),
      content: z.union([z.string(), z.array(z.union([text, image]))]),
      timestamp: z.number(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("assistant"),
      content: z.array(z.union([text, thinking, call])),
      api: z.string(),
      provider: z.string(),
      model: z.string(),
      usage,
      stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]),
      timestamp: z.number(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("toolResult"),
      toolCallId: z.string(),
      toolName: z.string(),
      content: z.array(z.union([text, image])),
      isError: z.boolean(),
      timestamp: z.number(),
      details: z.json().optional(),
      usage: usage.optional(),
    })
    .passthrough(),
]);
const entry = z
  .object({
    id,
    conversationId: id,
    kind: z.string(),
    model: z.array(message).optional(),
    data: z.json().optional(),
    head: id.optional(),
    byTaskId: id.optional(),
    edits: z
      .array(
        z.discriminatedUnion("action", [
          z.object({ target: id, action: z.literal("omit") }),
          z.object({ target: id, action: z.literal("replace"), messages: z.array(message) }),
        ]),
      )
      .optional(),
  })
  .passthrough()
  .transform((value) => {
    // SAFETY: every durable entry field and model-message discriminator is validated above; numeric durable IDs receive SDK brands here.
    return value as DurableEntry;
  });
const conversation = z
  .object({
    id,
    parent: z.object({ conversationId: id, at: id }).optional(),
    owner: z.object({ conversationId: id, taskId: id }).optional(),
  })
  .passthrough()
  .transform((value) => {
    // SAFETY: conversation and parent/owner references are validated durable positive IDs; this assigns SDK identity brands.
    return value as ConversationRecord;
  });
const taskState = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["pending", "running"]), phase: z.string() }).passthrough(),
  z
    .object({
      status: z.literal("waiting"),
      phase: z.string(),
      on: z.array(durableTaskId),
      policy: z.enum(["failFast", "allSettled"]),
    })
    .passthrough(),
  z.object({ status: z.literal("sleeping"), phase: z.string(), until: z.number() }).passthrough(),
  z
    .object({
      status: z.literal("completing"),
      outcome: z.enum(["completed", "failed", "aborted"]),
    })
    .passthrough(),
]);
const task = z
  .object({
    id: durableTaskId,
    kind: z.string(),
    conversationId: id.transform(routeConversationId),
    owner: durableTaskId.optional(),
    background: z.boolean(),
    abortRequested: z.boolean(),
    state: taskState,
    conversations: z.array(id.transform(routeConversationId)),
  })
  .passthrough()
  .transform((value) => {
    return value;
  });
const attachment = z
  .object({
    attachmentId: z.string(),
    name: z.string(),
    mediaType: z.string(),
    byteLength: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .passthrough();
const attachments = z.record(z.string(), z.array(attachment));
export const wireFrameSchema = z
  .object({
    identity: wireIdentitySchema,
    subscriptionId: z.string().min(1),
    sequence: z.number().int().nonnegative().safe(),
    view: z
      .object({ conversation, entries: z.array(entry), docs: z.record(z.string(), jsonObject) })
      .passthrough(),
    tasks: z.object({ tasks: z.record(z.string(), task) }).passthrough(),
    documents: z.record(z.string(), jsonObject.nullable()),
    attachments: attachments.optional(),
  })
  .passthrough()
  .transform((value) => {
    // SAFETY: the durable view, messages, documents, attachments and task states are validated; only SDK numeric identity brands differ.
    return value as ConversationFrame;
  });
export const wireHistorySchema = z
  .object({
    items: z.array(entry),
    next: jsonObject.optional(),
    attachments: attachments.optional(),
  })
  .passthrough()
  .transform((value) => {
    // SAFETY: durable entries and opaque JSON cursor match the SDK history-page contract validated above.
    return value as HistoryPage;
  });
