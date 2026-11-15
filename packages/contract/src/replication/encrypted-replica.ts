import { z } from "zod";
import { quietReplicaDatasetSchema } from "./replication";

const opaqueId = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveDecimal = z.string().regex(/^[1-9][0-9]*$/u);
const ciphertextHex = z.string().regex(/^[a-f0-9]+$/u);

/** The encrypted optional-replica protocol is deliberately separate from scoped JSON replication. */
export const QUIET_ENCRYPTED_REPLICA_PROTOCOL = 1 as const;

/** Conversation scopes replicate as snapshots; workspace files as manifests and chunks. */
export const quietEncryptedReplicaDatasetSchema = z.enum([
  ...quietReplicaDatasetSchema.options,
  "file-manifest",
  "file-chunk",
]);
export type QuietEncryptedReplicaDataset = z.infer<typeof quietEncryptedReplicaDatasetSchema>;

export const quietEncryptedReplicaScopeSchema = z
  .object({
    installationId: z.string().trim().min(1).max(512),
    dataset: quietEncryptedReplicaDatasetSchema,
    ownerId: z.string().trim().min(1).max(512),
    scopeId: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export type QuietEncryptedReplicaScope = z.infer<typeof quietEncryptedReplicaScopeSchema>;

export const quietEncryptedReplicaVectorSchema = z
  .object({
    datasetEpochTag: opaqueId,
    position: positiveDecimal,
    writerEpoch: positiveDecimal,
  })
  .strict();
export type QuietEncryptedReplicaVector = z.infer<typeof quietEncryptedReplicaVectorSchema>;

export const quietEncryptedReplicaCiphertextSchema = z
  .object({
    nonce: z.string().regex(/^[a-f0-9]{48}$/u),
    text: ciphertextHex,
  })
  .strict();

export const quietEncryptedReplicaObjectReferenceSchema = z
  .object({
    byteLength: z.number().int().positive().max(10_000_000),
    ciphertextDigest: opaqueId,
    kind: z.enum(["record", "tombstone"]),
    objectId: opaqueId,
  })
  .strict();

export const quietEncryptedReplicaManifestPayloadSchema = z
  .object({
    coverage: z.enum(["partial", "authoritative"]),
    datasetEpochTag: opaqueId,
    generation: positiveDecimal,
    keyVersion: z.number().int().positive().max(1_000_000),
    objects: z.array(quietEncryptedReplicaObjectReferenceSchema).max(2_000),
    protocol: z.literal(QUIET_ENCRYPTED_REPLICA_PROTOCOL),
    scopeTag: opaqueId,
    vector: quietEncryptedReplicaVectorSchema,
  })
  .strict();

export const quietEncryptedReplicaEnvelopeSchema = z
  .object({
    byteLength: z.number().int().positive().max(10_000_000),
    ciphertext: quietEncryptedReplicaCiphertextSchema,
    ciphertextDigest: opaqueId,
    generation: positiveDecimal,
    keyVersion: z.number().int().positive().max(1_000_000),
    kind: z.enum(["manifest", "record", "tombstone"]),
    objectId: opaqueId,
    ownerTag: opaqueId,
    protocol: z.literal(QUIET_ENCRYPTED_REPLICA_PROTOCOL),
    scopeTag: opaqueId,
    vector: quietEncryptedReplicaVectorSchema,
  })
  .strict();
export type QuietEncryptedReplicaEnvelope = z.infer<typeof quietEncryptedReplicaEnvelopeSchema>;

export const quietEncryptedReplicaUploadBatchSchema = z
  .object({
    generation: positiveDecimal,
    manifest: quietEncryptedReplicaEnvelopeSchema,
    objects: z.array(quietEncryptedReplicaEnvelopeSchema).max(2_000),
    ownerTag: opaqueId,
    protocol: z.literal(QUIET_ENCRYPTED_REPLICA_PROTOCOL),
    scopeTag: opaqueId,
    totalBytes: z.number().int().positive().max(20_000_000),
    uploadId: opaqueId,
  })
  .strict()
  .superRefine((batch, context) => {
    if (batch.manifest.kind !== "manifest") {
      context.addIssue({
        code: "custom",
        path: ["manifest", "kind"],
        message: "Expected manifest.",
      });
    }
    if (batch.manifest.generation !== batch.generation) {
      context.addIssue({
        code: "custom",
        path: ["manifest", "generation"],
        message: "Manifest generation does not match the batch.",
      });
    }
    if (batch.manifest.ownerTag !== batch.ownerTag || batch.manifest.scopeTag !== batch.scopeTag) {
      context.addIssue({
        code: "custom",
        path: ["manifest"],
        message: "Manifest scope does not match the batch.",
      });
    }
    for (const [index, object] of batch.objects.entries()) {
      if (object.kind === "manifest") {
        context.addIssue({
          code: "custom",
          path: ["objects", index, "kind"],
          message: "Object batches cannot contain another manifest.",
        });
      }
      if (object.generation !== batch.generation) {
        context.addIssue({
          code: "custom",
          path: ["objects", index, "generation"],
          message: "Object generation does not match the batch.",
        });
      }
      if (object.ownerTag !== batch.ownerTag || object.scopeTag !== batch.scopeTag) {
        context.addIssue({
          code: "custom",
          path: ["objects", index],
          message: "Object scope does not match the batch.",
        });
      }
    }
  });
export type QuietEncryptedReplicaUploadBatch = z.infer<
  typeof quietEncryptedReplicaUploadBatchSchema
>;

export const quietSignedReplicaBatchSchema = z
  .object({
    batch: quietEncryptedReplicaUploadBatchSchema,
    signature: z.string().min(1).max(65_536),
  })
  .strict();

export const quietEncryptedReplicaUploadResultSchema = z
  .object({
    generation: positiveDecimal.optional(),
    status: z.enum([
      "accepted",
      "already-present",
      "conflict",
      "quota-exceeded",
      "revoked",
      "unavailable",
    ]),
  })
  .strict();
export type QuietEncryptedReplicaUploadResult = z.infer<
  typeof quietEncryptedReplicaUploadResultSchema
>;

export const quietEncryptedReplicaDownloadSchema = z
  .object({
    batch: quietEncryptedReplicaUploadBatchSchema.nullable(),
    status: z.enum(["available", "not-found", "revoked", "unavailable"]),
  })
  .strict();
export type QuietEncryptedReplicaDownload = z.infer<typeof quietEncryptedReplicaDownloadSchema>;
