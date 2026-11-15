import { z } from "zod";
import { identifierSchema, timestampSchema } from "../shared/fields";

/** The logical directory where the Runtime exposes owner files to clients and the agent. */
export const QUIET_FILES_ROOT = "/workspace/files";
/**
 * The largest request body or socket frame the device gateway relays to the Runtime: a 20 MiB
 * attachment upload, or one encoded as base64 in a frame.
 */
export const QUIET_RELAYED_BODY_MAX_BYTES = 32 * 1024 * 1024;
export const quietAttachmentSchema = z.object({
  id: identifierSchema,
  name: z.string().min(1).max(1_000),
  mediaType: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: timestampSchema,
});
export type QuietAttachment = z.infer<typeof quietAttachmentSchema>;
