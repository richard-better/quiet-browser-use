import { z } from "zod";
import { approvalStatusSchema, approvalSourceSchema } from "./approvals";
import { runStatusSchema, runConfigurationSchema } from "./runs";
import { identifierSchema, timestampSchema } from "../shared/fields";

export const answerReportReferenceSchema = z
  .object({
    ownerId: identifierSchema,
    datasetId: identifierSchema,
    conversationKey: identifierSchema,
    conversationId: z.number().int().nonnegative().safe(),
    entryId: z.number().int().positive().safe(),
    messageIndex: z.number().int().nonnegative().safe(),
  })
  .strict();
export const answerReportDiagnosticsSchema = z.object({
  engine: z.literal("durable"),
  reference: answerReportReferenceSchema,
  taskId: z.number().int().positive().safe(),
  submissionIds: z.array(z.number().int().positive().safe()).min(1).max(100),
  taskKind: z.string().max(200),
  taskVersion: z.number().int().positive(),
  status: z.enum(["completed", "failed", "aborted", "orphaned"]),
  model: z.object({ provider: z.string().max(200), modelId: z.string().max(200) }).nullable(),
  errorPresent: z.boolean(),
  errorCapture: z.literal("reference-only"),
  approvals: z
    .array(
      z.object({
        taskId: z.number().int().positive().safe(),
        entryId: z.number().int().positive().safe(),
        id: identifierSchema,
        status: approvalStatusSchema,
        source: approvalSourceSchema.nullable(),
      }),
    )
    .max(100),
  approvalsOmitted: z.number().int().nonnegative(),
  tools: z
    .array(
      z.object({
        taskId: z.number().int().positive().safe(),
        entryId: z.number().int().positive().safe(),
        name: z.string().max(200),
        errorPresent: z.boolean(),
      }),
    )
    .max(100),
  toolsOmitted: z.number().int().nonnegative(),
});
export const quietReportInputSchema = z
  .object({
    messageId: identifierSchema,
    answerReference: answerReportReferenceSchema.optional(),
    expectedBehavior: z.string().trim().max(4_000).default(""),
  })
  .strict();
export const quietReportSchema = z
  .object({
    id: z.uuid(),
    createdAt: timestampSchema,
    messageId: identifierSchema,
    threadId: identifierSchema,
    runId: identifierSchema,
    expectedBehavior: z.string().max(4_000),
    diagnostics: z.union([
      answerReportDiagnosticsSchema,
      z.object({
        attempt: z.number().int().positive(),
        status: runStatusSchema,
        runtimeRevision: z.string().max(200).nullable(),
        configuration: runConfigurationSchema.nullable(),
        errorPresent: z.boolean(),
        errorCapture: z.literal("reference-only"),
        approvals: z
          .array(
            z.object({
              id: identifierSchema,
              status: approvalStatusSchema,
              source: approvalSourceSchema.nullable(),
            }),
          )
          .max(100),
        approvalsOmitted: z.number().int().nonnegative(),
        missing: z.array(z.enum(["runtime-revision", "run-configuration"])),
      }),
    ]),
  })
  .strict();
export type QuietReport = z.infer<typeof quietReportSchema>;
export type QuietReportInput = z.infer<typeof quietReportInputSchema>;
