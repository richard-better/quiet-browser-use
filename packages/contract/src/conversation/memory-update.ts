import { z } from "zod";

/** The memory documents a review writes to: USER.md and MEMORY.md. */
export const memoryDocumentSchema = z.enum(["user", "memory"]);
export type MemoryDocument = z.infer<typeof memoryDocumentSchema>;

/** What a background memory review changed in a conversation, as the chat shows it. */
export const memoryUpdateSchema = z.object({
  documents: z.array(
    z.object({
      document: memoryDocumentSchema,
      /** The lines added, at most three per write. */
      added: z.array(z.string()),
      /** How many added lines are not listed. */
      more: z.number().int().positive().optional(),
      /** Every line the review replaced. */
      replaced: z.array(z.string()),
    }),
  ),
  skills: z.array(
    z.object({
      name: z.string(),
      /** Set when the review created the skill instead of changing it. */
      created: z.literal(true).optional(),
      description: z.string().optional(),
    }),
  ),
});
export type MemoryUpdate = z.infer<typeof memoryUpdateSchema>;
