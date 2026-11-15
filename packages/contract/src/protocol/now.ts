import { z } from "zod";
import {
  GENERATED_UI_SOURCE_MAX_BYTES,
  generatedUiStateSchema,
} from "../conversation/generated-ui";

const identifier = z.string().trim().min(1).max(512);
const timestamp = z.number().int().nonnegative();
const revision = z.number().int().positive().safe();
const source = z
  .string()
  .min(1)
  .max(GENERATED_UI_SOURCE_MAX_BYTES)
  .refine((value) => new TextEncoder().encode(value).length <= GENERATED_UI_SOURCE_MAX_BYTES, {
    message: "The card interface is too large.",
  });

export const quietNowSectionSchema = z.object({
  id: identifier,
  title: z.string().trim().min(1).max(300),
  cardIds: z.array(identifier).max(200),
});

/** A publisher owns the content; the organizer only assigns its place on Now. */
export const quietNowCardSchema = z.object({
  id: identifier,
  key: identifier,
  revision,
  producerId: identifier,
  title: z.string().trim().min(1).max(300),
  summary: z.string().trim().min(1).max(2_000),
  source,
  fallback: z.string().max(GENERATED_UI_SOURCE_MAX_BYTES),
  state: generatedUiStateSchema,
  /** Bound by the runtime, never supplied by a publisher or the device. */
  sourceTarget: z.object({
    conversationKey: identifier,
    conversationId: z.number().int().positive().safe(),
    operationNamespace: identifier,
  }),
  createdAt: timestamp,
  updatedAt: timestamp,
  expiresAt: timestamp.optional(),
  dismissed: z.boolean(),
  /**
   * Bound by the runtime: the level of the call that published it, and whether that call was
   * clean (the owner in its turn, in a thread that never read outside content). Only a clean
   * card's button is the owner's own input; any other is placed at the publisher's level.
   */
  publishedBy: z
    .object({ level: z.enum(["owner", "standing", "outside"]), clean: z.boolean() })
    .optional(),
  actionStatus: z
    .object({
      requestId: identifier,
      status: z.enum(["running", "succeeded", "failed"]),
      error: z.string().max(500).optional(),
    })
    .optional(),
});
export type NowCard = z.infer<typeof quietNowCardSchema>;

export const quietNowStateSchema = z.object({
  version: z.string().min(1).max(128),
  cards: z.array(quietNowCardSchema).max(200),
  sections: z.array(quietNowSectionSchema).max(50),
  organizedAt: timestamp.optional(),
  heartbeatMinutes: z.number().int().min(1).max(1_440),
});
export type NowState = z.infer<typeof quietNowStateSchema>;

export const quietNowPublishInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("publish"),
    key: identifier,
    title: z.string().trim().min(1).max(300),
    summary: z.string().trim().min(1).max(2_000),
    source,
    expiresAt: timestamp.optional(),
  }),
  z.strictObject({ operation: z.literal("remove"), key: identifier }),
]);
export type NowPublishInput = z.infer<typeof quietNowPublishInputSchema>;

export const quietNowOrganizeInputSchema = z.strictObject({
  baseVersion: z.string().min(1).max(128),
  sections: z.array(quietNowSectionSchema).max(50),
});
export type NowOrganizeInput = z.infer<typeof quietNowOrganizeInputSchema>;

export const quietNowActionFields = {
  cardId: identifier,
  revision,
  text: z.string().trim().min(1).max(2_000),
  state: generatedUiStateSchema.optional(),
};

export const quietNowStateFields = {
  cardId: identifier,
  revision,
  changes: generatedUiStateSchema,
};
