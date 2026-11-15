import { z } from "zod";

const point = z
  .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
  .strict();

export const ownerInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("drag"), from: point, to: point }).strict(),
  z
    .object({
      type: z.literal("click"),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
    })
    .strict(),
  z.object({ type: z.literal("type"), text: z.string().min(1).max(10000) }).strict(),
  z
    .object({
      type: z.literal("press"),
      key: z
        .string()
        .max(80)
        .regex(
          /^(?:(?:ControlOrMeta|Control|Meta|Alt|Shift)\+){0,4}(?:[A-Za-z0-9]|Enter|Tab|Backspace|Delete|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2]))$/,
        ),
    })
    .strict(),
  z
    .object({
      type: z.literal("scroll"),
      x: z.number().finite().min(-5000).max(5000),
      y: z.number().finite().min(-5000).max(5000),
    })
    .strict(),
]);
export type OwnerInput = z.infer<typeof ownerInputSchema>;
export const ownerSnapshotSchema = z.object({
  id: z.string().uuid(),
  data: z.string(),
  width: z.number().positive(),
  height: z.number().positive(),
  url: z.string(),
});
export type OwnerSnapshot = z.infer<typeof ownerSnapshotSchema>;

export class OwnerInputNotDispatchedError extends Error {
  constructor() {
    super("Owner input was not dispatched. Refresh the view and check the target.");
  }
}

/**
 * Selects a one-off passive capture instead of the streamed live view. `full` keeps the page
 * readable; `compact` suits a small window such as Picture in Picture over mobile data.
 */
export const liveFramePreviewSchema = z.enum(["full", "compact"]);
export type LiveFramePreview = z.infer<typeof liveFramePreviewSchema>;

export const liveFrameSchema = ownerSnapshotSchema.extend({
  width: z.number().finite().positive().max(16384),
  height: z.number().finite().positive().max(16384),
  data: z.string().max(8 * 1024 * 1024),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  generation: z.number().int().nonnegative(),
});
export type BrowserLiveFrame = z.infer<typeof liveFrameSchema>;
