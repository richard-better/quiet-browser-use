import { z } from "zod";

/**
 * A portable copy of an installation's workspace and owner settings, for moving between a local
 * Quiet and Quiet on Cloudflare. Paths are relative to the workspace root: the personal repository
 * (with its `.git`) at the root and the owner's files under `files/`, on every host. Secrets,
 * conversations and schedules stay behind; keys and sign-ins are added again on the new host.
 */
export const QUIET_WORKSPACE_ARCHIVE_FORMAT = "quiet-workspace-archive" as const;

/** The largest archive an installation accepts, above Quiet on Cloudflare's workspace limit. */
export const QUIET_WORKSPACE_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

/** Upload chunk size, well under the device gateway's 2 MiB request body limit. */
export const QUIET_WORKSPACE_ARCHIVE_CHUNK_BYTES = 1024 * 1024;

const archivePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Archive paths are relative and normalized.",
  );

export const quietWorkspaceArchiveFileSchema = z.strictObject({
  path: archivePathSchema,
  executable: z.boolean(),
  /** Base64 file content. */
  data: z.string(),
});

export const quietWorkspaceArchiveSchema = z.strictObject({
  format: z.literal(QUIET_WORKSPACE_ARCHIVE_FORMAT),
  version: z.literal(1),
  exportedAt: z.number().int().nonnegative(),
  /** Owner settings by capability id, such as `settings:agent`. */
  settings: z.record(z.string().regex(/^settings:[a-z0-9:./_-]+$/u), z.json()),
  workspace: z.strictObject({
    /** Empty directories; directories holding files are implied by their paths. */
    directories: z.array(archivePathSchema),
    files: z.array(quietWorkspaceArchiveFileSchema),
  }),
});
export type QuietWorkspaceArchive = z.infer<typeof quietWorkspaceArchiveSchema>;

export const quietWorkspaceArchiveUploadSchema = z.strictObject({
  size: z.number().int().positive().max(QUIET_WORKSPACE_ARCHIVE_MAX_BYTES),
  /** Hex SHA-256 of the whole archive, checked before anything is replaced. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const quietWorkspaceArchiveUploadStartedSchema = z.strictObject({ uploadId: z.uuid() });

export const quietWorkspaceArchiveImportResultSchema = z.strictObject({
  files: z.number().int().nonnegative(),
  settings: z.strictObject({
    applied: z.array(z.string()),
    /** Settings this installation refused, such as a model whose provider is not connected yet. */
    skipped: z.array(z.strictObject({ id: z.string(), reason: z.string() })),
  }),
});
export type QuietWorkspaceArchiveImportResult = z.infer<
  typeof quietWorkspaceArchiveImportResultSchema
>;
