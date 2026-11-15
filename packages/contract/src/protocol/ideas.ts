import { z } from "zod";

const identifier = z.string().trim().min(1).max(512);
const label = z.string().max(500).optional();

/** Evidence identifies source data; it never conveys authority to execute a proposal. */
export const quietIdeaEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("email"),
    accountId: identifier,
    messageId: z.string().trim().min(1).max(1_000),
    label,
  }),
  z.object({
    kind: z.literal("calendar"),
    calendarId: identifier.optional(),
    eventId: identifier,
    label,
  }),
  z.object({
    kind: z.literal("conversation"),
    threadId: identifier,
    messageId: identifier.optional(),
    label,
  }),
  z.object({ kind: z.literal("catalog"), key: identifier }),
]);

export const quietIdeaSchema = z.object({
  id: identifier,
  title: z.string().trim().min(1).max(300),
  pitch: z.string().trim().min(1).max(2_000),
  why: z.string().trim().min(1).max(2_000),
  evidence: z.array(quietIdeaEvidenceSchema).min(1).max(50),
  needs: z
    .array(z.object({ integrationId: identifier, reason: z.string().min(1).max(500) }))
    .max(20),
  setsUp: z.enum(["schedule", "skill", "background-task", "one-off"]),
  how: z.string().trim().min(1).max(4_000),
  topic: identifier,
  expiresAt: z.number().int().nonnegative().optional(),
  state: z.enum(["offered", "accepted", "dismissed", "expired"]),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  acceptedThreadId: identifier.optional(),
  conversationTarget: z
    .object({ conversationKey: identifier, conversationId: z.number().int().positive().safe() })
    .optional(),
  dismissalReason: z.string().trim().min(1).max(2_000).optional(),
});

export type QuietIdea = z.infer<typeof quietIdeaSchema>;
