import { z } from "zod";
import { approvalReviewFallbackCauseSchema, quietNeededOwnerSchema } from "./approvals";
import { quietRunStatusSchema } from "./run-status";
import { runTriggerSchema } from "./threads";
import { timestampSchema, identifierSchema } from "../shared/fields";

export const quietModelCallPurposeSchema = z.enum(["compaction", "page-check"]);
export const quietModelCallSchema = z.object({
  /**
   * Set on a call that did not answer the run: "compaction" summarized earlier turns, and
   * "page-check" checked a browser step or report outside the run's conversation.
   */
  purpose: quietModelCallPurposeSchema.optional(),
  model: z.string().min(1),
  responseModel: z.string().optional(),
  api: z.string().min(1),
  startedAt: timestampSchema,
  finishedAt: timestampSchema,
  stopReason: z.string(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative(),
      cacheWriteTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().positive(),
      reasoningTokens: z.number().int().nonnegative().nullable(),
      provenance: z.literal("pi-sdk-normalized"),
    })
    .refine(
      (usage) =>
        usage.totalTokens ===
          usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens &&
        (usage.reasoningTokens === null || usage.reasoningTokens <= usage.outputTokens),
    )
    .nullable(),
  cost: z
    .object({
      usd: z.number().nonnegative(),
      kind: z.literal("estimate"),
      source: z.literal("pi-model-catalog"),
      adapterVersion: z.string().min(1),
      ratesPerMillionTokens: z.object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cacheRead: z.number().nonnegative(),
        cacheWrite: z.number().nonnegative(),
      }),
    })
    .nullable(),
});
export const runStatusSchema = quietRunStatusSchema;
export const runConfigurationSchema = z.object({
  model: z.string().min(1),
  reasoning: z.string().min(1),
  tools: z.array(z.string().min(1)),
  adapter: z.object({ name: z.string().min(1), version: z.string().min(1) }),
  observedAt: timestampSchema,
  attempt: z.number().int().positive(),
});
/**
 * Whether a background or scheduled run reached the owner (#279): `delivered` only on positive
 * evidence, a `message_user` call that succeeded; `silent` when it ended without one.
 */
export const quietRunDeliverySchema = z.enum(["delivered", "silent"]);
/** A main run's move to another model after its own kept failing (#266). */
export const quietRunModelFallbackSchema = z.object({
  /** The model the run started on, such as `google/gemini-3.8-flash`. */
  from: z.string().min(1).max(200),
  /** Every model that failed in this run, in order; runs recorded before it had only `from`. */
  failed: z.array(z.string().min(1).max(200)).max(10).optional(),
  /** The owner's model class it continued on, provider-qualified. */
  to: z.string().min(1).max(200),
  /** That class's reasoning effort, when the owner set one. */
  reasoning: z.string().min(1).max(50).optional(),
  /** The provider's failure, in its own words. */
  reason: z.string().min(1).max(2_000),
  at: timestampSchema,
});
export type QuietRunModelFallback = z.infer<typeof quietRunModelFallbackSchema>;
/** Why a run stopped, set when it reaches a terminal or waiting status. */
export const quietRunStopReasonSchema = z.enum([
  /** The model gave its final answer. */
  "final",
  /** Smart denied too many turns in a row. */
  "denial-streak",
  /** Smart denied a message to the owner or a third party, with `stopOnDeniedMessage`. */
  "denied-message",
  /** Runs before non-blocking questions stopped here to wait for the owner's answer. */
  "waiting-input",
  /** An approval expired unanswered across a restart. */
  "approval-expired",
  /** The model provider failed after its retries. */
  "provider-failure",
  /** The provider plan or quota is used up. */
  "usage-limit",
  /** The model ended its turns without a reply, even after a nudge. */
  "empty-turn",
  /** The model kept repeating the same tools without progress, whether or not it then answered. */
  "tool-loop",
  /** The run stopped making progress past its inactivity deadline. */
  "inactivity-timeout",
  "cancelled",
  /** Quiet restarted during every attempt. */
  "recovery-exhausted",
  /** Any other failure. */
  "error",
]);
/** What happened inside a run that shaped how it ended, for measuring persistence. */
export const quietRunCountsSchema = z.object({
  /** Tool calls the Smart reviewer denied. */
  reviewerDenials: z.number().int().nonnegative(),
  /** Reviews that failed, by cause. */
  reviewerFallbacks: z.partialRecord(
    approvalReviewFallbackCauseSchema,
    z.number().int().positive(),
  ),
  /** Times the runtime told the model to continue instead of ending its turn. */
  continuationNudges: z.number().int().nonnegative(),
  /** Model requests sent again after a provider error. */
  modelRetries: z.number().int().nonnegative(),
});
export type QuietRunCounts = z.infer<typeof quietRunCountsSchema>;
/** How much context a run's latest launch used, beyond its model calls' token usage (#273). */
export const quietRunContextSchema = z.object({
  /** The model's declared context window in tokens, when the engine reports it. */
  contextWindow: z.number().int().positive().optional(),
  /** Times the engine compacted the conversation to fit the window. */
  compactions: z.number().int().nonnegative(),
  /** Characters of past tool results left out of the history to fit its shared budget. */
  droppedToolHistoryCharacters: z.number().int().nonnegative(),
});
/**
 * One Smart denial in a run's current streak (#105, #271): what was denied and why. Calls one
 * assistant turn proposed together share `batchId` and count as one denied turn.
 */
export const quietRunDenialSchema = z.object({
  batchId: z.string().min(1),
  title: z.string(),
  reason: z.string(),
  /** The reviewer failed rather than judged: listed for the owner, never counted toward a stop. */
  reviewerFailure: z.literal(true).optional(),
});
export const quietRunFields = {
  id: identifierSchema,
  threadId: identifierSchema,
  attempt: z.number().int().positive(),
  /** Relaunches after a runtime restart, independently of provider and schedule retries. */
  restartCount: z.number().int().nonnegative().optional(),
  status: runStatusSchema,
  trigger: runTriggerSchema,
  promptMessageId: identifierSchema,
  partialContent: z.string(),
  startedAt: timestampSchema.optional(),
  runtimeRevision: z.string().min(1).max(200).nullable().optional(),
  error: z.string().optional(),
  modelCalls: z.array(quietModelCallSchema).optional(),
  configuration: runConfigurationSchema.optional(),
  /** Set when an approval this run was waiting on expired unanswered. */
  neededOwner: quietNeededOwnerSchema.optional(),
  stopReason: quietRunStopReasonSchema.optional(),
  counts: quietRunCountsSchema.optional(),
  context: quietRunContextSchema.optional(),
  /**
   * Set when the run's model kept failing on its provider and the run started over on another of
   * the owner's model classes (#266), never twice on the same provider.
   */
  modelFallback: quietRunModelFallbackSchema.optional(),
  /** Set when a background or scheduled run ends; unset for runs in the owner's chats. */
  delivery: quietRunDeliverySchema.optional(),
  /**
   * Smart's denials since the run's last reviewer approval, across restarts and attempts, so a
   * restart never resets the streak that tells the agent to stop and ends the run.
   */
  denials: z.array(quietRunDenialSchema).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
};
export const quietRunSchema = z.object(quietRunFields);
export type QuietRun = z.infer<typeof quietRunSchema>;
