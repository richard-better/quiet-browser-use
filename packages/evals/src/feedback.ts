import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * The owner's feedback on a run's attempts: a note, reference images, and verdicts against other
 * runs' attempts of the same case. It lives beside the run in `feedback/`, apart from the run's
 * immutable collections and grading passes, because the owner revises it.
 */

const attemptKey = z.string().regex(/^[a-z0-9][a-z0-9._-]*-r[1-9][0-9]*$/u);
const runId = z.string().regex(/^[\w.-]+$/u);

/** Image types an attachment may have, by the media type its bytes show. */
const ATTACHMENT_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} as const;
export type AttachmentType = keyof typeof ATTACHMENT_TYPES;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** An attachment's file under `feedback/attachments/`: its SHA-256 and extension. */
export const AttachmentIdSchema = z.string().regex(/^[0-9a-f]{64}\.(png|jpg|webp|gif)$/u);

export const AttachmentSchema = z.object({
  id: AttachmentIdSchema,
  name: z.string().max(300),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  addedAt: z.string().datetime({ offset: true }),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

/** How this attempt compares, in the owner's view, with the other run's attempt of the case. */
export const PreferenceSchema = z.enum(["better", "same", "worse"]);
export type Preference = z.infer<typeof PreferenceSchema>;

export const AttemptFeedbackSchema = z.object({
  note: z.string().max(20_000),
  attachments: z.array(AttachmentSchema).max(50),
  /** Verdicts against other runs, by their run id. */
  preferences: z.record(runId, PreferenceSchema),
  updatedAt: z.string().datetime({ offset: true }),
});
export type AttemptFeedback = z.infer<typeof AttemptFeedbackSchema>;

export const RunFeedbackSchema = z.object({
  schemaVersion: z.literal(1),
  attempts: z.record(attemptKey, AttemptFeedbackSchema),
});
export type RunFeedback = z.infer<typeof RunFeedbackSchema>;

const feedbackPath = (run: string) => join(run, "feedback", "feedback.json");
export const attachmentPath = (run: string, id: string) =>
  join(run, "feedback", "attachments", AttachmentIdSchema.parse(id));
export const attemptFeedbackKey = (caseId: string, repetition: number) =>
  attemptKey.parse(`${caseId}-r${repetition}`);

const empty = (): AttemptFeedback => ({
  note: "",
  attachments: [],
  preferences: {},
  updatedAt: new Date().toISOString(),
});

export async function readFeedback(run: string): Promise<RunFeedback> {
  try {
    return RunFeedbackSchema.parse(JSON.parse(await readFile(feedbackPath(run), "utf8")));
  } catch (error) {
    if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success)
      return { schemaVersion: 1, attempts: {} };
    throw error;
  }
}

/** Writes through a temporary file, so a reader never sees half a file. */
async function writeFeedback(run: string, feedback: RunFeedback) {
  const path = feedbackPath(run);
  await mkdir(join(run, "feedback"), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(RunFeedbackSchema.parse(feedback), null, 2), {
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** Changes one attempt's feedback; runs one at a time per process, so changes do not race. */
let line: Promise<unknown> = Promise.resolve();
function serially<T>(work: () => Promise<T>) {
  const next = line.then(work, work);
  line = next.catch(() => undefined);
  return next;
}

export async function updateAttemptFeedback(
  run: string,
  key: string,
  change: (current: AttemptFeedback) => AttemptFeedback,
) {
  const attempt = attemptKey.parse(key);
  return serially(async () => {
    const feedback = await readFeedback(run);
    const next = AttemptFeedbackSchema.parse({
      ...change(feedback.attempts[attempt] ?? empty()),
      updatedAt: new Date().toISOString(),
    });
    feedback.attempts[attempt] = next;
    await writeFeedback(run, feedback);
    return next;
  });
}

/** The image type `bytes` start with, if it is one an attachment may have. */
export function attachmentType(bytes: Uint8Array): AttachmentType | undefined {
  const starts = (...signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  // A WebP file is a RIFF container whose form type, at byte 8, is WEBP.
  const webp = [0x57, 0x45, 0x42, 0x50].every((byte, index) => bytes[8 + index] === byte);
  if (starts(0x52, 0x49, 0x46, 0x46) && webp) return "image/webp";
  return undefined;
}

/** Adds an image to an attempt's feedback, stored once by its content. */
export async function addAttachment(run: string, key: string, name: string, bytes: Uint8Array) {
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error("The image is larger than 10 MB.");
  const mediaType = attachmentType(bytes);
  if (!mediaType) throw new Error("Attach a PNG, JPEG, WebP or GIF image.");
  const id = `${createHash("sha256").update(bytes).digest("hex")}.${ATTACHMENT_TYPES[mediaType]}`;
  await mkdir(join(run, "feedback", "attachments"), { recursive: true, mode: 0o700 });
  await writeFile(attachmentPath(run, id), bytes, { mode: 0o600 });
  const attachment: Attachment = {
    id,
    name: name.slice(0, 300),
    mediaType,
    addedAt: new Date().toISOString(),
  };
  await updateAttemptFeedback(run, key, (current) => ({
    ...current,
    attachments: [...current.attachments.filter((item) => item.id !== id), attachment],
  }));
  return attachment;
}

/** Removes an image from an attempt's feedback, and its file once no attempt of the run uses it. */
export async function removeAttachment(run: string, key: string, id: string) {
  await updateAttemptFeedback(run, key, (current) => ({
    ...current,
    attachments: current.attachments.filter((item) => item.id !== id),
  }));
  const feedback = await readFeedback(run);
  const used = Object.values(feedback.attempts).some((attempt) =>
    attempt.attachments.some((item) => item.id === id),
  );
  if (!used) await rm(attachmentPath(run, id), { force: true });
}
