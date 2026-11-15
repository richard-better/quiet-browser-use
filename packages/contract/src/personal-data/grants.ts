import { z } from "zod";
import {
  EGRESS_GRANT_MAX_MINUTES,
  egressGrantModeSchema,
  egressGrantScopeSchema,
  egressHostPatternSchema,
} from "./egress";

/*
 * One grant record for everything the owner allows beyond a single call: hosts the runtime may
 * reach (egress), recipients it may write to, and a task whose stated intent covers later calls.
 * The owner creates grants through the trusted service. The runtime may record an egress grant
 * only for an approval its policy answered without the owner (Yolo, or the Smart reviewer).
 */

const identifierSchema = z.string().min(1).max(512);
const timestampSchema = z.number().int().nonnegative();

export const GRANT_MAX_MINUTES = EGRESS_GRANT_MAX_MINUTES;
export const grantScopeSchema = egressGrantScopeSchema;

/** The effect classes a grant can cover; local reads and writes never need one. */
export const grantEffectSchema = z.enum(["communicate", "mutate-remote", "fetch", "execute"]);

/** An address or channel the owner lets the agent write to, compared case-insensitively. */
export const grantRecipientSchema = z.string().trim().toLowerCase().min(1).max(320);
/** A host an intent grant covers; exact, since it is copied from the approved action. */
export const grantHostSchema = z.string().trim().toLowerCase().min(1).max(253);

/** Where a grant came from: the thread, and the run and approval card when it was one. */
const grantOrigin = {
  threadId: identifierSchema,
  runId: identifierSchema.optional(),
  approvalId: identifierSchema.optional(),
};

/** Hosts the runtime may reach through the egress proxy. Proposed by the agent, confirmed by the owner. */
export const egressGrantRequestSchema = z
  .object({
    kind: z.literal("egress").default("egress"),
    hosts: z.array(egressHostPatternSchema).min(1).max(10),
    /** `fetch` allows GET and HEAD through an intercepted connection; `full` is a blind tunnel. */
    mode: egressGrantModeSchema,
    scope: grantScopeSchema,
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict();

/** Recipients the agent may message without a prompt for as long as the grant lasts. */
export const recipientGrantRequestSchema = z
  .object({
    kind: z.literal("recipient"),
    recipients: z.array(grantRecipientSchema).min(1).max(20),
    scope: grantScopeSchema,
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict();

/**
 * A task the owner approved by its stated intent. Later calls with one of these effects whose
 * recipients and hosts stay inside the approved sets run without a prompt in the same thread.
 */
export const intentGrantRequestSchema = z
  .object({
    kind: z.literal("intent"),
    intent: z.string().trim().min(1).max(500),
    effects: z.array(grantEffectSchema).min(1).max(4),
    recipients: z.array(grantRecipientSchema).max(20),
    hosts: z.array(grantHostSchema).max(20),
    scope: z.object({ kind: z.literal("thread") }).strict(),
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict();

/** What the owner's client sends when it approves; the origin ties the grant to the request. */
export const egressGrantInputSchema = egressGrantRequestSchema.extend(grantOrigin).strict();
export const recipientGrantInputSchema = recipientGrantRequestSchema.extend(grantOrigin).strict();
export const intentGrantInputSchema = intentGrantRequestSchema.extend(grantOrigin).strict();
/** An egress grant the runtime records for a network access approval it answered itself. */
export const runtimeEgressGrantInputSchema = egressGrantRequestSchema
  .extend({ threadId: identifierSchema, runId: identifierSchema, approvalId: identifierSchema })
  .strict();
export const grantInputSchema = z.union([
  egressGrantInputSchema,
  recipientGrantInputSchema,
  intentGrantInputSchema,
]);

const grantRecordSchema = z.object({
  id: identifierSchema,
  reason: z.string().max(1_000),
  threadId: identifierSchema,
  runId: identifierSchema.nullable(),
  approvalId: identifierSchema.nullable(),
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  lastUsedAt: timestampSchema.nullable(),
});

export const egressGrantSchema = grantRecordSchema
  .extend({
    kind: z.literal("egress"),
    hosts: z.array(egressHostPatternSchema).min(1).max(10),
    mode: egressGrantModeSchema,
    scope: grantScopeSchema,
  })
  .strict();
export const recipientGrantSchema = grantRecordSchema
  .extend({
    kind: z.literal("recipient"),
    recipients: z.array(grantRecipientSchema).min(1).max(20),
    scope: grantScopeSchema,
  })
  .strict();
export const intentGrantSchema = grantRecordSchema
  .extend({
    kind: z.literal("intent"),
    intent: z.string().max(500),
    effects: z.array(grantEffectSchema).min(1).max(4),
    recipients: z.array(grantRecipientSchema).max(20),
    hosts: z.array(grantHostSchema).max(20),
    scope: z.object({ kind: z.literal("thread") }).strict(),
  })
  .strict();
export const grantSchema = z.discriminatedUnion("kind", [
  egressGrantSchema,
  recipientGrantSchema,
  intentGrantSchema,
]);
export const grantListSchema = z.object({ grants: z.array(grantSchema).max(500) }).strict();

/** Owner operation identity travels outside the strict grant input and record shapes. */
export const GRANT_OPERATION_HEADER = "idempotency-key";
export const grantOperationIdSchema = z
  .string()
  .uuid()
  .refine((id) => id === id.toLowerCase());
export const grantOperationResultSchema = z
  .object({
    operation: z
      .object({ id: grantOperationIdSchema, outcome: z.enum(["created", "replayed"]) })
      .strict(),
    grant: grantSchema,
  })
  .strict();
export const grantOperationEndedSchema = z
  .object({
    error: z.literal("grant_operation_ended"),
    operation: z
      .object({ id: grantOperationIdSchema, state: z.enum(["revoked", "expired", "fenced"]) })
      .strict(),
  })
  .strict();
export const grantOperationConflictSchema = z
  .object({ error: z.literal("grant_operation_conflict") })
  .strict();
export const grantOperationClosedSchema = z
  .object({
    operation: z
      .object({
        id: grantOperationIdSchema,
        state: z.enum(["revoked", "already-ended", "fenced"]),
        grantId: identifierSchema.nullable(),
      })
      .strict(),
  })
  .strict();

export type GrantOperationEnded = z.infer<typeof grantOperationEndedSchema>;
export type GrantOperationClosed = z.infer<typeof grantOperationClosedSchema>;

export type GrantScope = z.infer<typeof grantScopeSchema>;
export type GrantEffect = z.infer<typeof grantEffectSchema>;
export type GrantKind = Grant["kind"];
export type EgressGrantRequest = z.infer<typeof egressGrantRequestSchema>;
/** Inputs are what clients send; an egress input may omit its kind. */
export type EgressGrantInput = z.input<typeof egressGrantInputSchema>;
export type RuntimeEgressGrantInput = z.input<typeof runtimeEgressGrantInputSchema>;
export type RecipientGrantInput = z.input<typeof recipientGrantInputSchema>;
export type IntentGrantInput = z.input<typeof intentGrantInputSchema>;
export type GrantInput = z.input<typeof grantInputSchema>;
export type EgressGrant = z.infer<typeof egressGrantSchema>;
export type RecipientGrant = z.infer<typeof recipientGrantSchema>;
export type IntentGrant = z.infer<typeof intentGrantSchema>;
export type Grant = z.infer<typeof grantSchema>;

/** Whether a grant applies to a thread: thread grants only to their own, duration grants to any. */
export function grantAppliesToThread(grant: Grant, threadId: string) {
  return grant.scope.kind === "duration" || grant.threadId === threadId;
}
