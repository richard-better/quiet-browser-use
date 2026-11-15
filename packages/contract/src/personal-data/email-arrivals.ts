import { z } from "zod";

const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const arrivalCursorSchema = z.number().int().nonnegative();

/**
 * A message that reached an account's inbox for the first time since Quiet began watching it.
 * Headers Quiet withholds as sensitive, such as sign-in codes, arrive without sender or subject.
 */
export const emailArrivalSchema = z.strictObject({
  seq: arrivalCursorSchema.positive(),
  accountId: z.uuid(),
  messageId: z.string().min(1).max(1_000),
  sender: z.string().max(16_000).optional(),
  subject: z.string().max(16_000).optional(),
  date: timestamp,
  withheld: z.boolean(),
  arrivedAt: timestamp,
});

/**
 * `after` is the cursor from the previous page. Without it, the page is empty and its cursor is
 * the feed's current end, so a new reader starts at "now" instead of replaying the log.
 */
export const emailArrivalsInputSchema = z.strictObject({
  after: arrivalCursorSchema.optional(),
  limit: z.number().int().min(1).max(100).default(100),
});

/**
 * Arrivals after the cursor, oldest first. `cursor` is the last returned arrival's `seq`, or the
 * feed's end when none are returned. `truncated` says arrivals after the cursor were already
 * pruned, so a reader that fell that far behind knows it missed some. A cursor past the feed's
 * end (its state was reset) reads from the start of the retained log.
 */
export const emailArrivalPageSchema = z.strictObject({
  arrivals: z.array(emailArrivalSchema).max(100),
  cursor: arrivalCursorSchema,
  truncated: z.boolean(),
});

export type EmailArrival = z.infer<typeof emailArrivalSchema>;
export type EmailArrivalsInput = z.input<typeof emailArrivalsInputSchema>;
export type EmailArrivalPage = z.infer<typeof emailArrivalPageSchema>;
