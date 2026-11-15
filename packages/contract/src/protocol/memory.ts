import { z } from "zod";
/** The owner's memory documents, as `GET /v1/memory/documents` returns them. */
export const quietMemoryDocumentsSchema = z.object({
  files: z.array(z.object({ path: z.string(), content: z.string(), version: z.string() })),
  user: z.string(),
  soul: z.string(),
  userPath: z.string().optional(),
  soulPath: z.string().optional(),
  userMtime: z.number().optional(),
  soulMtime: z.number().optional(),
  projectContext: z.string(),
  projectContextName: z.string().optional(),
  projectContextPath: z.string().optional(),
  projectContextWorkspace: z.string().optional(),
  projectContextMtime: z.number().optional(),
});
export type QuietMemoryDocuments = z.infer<typeof quietMemoryDocumentsSchema>;

/** Thresholds for the unattended memory and skill review pass (#101). */
export const quietMemoryReviewSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    userTurns: z.number().int().min(1).max(100).default(10),
    toolCalls: z.number().int().min(1).max(100).default(12),
  })
  .strict();
