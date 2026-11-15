import { z } from "zod";

/**
 * One thing someone can look at to see that an outcome happened: what it is, and optionally
 * what it showed and where it is. Completion needs evidence, for a responsibility's check and for
 * a thread goal alike.
 */
export const quietEvidenceSchema = z.object({
  label: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(1_000).optional(),
  url: z
    .url({ protocol: /^https?$/u })
    .max(2_000)
    .optional(),
});
/** Evidence as a client reads it: a link it cannot read still leaves the evidence's label. */
export const quietClientEvidenceSchema = quietEvidenceSchema.extend({
  url: z.string().optional(),
});
export type QuietEvidence = z.infer<typeof quietEvidenceSchema>;
