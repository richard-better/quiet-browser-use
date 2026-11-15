import { z } from "zod";

const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
export const emailHeadersInputSchema = z
  .strictObject({
    after: timestamp,
    before: timestamp,
    limit: z.number().int().min(1).max(100).default(100),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{64}:[0-9]{1,5}$/u)
      .optional(),
  })
  .refine((input) => input.after < input.before, "Email date range must be increasing.");

export const emailMessageHeaderSchema = z.strictObject({
  messageId: z.string().min(1).max(1_000),
  sender: z.string().max(16_000),
  to: z.string().max(16_000),
  cc: z.string().max(16_000),
  subject: z.string().max(16_000),
  date: timestamp,
  tags: z.array(z.string().max(1_000)).max(1_000),
});

export const emailHeaderSnapshotSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  capturedAt: timestamp,
  sourceLastSyncedAt: timestamp,
  totalMessages: z.number().int().nonnegative().max(50_000),
  truncated: z.boolean(),
});

export const emailHeaderPageSchema = z.strictObject({
  headers: z.array(emailMessageHeaderSchema).max(100),
  nextCursor: z
    .string()
    .regex(/^[a-f0-9]{64}:[0-9]{1,5}$/u)
    .nullable(),
  snapshot: emailHeaderSnapshotSchema,
  scannedCount: z.number().int().nonnegative().max(100),
  withheldCount: z.number().int().nonnegative().max(100),
});

/**
 * One stretch of a whole mailbox's summaries: the compiled memory census. It keeps no snapshot and
 * has no cap, so a caller walks `after` forward to `nextAfter` until that is null.
 */
export const emailCensusInputSchema = z
  .strictObject({
    after: timestamp,
    before: timestamp,
    /** How wide the last stretch's page said the next should be, so finding it takes few counts. */
    spanSeconds: z.number().int().positive().optional(),
  })
  .refine((input) => input.after < input.before, "Email date range must be increasing.");

export const emailCensusMessageSchema = z.strictObject({
  messageId: z.string().min(1).max(1_000),
  date: timestamp,
  from: z.string().max(16_000),
  to: z.string().max(16_000),
  subject: z.string().max(16_000),
  tags: z.array(z.string().max(1_000)).max(1_000),
  hasAttachment: z.boolean(),
});

export const emailCensusPageSchema = z.strictObject({
  messages: z.array(emailCensusMessageSchema),
  /** Where the next stretch starts; null when the range is done. */
  nextAfter: timestamp.nullable(),
  /** A likely width for the next stretch, to pass as its `spanSeconds`. */
  nextSpanSeconds: z.number().int().positive().optional(),
  /** Messages in this stretch that sensitive-content filtering held back. */
  withheld: z.number().int().nonnegative(),
  /** Messages this stretch could not return: more than a page within one second. Reported, never hidden. */
  truncated: z.number().int().nonnegative(),
});

export type EmailCensusInput = z.input<typeof emailCensusInputSchema>;
export type EmailCensusMessage = z.infer<typeof emailCensusMessageSchema>;
export type EmailCensusPage = z.infer<typeof emailCensusPageSchema>;
export type EmailHeadersInput = z.input<typeof emailHeadersInputSchema>;
export type EmailMessageHeader = z.infer<typeof emailMessageHeaderSchema>;
export type EmailHeaderPage = z.infer<typeof emailHeaderPageSchema>;
