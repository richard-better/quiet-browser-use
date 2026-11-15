import { z } from "zod";
import { BROWSER_ARTIFACT_MAX_BYTES } from "@quietlabs/browser-contract";

export const browserArtifactKindSchema = z.enum(["download", "recording", "network-log"]);

/** Trusted producer metadata binds cached bytes to their owned artifact and credential policy. */
export const browserArtifactTransferSchema = z.strictObject({
  version: z.literal(2),
  data: z.base64(),
  artifact: z.strictObject({
    id: z.uuid(),
    kind: browserArtifactKindSchema,
    size: z.number().int().nonnegative().max(BROWSER_ARTIFACT_MAX_BYTES),
  }),
  evidenceRevoked: z.boolean(),
});
