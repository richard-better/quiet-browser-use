import { z } from "zod";

export const quietSystemPromptPreviewInputSchema = z
  .object({
    browser: z.boolean().optional(),
    model: z.string().trim().min(1).max(512).optional(),
    documents: z
      .object({
        "SOUL.md": z.string().max(200_000).optional(),
        "AGENTS.md": z.string().max(200_000).optional(),
        "USER.md": z.string().max(200_000).optional(),
        "Memory index": z.string().max(200_000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const quietSystemPromptSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  content: z.string(),
  included: z.boolean(),
  truncated: z.boolean(),
  omissionReason: z.string().optional(),
});

export const quietSystemPromptPreviewSchema = z.object({
  sections: z.array(quietSystemPromptSectionSchema),
  text: z.string(),
  characters: z.number().int().nonnegative(),
  options: z.object({
    browser: z.boolean(),
    model: z.string().optional(),
  }),
  /**
   * The tool declarations the same run sends with every model request, and their size:
   * description and JSON schema characters. Absent from runtimes before #309.
   */
  tools: z
    .object({
      characters: z.number().int().nonnegative(),
      tools: z.array(
        z.object({
          name: z.string(),
          descriptionCharacters: z.number().int().nonnegative(),
          schemaCharacters: z.number().int().nonnegative(),
        }),
      ),
    })
    .optional(),
});

export type QuietSystemPromptPreviewInput = z.infer<typeof quietSystemPromptPreviewInputSchema>;
export type QuietSystemPromptPreview = z.infer<typeof quietSystemPromptPreviewSchema>;
export type QuietSystemPromptSection = z.infer<typeof quietSystemPromptSectionSchema>;
