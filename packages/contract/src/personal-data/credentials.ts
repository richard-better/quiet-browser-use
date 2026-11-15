import { z } from "zod";

const timestamp = z.number().int().nonnegative();

/** What kind of secret a managed credential is. Values are never part of any schema. */
export const credentialKindSchema = z.enum([
  "email-app-password",
  "google-oauth",
  "google-oauth-client",
  "caldav-password",
  "codex-oauth",
  "integration-oauth",
  "api-key",
  "unknown",
]);

export const credentialEntrySchema = z
  .object({
    /** Stable identifier the usage route accepts; never the secret. */
    id: z.string().min(1).max(300),
    kind: credentialKindSchema,
    label: z.string().min(1).max(300),
    /** The integration the credential belongs to, as shown in the catalog, when known. */
    integration: z.string().max(200).nullable(),
    /** `vault` entries live in the owner's password manager; `deployment` ones are operator keys. */
    storage: z.enum(["vault", "deployment"]),
    /** What the credential lets Quiet do: OAuth scopes, or the hosts the proxy sends it to. */
    grants: z.array(z.string().max(300)).max(50),
    createdAt: timestamp.nullable(),
    updatedAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(),
  })
  .strict();
export const credentialListSchema = z
  .object({ entries: z.array(credentialEntrySchema).max(500) })
  .strict();

export const credentialUsageEventSchema = z
  .object({
    at: timestamp,
    type: z.enum(["stored", "updated", "deleted", "read", "refreshed", "used", "refused"]),
    /** A short description such as `mail sync` or `chatgpt.com POST /backend-api/codex/responses 200`. */
    detail: z.string().max(500),
    /** Which process used the credential, for proxy events. */
    principal: z.string().max(64).nullable(),
  })
  .strict();
export const credentialUsageSchema = z
  .object({
    events: z.array(credentialUsageEventSchema).max(200),
    /** Pass back to continue with older events. */
    nextCursor: z.number().int().positive().nullable(),
  })
  .strict();

export type CredentialKind = z.infer<typeof credentialKindSchema>;
export type CredentialEntry = z.infer<typeof credentialEntrySchema>;
export type CredentialList = z.infer<typeof credentialListSchema>;
export type CredentialUsageEvent = z.infer<typeof credentialUsageEventSchema>;
export type CredentialUsage = z.infer<typeof credentialUsageSchema>;
