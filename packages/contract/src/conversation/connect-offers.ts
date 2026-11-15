import { z } from "zod";
import { identifierSchema, timestampSchema } from "../shared/fields";

/**
 * An offer to connect a catalog integration, shown as a card in the conversation. It does not
 * pause the run: several can be pending, and the owner's action starts a new turn with the
 * outcome.
 */
export const quietConnectOfferInputSchema = z.object({
  integration: identifierSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1_000),
  reason: z.string().trim().min(1).max(1_000),
});
export const quietConnectOfferSchema = quietConnectOfferInputSchema
  .extend({
    id: identifierSchema,
    threadId: identifierSchema,
    runId: identifierSchema,
    toolCallId: identifierSchema,
    status: z.enum(["pending", "connected", "declined", "failed", "cancelled"]),
    /** Why the sign-in ended without a grant, as the client reported it. */
    failure: z.string().trim().min(1).max(1_000).optional(),
    createdAt: timestampSchema,
    resolvedAt: timestampSchema.optional(),
  })
  .refine(
    (offer) => (offer.status === "failed") === (offer.failure !== undefined),
    "Only a failed offer can contain a failure.",
  );
export const quietConnectOfferOutcomeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("connected") }).strict(),
  z.object({ type: z.literal("declined") }).strict(),
  z.object({ type: z.literal("failed"), reason: z.string().trim().min(1).max(1_000) }).strict(),
]);
export type QuietConnectOffer = z.infer<typeof quietConnectOfferSchema>;
export type QuietConnectOfferOutcome = z.infer<typeof quietConnectOfferOutcomeSchema>;
