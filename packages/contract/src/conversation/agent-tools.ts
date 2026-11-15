import { z } from "zod";
import { quietAskSchema } from "./asks";
import { quietMessageCardInputsSchema } from "./message-cards";
import { QUIET_SELF_SET_GOAL_MAX_TURNS, quietThreadRoleSchema } from "./threads";
import { quietEvidenceSchema } from "../shared/evidence";

export const quietBackgroundTaskInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    instruction: z.string().trim().min(1).max(20_000),
    context: z.string().trim().min(1).max(20_000).optional(),
    /** "reader" starts the task as a harness-fixed read-only helper instead of a full agent (#61). */
    role: quietThreadRoleSchema.optional(),
    /** A short summary of what the owner asked for; authority only once the reviewer approves it (#93). */
    intent: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict();
export const quietOutreachInputSchema = z
  .object({
    content: z.string().trim().min(1).max(20_000),
    cards: quietMessageCardInputsSchema.optional(),
    /** The question the message asks the owner, with what it asks with; open until they answer. */
    ask: quietAskSchema.optional(),
  })
  .strict();
export const quietSteeringAcknowledgementInputSchema = z
  .object({ summary: z.string().trim().min(1).max(1_000) })
  .strict();
/** Completing a goal needs at least one piece of evidence observed against its check. */
export const quietGoalCompleteInputSchema = z
  .object({
    summary: z.string().trim().min(1).max(4_000),
    evidence: z.array(quietEvidenceSchema).min(1).max(10),
  })
  .strict();
const goalCount = z.number().int().nonnegative().max(1_000_000);
/** The done-check and progress of the active goal; each call replaces only the fields it gives. */
export const quietGoalUpdateInputSchema = z
  .object({
    check: z.string().trim().min(1).max(1_000).optional(),
    done: goalCount.optional(),
    remaining: goalCount.optional(),
    total: goalCount.optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: "Give the check or some progress.",
  });
export type QuietGoalUpdateInput = z.infer<typeof quietGoalUpdateInputSchema>;
/** A goal Quiet sets for itself, always with a done-check and a turn budget. */
export const quietGoalSetInputSchema = z
  .object({
    text: z.string().trim().min(1).max(2_000),
    check: z.string().trim().min(1).max(1_000),
    maxTurns: z.number().int().positive().max(QUIET_SELF_SET_GOAL_MAX_TURNS),
  })
  .strict();
export type QuietGoalSetInput = z.infer<typeof quietGoalSetInputSchema>;
export const QUIET_PLAN_LIMIT = 50;
export const quietPlanStatusSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);
/** The agent's plan steps: each `plan` call replaces the last, and the latest is the state. */
export const quietPlanInputSchema = z
  .object({
    plan: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(200),
            content: z.string().trim().min(1).max(2_000),
            status: quietPlanStatusSchema,
          })
          .strict(),
      )
      .max(QUIET_PLAN_LIMIT),
  })
  .strict();
export type QuietPlanInput = z.infer<typeof quietPlanInputSchema>;
