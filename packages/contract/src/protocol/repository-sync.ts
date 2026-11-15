import { z } from "zod";

/** The capability id under which the runtime publishes the personal repository sync status. */
export const QUIET_REPOSITORY_SYNC_STATUS_ID = "runtime:repository-sync" as const;

export const repositorySyncStateSchema = z.enum([
  "disconnected",
  "idle",
  "syncing",
  "resolving",
  "awaiting-owner",
  "needs-owner-choice",
  "error",
]);
export type RepositorySyncState = z.infer<typeof repositorySyncStateSchema>;

export const repositorySyncStatusSchema = z.strictObject({
  state: repositorySyncStateSchema,
  remote: z.strictObject({ owner: z.string(), name: z.string() }).nullable(),
  lastSyncedAt: z.number().nullable(),
  lastError: z.string().nullable(),
  resolverThreadId: z.string().nullable(),
});
export type RepositorySyncStatus = z.infer<typeof repositorySyncStatusSchema>;

/**
 * The `lastError` of a sync GitHub no longer authorizes: the app was removed, the repository left
 * its installation, or its key was revoked. Only connecting again helps, so clients offer that.
 */
export const REPOSITORY_SYNC_RECONNECT = "Reconnect GitHub.";
