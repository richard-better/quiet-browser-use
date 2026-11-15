import { z } from "zod";
import { recordedOwnerMessagesSchema } from "../conversation/threads";
import { quietClientEvidenceSchema, quietEvidenceSchema } from "../shared/evidence";
import { identifierSchema, timestampSchema } from "../shared/fields";
import { lenientEnum } from "../shared/lenient-enum";

/**
 * Where an outcome Quiet maintains stands. `paused` while its schedule is disabled, otherwise
 * read from the latest check: only a verified check is `handled`, so a run that ends without
 * confirming the outcome never reads as handled.
 */
export const quietResponsibilityStateSchema = z.enum([
  "handled",
  "unverified",
  "needs-you",
  "paused",
]);
export const quietResponsibilityCheckResultSchema = z.enum(["verified", "unverified", "needs-you"]);
export const quietResponsibilityEvidenceSchema = quietEvidenceSchema;
/** What a schedule's run says it observed about the outcome. */
export const quietResponsibilityReportInputSchema = z
  .object({
    result: quietResponsibilityCheckResultSchema,
    summary: z.string().trim().min(1).max(500),
    evidence: z.array(quietResponsibilityEvidenceSchema).max(10).default([]),
  })
  .strict()
  // Handled means someone can see that it happened.
  .refine((report) => report.result !== "verified" || report.evidence.length > 0, {
    message: "A verified report needs at least one piece of evidence.",
    path: ["evidence"],
  });
const quietResponsibilityCheckFields = {
  at: timestampSchema,
  /** The schedule occurrence the check came from; one check per occurrence. */
  occurrenceId: z.string().min(1).optional(),
  result: quietResponsibilityCheckResultSchema,
  summary: z.string().trim().min(1).max(500),
  evidence: z.array(quietResponsibilityEvidenceSchema).max(10),
};
export const quietResponsibilityCheckSchema = z.object(quietResponsibilityCheckFields);
export const QUIET_RESPONSIBILITY_CHECK_LIMIT = 20;
const quietResponsibilityFields = {
  id: identifierSchema,
  threadId: identifierSchema,
  /** The schedule that does the work; one responsibility per schedule. */
  scheduleId: identifierSchema,
  title: z.string().trim().min(1).max(120),
  /** The definition of done, in the owner's terms. */
  outcome: z.string().trim().min(1).max(1_000),
  /** How Quiet confirms the outcome really happened. */
  check: z.string().trim().min(1).max(1_000),
  state: quietResponsibilityStateSchema,
  /** Newest first. */
  checks: z.array(quietResponsibilityCheckSchema).max(QUIET_RESPONSIBILITY_CHECK_LIMIT),
  /**
   * The owner's words from the turn that created or last changed it. `digest` binds them to the
   * title, outcome, check and schedule as approved.
   */
  authority: z.object({
    ownerMessages: recordedOwnerMessagesSchema,
    approvedAt: timestampSchema,
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
};
export const quietResponsibilitySchema = z.object(quietResponsibilityFields);
export const quietResponsibilitiesStateSchema = z.array(quietResponsibilitySchema).max(2_000);
export const quietClientResponsibilitySchema = z.object({
  ...quietResponsibilityFields,
  state: lenientEnum(quietResponsibilityStateSchema.options),
  checks: z
    .array(
      z.object({
        ...quietResponsibilityCheckFields,
        result: lenientEnum(quietResponsibilityCheckResultSchema.options),
        evidence: z.array(quietClientEvidenceSchema).max(10),
      }),
    )
    .max(QUIET_RESPONSIBILITY_CHECK_LIMIT),
});

export type QuietResponsibilityState = z.infer<typeof quietResponsibilityStateSchema>;
export type QuietResponsibilityReportInput = z.infer<typeof quietResponsibilityReportInputSchema>;
export type QuietResponsibilityCheck = z.infer<typeof quietResponsibilityCheckSchema>;
export type QuietResponsibility = z.infer<typeof quietResponsibilitySchema>;
export type QuietClientResponsibility = z.infer<typeof quietClientResponsibilitySchema>;
