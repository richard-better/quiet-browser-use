import { z } from "zod";

const byteCount = z.number().int().nonnegative();

export const quietRuntimeServiceIdSchema = z.enum([
  "assistant",
  "browser",
  "personal-data",
  "vault",
  "workspace-commits",
  "approval-reviewer",
  "repository-sync",
  "mcp-runner",
  "saved-credentials",
  "recall",
  "memory-topics",
]);
export const quietRuntimeServiceStatusSchema = z.enum(["ok", "degraded", "down"]);
export const quietRuntimeServiceSchema = z.object({
  id: quietRuntimeServiceIdSchema,
  status: quietRuntimeServiceStatusSchema,
  latencyMs: z.number().int().nonnegative().nullable(),
  detail: z.string().max(500).nullable(),
  /** Owner-only diagnostic paths; never included in model prompts or logs. */
  affectedFiles: z.array(z.string()).optional(),
});
export const quietRuntimeDiskRootSchema = z.object({
  id: z.enum(["runtime", "workspace", "personal-data"]),
  /** Null when this root could not be measured in time or its service did not answer. */
  bytes: byteCount.nullable(),
});
export const quietRuntimeDiskUsageSchema = z
  .object({
    totalBytes: byteCount,
    usedBytes: byteCount,
    availableBytes: byteCount,
    /** Bytes held by the roots that could be measured, or null when none could. */
    quietBytes: byteCount.nullable(),
    quietRoots: z.array(quietRuntimeDiskRootSchema),
  })
  .refine(
    ({ totalBytes, usedBytes, availableBytes }) =>
      usedBytes <= totalBytes && availableBytes <= totalBytes,
    { message: "Disk usage cannot exceed the disk size." },
  );
export const quietCodexUsageWindowSchema = z.object({
  usedPercent: z.number().nonnegative(),
  resetsAt: z.number().int().nonnegative().nullable(),
  windowSeconds: z.number().int().positive(),
});
export const quietCodexUsageSchema = z.object({
  planType: z.string().min(1).max(64).nullable(),
  primary: quietCodexUsageWindowSchema.nullable(),
  secondary: quietCodexUsageWindowSchema.nullable(),
  credits: z.object({ unlimited: z.boolean(), balance: z.number().nullable() }).nullable(),
});
export const quietCodexUsageStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not-connected") }),
  z.object({ status: z.literal("ok"), usage: quietCodexUsageSchema }),
  z.object({ status: z.literal("unauthorized") }),
  z.object({ status: z.literal("error"), detail: z.string().max(500) }),
]);
export const quietRuntimeHealthSchema = z.object({
  observedAt: z.number().int().nonnegative(),
  running: z.boolean(),
  revision: z.string().min(1).max(200).nullable(),
  disk: quietRuntimeDiskUsageSchema.nullable(),
  services: z.array(quietRuntimeServiceSchema),
  codex: quietCodexUsageStateSchema,
});
/**
 * What clients parse: a service this build does not know yet is left out instead of failing the
 * whole report, so a runtime can add a service before every client ships its label.
 */
export const quietClientRuntimeHealthSchema = quietRuntimeHealthSchema.extend({
  services: z.array(z.unknown()).transform((services) =>
    services.flatMap((service) => {
      const parsed = quietRuntimeServiceSchema.safeParse(service);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});

export type QuietRuntimeServiceId = z.infer<typeof quietRuntimeServiceIdSchema>;
export type QuietRuntimeService = z.infer<typeof quietRuntimeServiceSchema>;
export type QuietRuntimeDiskRoot = z.infer<typeof quietRuntimeDiskRootSchema>;
export type QuietRuntimeDiskUsage = z.infer<typeof quietRuntimeDiskUsageSchema>;
export type QuietCodexUsageWindow = z.infer<typeof quietCodexUsageWindowSchema>;
export type QuietCodexUsageState = z.infer<typeof quietCodexUsageStateSchema>;
export type QuietRuntimeHealth = z.infer<typeof quietRuntimeHealthSchema>;
