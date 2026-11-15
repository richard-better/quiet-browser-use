import { z } from "zod";
import { timeZoneSchema } from "../shared/time-zone";

const count = z.number().int().nonnegative();
const cost = z.number().nonnegative();
const timestamp = z.number().int().nonnegative();

/**
 * The period an insights request covers. Without `from` it covers all time; `timeZone` names the
 * owner's local days for the daily breakdown.
 */
export const quietInsightsQuerySchema = z.object({
  from: z.coerce.number().int().nonnegative().optional(),
  timeZone: timeZoneSchema.default("UTC"),
});
export type QuietInsightsQuery = z.input<typeof quietInsightsQuerySchema>;

const usageFields = {
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  /** Estimated from the model catalog's rates; calls without a rate count as free. */
  costUsd: cost,
};

/** Usage the Runtime measured for a period: conversation activity and every model call's tokens. */
export const quietInsightsSchema = z.object({
  from: timestamp.nullable(),
  to: timestamp,
  totals: z.object({
    /** Threads with a message or a model call in the period. */
    threads: count,
    /** Owner and Quiet text messages; tool steps and reasoning are not counted. */
    messages: count,
    modelCalls: count,
    ...usageFields,
  }),
  models: z.array(z.object({ model: z.string().min(1), threads: count, ...usageFields })).max(200),
  daily: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
        threads: count,
        messages: count,
        ...usageFields,
      }),
    )
    .max(3_700),
  topThreads: z
    .array(
      z.object({
        threadId: z.string().min(1),
        title: z.string().max(1_000),
        messages: count,
        lastActivityAt: timestamp,
        ...usageFields,
      }),
    )
    .max(20),
});
export type QuietInsights = z.infer<typeof quietInsightsSchema>;
