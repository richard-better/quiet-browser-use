import { z } from "zod";

/** Source-only eval service capability, absent from normal Runtime settings and sandboxes. */
export const budgetBootstrap = z
  .object({
    path: z.string().min(1),
    identity: z
      .object({
        stateRoot: z.string().min(1),
        generation: z.uuid(),
        sourceSha: z.string().min(1),
        sourceDiff: z.string().min(1),
      })
      .strict(),
  })
  .strict();
