import { z } from "zod";
import { identifierSchema } from "../shared/fields";

export const QUIET_BROWSER_SETTINGS_ID = "settings:browser";
/**
 * How long a conversation's browser, with its tabs and sign-ins, stays open between turns:
 * `idleMinutes` for a conversation that is not waiting on the owner, and `waitingMinutes` for one
 * that is, such as a run paused on a question or a pending approval.
 */
export const quietBrowserSettingsSchema = z
  .object({
    idleMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .default(15),
    waitingMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .default(120),
  })
  .strict();
export type QuietBrowserSettings = z.infer<typeof quietBrowserSettingsSchema>;
/**
 * Whether this installation can open a browser for Quiet, as the runtime reports it. A local
 * installation runs its browsers in containers; a hosted one has one only when provisioned.
 */
export const QUIET_BROWSER_AVAILABILITY_ID = "runtime:browser" as const;
export const quietBrowserAvailabilitySchema = z.object({ available: z.boolean() }).strict();
export const browserHandoffSchema = z.object({
  id: z.string().min(1).max(200),
  generation: z.number().int().nonnegative(),
  taskId: z.string().min(1).max(200),
  tab: z.string().min(1).max(200),
  url: z.string().max(10_000),
  identity: z.enum(["agent", "owner", "temporary"]),
  accountScope: z
    .object({ origin: z.string().max(10_000), account: z.string().max(200).optional() })
    .optional(),
  reason: z.string().max(1_000),
});
export type BrowserHandoff = z.infer<typeof browserHandoffSchema>;
const browserOwnerPointSchema = z
  .object({
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
  })
  .strict();
export const browserOwnerInputSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("click"),
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
    })
    .strict(),
  z.object({ type: z.literal("type"), text: z.string().min(1).max(10_000) }).strict(),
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
  z
    .object({ type: z.literal("drag"), from: browserOwnerPointSchema, to: browserOwnerPointSchema })
    .strict(),
]);
export type BrowserOwnerInput = z.infer<typeof browserOwnerInputSchema>;
export const browserOwnerSnapshotSchema = z.object({
  id: z.uuid(),
  data: z.base64().max(5_592_408),
  width: z.number().int().min(1).max(1600),
  height: z.number().int().min(1).max(1200),
  url: z.string().max(10_000),
});
export type BrowserOwnerSnapshot = z.infer<typeof browserOwnerSnapshotSchema>;
export const browserLiveTabSchema = z.object({
  id: identifierSchema,
  title: z.string().max(10_000),
  url: z.string().max(10_000),
  identity: z.enum(["agent", "owner", "temporary"]),
  control: z.enum(["agent", "pausing", "owner", "released"]),
  generation: z.number().int().nonnegative(),
  active: z.boolean(),
});
export type BrowserLiveTab = z.infer<typeof browserLiveTabSchema>;
export const browserLiveTabsSchema = z.object({
  runId: identifierSchema.nullable(),
  tabs: z.array(browserLiveTabSchema).max(100),
  handoffs: z.array(browserHandoffSchema).max(100),
});
export type BrowserLiveTabs = z.infer<typeof browserLiveTabsSchema>;
/**
 * Selects a one-off passive capture instead of the streamed live view. `full` keeps the page
 * readable; `compact` suits a small window such as Picture in Picture over mobile data.
 */
export const browserLiveFramePreviewSchema = z.enum(["full", "compact"]);
export type BrowserLiveFramePreview = z.infer<typeof browserLiveFramePreviewSchema>;
export const browserLiveFrameSchema = browserOwnerSnapshotSchema.extend({
  mimeType: z.enum(["image/jpeg", "image/png"]),
  generation: z.number().int().nonnegative(),
  width: z.number().finite().positive().max(16384),
  height: z.number().finite().positive().max(16384),
});
export type BrowserLiveFrame = z.infer<typeof browserLiveFrameSchema>;
const browserOwnerBinding = {
  threadId: identifierSchema,
  runId: identifierSchema,
  tab: identifierSchema,
  generation: z.number().int().nonnegative(),
};
export const browserOwnerCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("handoffs"), threadId: identifierSchema }).strict(),
  z.object({ type: z.literal("live_tabs"), threadId: identifierSchema }).strict(),
  z
    .object({
      type: z.literal("live_frame"),
      threadId: identifierSchema,
      runId: identifierSchema,
      tab: identifierSchema,
      after: z.uuid().optional(),
      preview: browserLiveFramePreviewSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("take_control"),
      threadId: identifierSchema,
      runId: identifierSchema,
      tab: identifierSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("live_input"),
      ...browserOwnerBinding,
      frame: z.uuid(),
      input: browserOwnerInputSchema,
    })
    .strict(),
  z.object({ type: z.literal("snapshot"), ...browserOwnerBinding }).strict(),
  z.object({ type: z.literal("resume"), ...browserOwnerBinding }).strict(),
  z
    .object({
      type: z.literal("input"),
      ...browserOwnerBinding,
      snapshot: z.uuid(),
      input: browserOwnerInputSchema,
    })
    .strict(),
]);
export type BrowserOwnerCommand = z.infer<typeof browserOwnerCommandSchema>;
export const browserHandoffsSchema = z.object({
  runId: identifierSchema.nullable(),
  handoffs: z.array(browserHandoffSchema).max(100),
});
export const browserOwnerReplySchema = z.union([
  browserLiveTabsSchema,
  browserLiveFrameSchema,
  browserHandoffSchema,
  browserHandoffsSchema,
  browserOwnerSnapshotSchema,
  z.object({ completed: z.literal(true) }),
]);
export type BrowserOwnerReply = z.infer<typeof browserOwnerReplySchema>;
/**
 * A tab of a helper's own browser as the conversation that started it lists the tab: the helper's
 * conversation id and the tab's id there.
 */
export function helperTabId(conversationId: number, tab: string) {
  return `${conversationId}/${tab}`;
}
/** The helper conversation and its own tab id a listed tab names; nothing for a tab of its own. */
export function helperTab(id: string) {
  const match = /^([1-9][0-9]*)\/(.+)$/su.exec(id);
  return match ? { conversationId: Number(match[1]), tab: match[2]! } : undefined;
}
const browserTab = z.string().min(1);
const durableBrowserOwnerBinding = {
  tab: browserTab,
  generation: z.number().int().nonnegative(),
};
export const durableBrowserOwnerCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("handoffs") }),
  z.strictObject({ type: z.literal("live_tabs") }),
  z.strictObject({
    type: z.literal("live_frame"),
    tab: browserTab,
    after: z.uuid().optional(),
    preview: browserLiveFramePreviewSchema.optional(),
  }),
  z.strictObject({ type: z.literal("take_control"), tab: browserTab }),
  z.strictObject({
    type: z.literal("live_input"),
    ...durableBrowserOwnerBinding,
    frame: z.uuid(),
    input: browserOwnerInputSchema,
  }),
  z.strictObject({ type: z.literal("snapshot"), ...durableBrowserOwnerBinding }),
  z.strictObject({ type: z.literal("resume"), ...durableBrowserOwnerBinding }),
  z.strictObject({
    type: z.literal("input"),
    ...durableBrowserOwnerBinding,
    snapshot: z.uuid(),
    input: browserOwnerInputSchema,
  }),
]);
export type DurableBrowserOwnerCommand = z.infer<typeof durableBrowserOwnerCommandSchema>;
