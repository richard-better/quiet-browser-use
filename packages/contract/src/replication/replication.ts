import { z } from "zod";

const identifier = z.string().trim().min(1).max(512);
const position = z.string().regex(/^(0|[1-9][0-9]*)$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveInteger = z.string().regex(/^[1-9][0-9]*$/u);

export const QUIET_SCOPED_REPLICATION_PROTOCOL = 2 as const;

export const quietOwnerBindingSchema = z
  .object({
    datasetEpoch: identifier,
    ownerId: identifier,
    schemaVersion: z.number().int().positive(),
    stateRoot: identifier,
  })
  .strict();
export type QuietOwnerBinding = z.infer<typeof quietOwnerBindingSchema>;

export const quietWriterAuthoritySchema = z
  .object({
    instanceId: identifier,
    leaseExpiresAt: z.number().int().nonnegative(),
    ownerId: identifier,
    stateRoot: identifier,
    writerEpoch: positiveInteger,
  })
  .strict();
export type QuietWriterAuthority = z.infer<typeof quietWriterAuthoritySchema>;

export const quietReplicationLimitsSchema = z
  .object({
    maxBytes: z.number().int().positive().max(10_000_000),
    maxRecords: z.number().int().positive().max(2_000),
  })
  .strict();

export const quietReplicaDatasetSchema = z.enum([
  "thread-catalog",
  "thread-detail",
  "thread-history",
]);

export const quietReplicationCapabilitiesSchema = z
  .object({
    datasets: z.array(quietReplicaDatasetSchema).max(8),
    features: z
      .array(
        z.enum([
          "bounded-bootstrap",
          "bounded-delta",
          "keyset-history",
          "payload-bound-receipts",
          "resumable-run-streams",
        ]),
      )
      .max(16),
    limits: quietReplicationLimitsSchema,
    owner: quietOwnerBindingSchema,
    protocol: z.literal(QUIET_SCOPED_REPLICATION_PROTOCOL),
  })
  .strict();

const quietCommandReceiptFields = {
  commandId: identifier,
  error: z.string().max(2_000).optional(),
  payloadDigest: digest,
  position: position,
  result: z.json().optional(),
  status: z.enum(["accepted", "rejected"]),
};
export const quietCommandReceiptSchema = z.object(quietCommandReceiptFields).strict();
export const quietClientCommandReceiptSchema = z.object(quietCommandReceiptFields);
export type QuietCommandReceipt = z.infer<typeof quietCommandReceiptSchema>;
