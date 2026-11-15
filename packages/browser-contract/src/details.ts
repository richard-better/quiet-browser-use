import { z } from "zod";
import { BROWSER_ARTIFACT_MAX_BYTES, browserMilestoneSchema, type BrowserResult } from "./result";

/*
 * The browser facts a client needs about one tool result, carried in the tool's structured details
 * rather than its text: the model reads the text, and clients read this envelope from the persisted
 * result. Evidence files are chosen by the tag the browser gave them, never by their type alone, so
 * an ordinary download with the same type stays out. `@quietlabs/contract/browser-evidence` declares
 * the same shape for clients, which cannot depend on this package.
 */

const evidenceFileFields = {
  artifactId: z.uuid(),
  name: z.string().max(300),
  size: z.number().int().min(0).max(BROWSER_ARTIFACT_MAX_BYTES),
};

export const recordingFileSchema = z.object({
  ...evidenceFileFields,
  mediaType: z.enum(["video/mp4", "video/webm"]),
});

export const networkLogFileSchema = z.object({
  ...evidenceFileFields,
  mediaType: z.literal("application/json"),
});

export const browserDetailsSchema = z.object({
  milestone: browserMilestoneSchema.optional(),
  recording: recordingFileSchema.optional(),
  networkLog: networkLogFileSchema.optional(),
});
export type BrowserDetails = z.infer<typeof browserDetailsSchema>;
export type BrowserRecording = z.infer<typeof recordingFileSchema>;
export type BrowserNetworkLog = z.infer<typeof networkLogFileSchema>;

/**
 * The envelope of a browser result, or undefined when it has nothing to show. A file whose tag or
 * type does not fit its slot is left out rather than failing the tool result.
 */
export function browserDetailsOf(
  result: Pick<BrowserResult, "milestone" | "artifacts">,
): BrowserDetails | undefined {
  const milestone = result.milestone
    ? browserMilestoneSchema.safeParse(result.milestone).data
    : undefined;
  const recording = latestFile(result.artifacts, "recording", recordingFileSchema);
  const networkLog = latestFile(result.artifacts, "network-log", networkLogFileSchema);
  const details: BrowserDetails = {};
  if (milestone) details.milestone = milestone;
  if (recording) details.recording = recording;
  if (networkLog) details.networkLog = networkLog;
  return Object.keys(details).length ? details : undefined;
}

/** The last artifact with the tag, as the file a slot names, when its type and size fit the slot. */
function latestFile<File>(
  artifacts: BrowserResult["artifacts"],
  evidence: "recording" | "network-log",
  schema: z.ZodType<File>,
): File | undefined {
  const artifact = artifacts?.findLast((entry) => entry.evidence === evidence);
  if (!artifact) return undefined;
  return schema.safeParse({
    artifactId: artifact.id,
    name: artifact.name.slice(0, 300),
    mediaType: artifact.mediaType,
    size: artifact.size,
  }).data;
}
