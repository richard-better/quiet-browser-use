import { z } from "zod";
import { quietNeededOwnerSchema } from "../conversation/approvals";
import { quietRunDeliverySchema } from "../conversation/runs";
import {
  quietThreadDeliveryModeSchema,
  recordedOwnerMessagesSchema,
} from "../conversation/threads";
import { identifierSchema, timestampSchema } from "../shared/fields";

export const quietScheduleOccurrenceStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  /** Skipped: too late to still be useful (#121). */
  "missed",
  /** Skipped: a run of the same schedule was still active (#121). */
  "skipped-overlap",
  /** Skipped: an event schedule already fired its hourly limit. */
  "skipped-limit",
]);
export const quietScheduleOccurrenceFields = {
  conversationTarget: z
    .object({
      conversationKey: z.string().min(1),
      conversationId: z.number().int().positive().safe(),
    })
    .optional(),
  runId: identifierSchema,
  scheduledAt: timestampSchema,
  attempt: z.number().int().positive(),
  status: quietScheduleOccurrenceStatusSchema,
  error: z.string().max(10_000).optional(),
  /** Set when this occurrence completed because an approval it was waiting on expired unanswered. */
  neededOwner: quietNeededOwnerSchema.optional(),
  updatedAt: timestampSchema,
};
export const quietScheduleOccurrenceSchema = z.object(quietScheduleOccurrenceFields);
export const quietScheduleEventTypeSchema = z.enum(["email.received", "feed.updated"]);
/**
 * What an event schedule waits for: an event's name and its arguments, as an MCP Events
 * subscription names them. `feed.updated` runs once per poll of an RSS or Atom feed that finds
 * entries it has not seen.
 */
export const quietScheduleEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("email.received") }),
  z.object({
    event: z.literal("feed.updated"),
    arguments: z.object({ url: z.string().min(1).max(1_024) }),
  }),
]);
export type QuietScheduleEvent = z.infer<typeof quietScheduleEventSchema>;
export const quietScheduleLastStatusSchema = z.enum(["completed", "failed", "cancelled"]);
/**
 * How a run's report reaches the thread that created the schedule: `silent` adds it to the
 * thread's context without starting a turn; `wake` also starts a turn there. A silent schedule's
 * run still wakes the thread when it reports that something needs the owner.
 */
export const quietScheduleDeliverySchema = quietThreadDeliveryModeSchema;
export type QuietScheduleDelivery = z.infer<typeof quietScheduleDeliverySchema>;
export const quietScheduleFields = {
  id: identifierSchema,
  threadId: identifierSchema,
  name: z.string().min(1).max(1_000).optional(),
  /** How each run's report reaches the thread; unset is silent. */
  delivery: quietScheduleDeliverySchema.optional(),
  // Omitted inherits the source thread; null follows the owner default.
  model: z.string().min(1).nullable().optional(),
  prompt: z.string().min(1),
  /** When the schedule runs; unset on an event schedule. */
  rrule: z.string().min(1).optional(),
  /** Runs once per event instead of on a recurrence; exactly one of `rrule` and `on` is set. */
  on: quietScheduleEventSchema.optional(),
  enabled: z.boolean(),
  startsAt: timestampSchema.optional(),
  nextRunAt: timestampSchema.optional(),
  lastRunAt: timestampSchema.optional(),
  lastRunId: identifierSchema.optional(),
  lastStatus: quietScheduleLastStatusSchema.optional(),
  /** Whether the last occurrence to finish sent the owner anything (#279). */
  lastDelivery: quietRunDeliverySchema.optional(),
  lastError: z.string().max(10_000).optional(),
  retryAt: timestampSchema.optional(),
  /** Failed attempts since the last success, counting every retry of the same occurrence. */
  consecutiveFailures: z.number().int().nonnegative().optional(),
  /** Occurrences in a row whose retries were exhausted without success; resets on any success.
   * Drives the disable-after-repeated-failures rule (#121), unlike consecutiveFailures above,
   * which also counts an occurrence's own in-progress retries. */
  consecutiveFailedOccurrences: z.number().int().nonnegative().optional(),
  /** Set when the runtime, not the owner, disabled this schedule (#121); cleared on re-enable. */
  disabledReason: z.enum(["consecutive-failures"]).optional(),
  occurrences: z.array(quietScheduleOccurrenceSchema).max(50).optional(),
  /**
   * What every occurrence may act on (#93): the owner's words from the conversation that created
   * or last changed the schedule, and when its prompt was approved. `digest` binds it to the
   * prompt and settings as approved, so a change nobody approved leaves the schedule without it.
   */
  authority: z
    .object({
      ownerMessages: recordedOwnerMessagesSchema,
      approvedAt: timestampSchema,
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .optional(),
  updatedAt: timestampSchema,
};
export const quietScheduleSchema = z.object(quietScheduleFields);
export type QuietSchedule = z.infer<typeof quietScheduleSchema>;
