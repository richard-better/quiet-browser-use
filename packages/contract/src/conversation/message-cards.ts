import { z } from "zod";
import { calendarProviderSchema } from "../personal-data/calendar";
import { emailProviderSchema } from "../personal-data/email";

export const QUIET_MESSAGE_CARD_LIMIT = 4;

const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
/** The one card a message is about, drawn in full above the rest of its group. */
const primary = z.literal(true).optional();
const emailReference = {
  kind: z.literal("email"),
  accountId: z.uuid(),
  messageId: z.string().trim().min(1).max(500),
  primary,
};
const calendarEventReference = {
  kind: z.literal("calendar-event"),
  calendarId: z.string().min(1).max(500),
  uid: z.string().min(1).max(1_000),
  /** The occurrence's start as a calendar query returned it, which tells repeats apart. */
  start: z.string().min(10).max(40),
  primary,
};

/**
 * What `message_user` names to show with its message; the runtime resolves it into a card. An
 * email's account may be left out: the runtime finds the connected account that holds it.
 */
export const quietMessageCardInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...emailReference, accountId: z.string().trim().min(1).max(100).optional() }),
  z.strictObject(calendarEventReference),
]);
export type QuietMessageCardInput = z.infer<typeof quietMessageCardInputSchema>;

/** Cards `message_user` names: at most one of them is the primary. */
export const quietMessageCardInputsSchema = z
  .array(quietMessageCardInputSchema)
  .max(QUIET_MESSAGE_CARD_LIMIT)
  .refine((cards) => cards.filter((card) => card.primary).length <= 1, {
    message: "At most one card can be the primary.",
  });

/**
 * An email shown with an agent message. The runtime reads the headers from the mailbox when the
 * message is sent, so the model cannot make a card claim a sender or subject the email lacks.
 * A withheld email (it looks like a sign-in code or reset) keeps only the headers that look
 * harmless on their own, often none.
 */
export const quietEmailCardSchema = z.strictObject({
  ...emailReference,
  from: z.string().max(2_000).optional(),
  to: z.string().max(4_000).optional(),
  subject: z.string().max(2_000).optional(),
  date: timestamp.optional(),
  withheld: z.literal(true).optional(),
  /** The mailbox's provider; cards from earlier runtimes lack it. */
  provider: emailProviderSchema.optional(),
});
export type QuietEmailCard = z.infer<typeof quietEmailCardSchema>;

/**
 * A calendar event shown with an agent message, read from the owner's calendar when the message
 * is sent. `start` and `end` are UTC timestamps, or dates for an all-day event (exclusive end).
 */
export const quietCalendarEventCardSchema = z.strictObject({
  ...calendarEventReference,
  end: z.string().min(10).max(40),
  allDay: z.boolean(),
  title: z.string().max(1_000),
  location: z.string().max(1_000).optional(),
  /** How many people the event invites, the owner included; omitted when it lists nobody. */
  guests: z.number().int().positive().max(500).optional(),
  cancelled: z.literal(true).optional(),
  provider: calendarProviderSchema,
  calendarName: z.string().max(500),
  /** The event on the provider's site, when it has one. */
  url: z
    .url({ protocol: /^https$/u })
    .max(2_000)
    .optional(),
});
export type QuietCalendarEventCard = z.infer<typeof quietCalendarEventCardSchema>;

export const quietMessageCardSchema = z.discriminatedUnion("kind", [
  quietEmailCardSchema,
  quietCalendarEventCardSchema,
]);
export type QuietMessageCard = z.infer<typeof quietMessageCardSchema>;

/** Cards as a client reads them: a kind this client does not know is dropped, not an error. */
export const quietClientMessageCardsSchema = z
  .array(z.unknown())
  .max(QUIET_MESSAGE_CARD_LIMIT)
  .transform((cards) =>
    cards.flatMap((card) => {
      const parsed = quietMessageCardSchema.safeParse(card);
      return parsed.success ? [parsed.data] : [];
    }),
  );
