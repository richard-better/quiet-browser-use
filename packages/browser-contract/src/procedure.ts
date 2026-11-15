import { z } from "zod";
export const procedureStepSchema = z
  .object({
    role: z.string().min(1).max(160),
    name: z.string().min(1).max(256),
    action: z.enum(["click", "fill", "select", "press", "upload"]),
  })
  .strict();
export type ProcedureStep = z.infer<typeof procedureStepSchema>;
export const procedureResultSchema = z.object({
  state: z.enum(["recorded", "ready", "revalidate", "unavailable"]),
  name: z.string(),
  message: z.string(),
  steps: z.array(procedureStepSchema),
  expiresAt: z.number().optional(),
  provenance: z
    .object({
      taskId: z.string(),
      artifactId: z.string(),
      sha256: z.string(),
      recordedAt: z.number(),
    })
    .optional(),
});
export type ProcedureResult = z.infer<typeof procedureResultSchema>;
export const procedureToolSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("lookup"),
      tab: z.string().min(1).max(200),
      name: z.string().trim().min(1).max(100),
    })
    .strict(),
  z
    .object({
      operation: z.literal("record"),
      tab: z.string().min(1).max(200),
      name: z.string().trim().min(1).max(100),
      artifact: z.string().uuid(),
    })
    .strict(),
]);
