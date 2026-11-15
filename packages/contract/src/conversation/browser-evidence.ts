import { z } from "zod";

/*
 * The browser facts a client needs about one tool result, carried in the tool's structured details
 * rather than its text: the model reads the text, and clients read this envelope from the persisted
 * result. Evidence files are chosen by the tag the browser gave them, never by their type alone, so
 * an ordinary download with the same type stays out. `@quietlabs/browser-contract` builds the
 * envelope; this declares the shape clients read, since they cannot depend on the browser contract.
 */

/** The largest evidence file, in bytes; the browser never saves a larger one. */
export const BROWSER_EVIDENCE_MAX_BYTES = 25 * 1024 * 1024;

const evidenceFileFields = {
  artifactId: z.uuid(),
  name: z.string().max(300),
  size: z.number().int().min(0).max(BROWSER_EVIDENCE_MAX_BYTES),
};

export const recordingFileSchema = z.object({
  ...evidenceFileFields,
  mediaType: z.enum(["video/mp4", "video/webm"]),
});

export const networkLogFileSchema = z.object({
  ...evidenceFileFields,
  mediaType: z.literal("application/json"),
});

/** The screenshot of the step, as the browser's milestone reports it. */
const browserMilestoneEnvelopeSchema = z.object({
  artifactId: z.uuid(),
  tab: z.string(),
  title: z.string(),
  url: z.string(),
  capturedAt: z.number(),
});

export const browserDetailsSchema = z.object({
  milestone: browserMilestoneEnvelopeSchema.optional(),
  recording: recordingFileSchema.optional(),
  networkLog: networkLogFileSchema.optional(),
});
export type BrowserDetails = z.infer<typeof browserDetailsSchema>;
export type BrowserRecording = z.infer<typeof recordingFileSchema>;
export type BrowserNetworkLog = z.infer<typeof networkLogFileSchema>;
