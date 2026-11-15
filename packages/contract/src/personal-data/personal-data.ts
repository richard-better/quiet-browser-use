import { z } from "zod";
import { t3BuildSchema } from "./t3-build";

/*
 * What personal-data answers the runtime on its `/v1/data/*` routes, beyond the mail, calendar,
 * grant, canary and push shapes declared with their areas.
 */

/** What the synced mailboxes and calendars occupy, from `GET /v1/data/storage`. */
export const personalDataStorageSchema = z
  .object({
    bytes: z.number().int().nonnegative(),
    parts: z.array(
      z.object({ id: z.enum(["email", "calendar"]), bytes: z.number().int().nonnegative() }),
    ),
  })
  .strict();
export type PersonalDataStorage = z.infer<typeof personalDataStorageSchema>;

/**
 * The placeholders the runtime may use through the egress proxy, and the proxy's certificate,
 * from `GET /v1/data/egress/placeholders`.
 */
export const egressPlaceholdersSchema = z
  .object({
    certificate: z.string().min(1),
    placeholders: z.array(
      z.object({
        id: z.string().min(1),
        placeholder: z.string().min(1),
        /**
         * Changes when the credential behind the placeholder is replaced, such as a new API key
         * stored under the same placeholder; absent where the credential has no revisions.
         */
        revision: z.string().min(1).optional(),
      }),
    ),
  })
  .strict();
export type EgressPlaceholders = z.infer<typeof egressPlaceholdersSchema>;

/**
 * What personal-data sees and the runtime cannot, from `GET /v1/data/services`. `credentials` is
 * `waiting` until the stored keys and sign-ins are bound into the egress proxy, which needs the
 * vault, and `failed` when binding them gave up; `mcpRunner` says whether the MCP runner answers.
 * `absent` means not run here.
 */
export const personalDataServicesSchema = z.object({
  credentials: z.enum(["ready", "waiting", "failed", "absent"]),
  mcpRunner: z.enum(["ok", "unreachable", "absent"]),
});
export type PersonalDataServices = z.infer<typeof personalDataServicesSchema>;

export const codexSessionIdSchema = z.string().uuid();
/** A Codex device sign-in the runtime started, from `POST /v1/data/codex/start`. */
export const codexSessionSchema = z
  .object({
    session_id: codexSessionIdSchema,
    user_code: z.string().min(1),
    verification_url: z.string().url(),
    expires_in: z.number().int().positive(),
  })
  .strict();
export type CodexSession = z.infer<typeof codexSessionSchema>;
export const codexSessionStatusSchema = z.enum(["pending", "approved", "error", "expired"]);
export type CodexSessionStatus = z.infer<typeof codexSessionStatusSchema>;
/** Where a Codex sign-in stands, from `GET /v1/data/codex/sessions/:id`. */
export const codexSessionPollSchema = z.object({ status: codexSessionStatusSchema }).strict();
export type CodexSessionPoll = z.infer<typeof codexSessionPollSchema>;
/** Whether Codex is signed in, from `GET /v1/owner/codex/status`. */
export const codexStatusSchema = z
  .object({ connected: z.boolean(), accountId: z.string().min(1).nullable() })
  .strict();
export type CodexStatus = z.infer<typeof codexStatusSchema>;

/**
 * The GitHub repository the owner connected for the personal repository, if any, from
 * `GET /v1/data/github/personal-repository`.
 */
export const githubPersonalRepositorySchema = z.discriminatedUnion("connected", [
  z.strictObject({ connected: z.literal(false) }),
  z.strictObject({
    connected: z.literal(true),
    owner: z.string().min(1),
    name: z.string().min(1),
  }),
]);
export type GithubPersonalRepository = z.infer<typeof githubPersonalRepositorySchema>;

/** The placeholder Runtime pushes to and opens pull requests on project repositories with. */
export const GITHUB_PROJECTS_PLACEHOLDER_ID = "github:project-repositories";

/**
 * The owner's project repositories: those Quiet's GitHub App is installed on besides the
 * personal repository, from `GET /v1/data/github/project-repositories`. Listing them also binds
 * `GITHUB_PROJECTS_PLACEHOLDER_ID` to exactly these.
 */
export const githubProjectRepositoriesSchema = z.strictObject({
  repositories: z.array(
    z.strictObject({
      owner: z.string().min(1),
      name: z.string().min(1),
      /** Whether the installation that reaches it has accepted pull request write access. */
      pullRequests: z.boolean(),
    }),
  ),
  /** Where the owner gives the app pull request access; null while no app is connected. */
  appPermissionsUrl: z.string().nullable(),
});
export type GithubProjectRepositories = z.infer<typeof githubProjectRepositoriesSchema>;

export const integrationConnectionStatusSchema = z.enum([
  "authorizing",
  "connecting",
  "connected",
  "reconnect-required",
  "error",
]);
export type IntegrationConnectionStatus = z.infer<typeof integrationConnectionStatusSchema>;
/*
 * The owner's T3 Code machines (t3-machines.ts), which Quiet's coding feature drives over T3's MCP
 * server. Each is signed in through the integration gateway like a remote MCP integration, but its
 * endpoint is the one the owner enters, and no generic integration tool reaches it.
 */
/** The access levels T3 Code's sign-in page offers, narrowest first. */
export const t3AccessLevelSchema = z.enum([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type T3AccessLevel = z.infer<typeof t3AccessLevelSchema>;
/** A model as Quiet names it to T3 Code: `<provider instance>/<model>`, as T3 lists them. */
export const t3ModelIdSchema = z
  .string()
  .trim()
  .regex(/^[^/\s]+\/\S+$/u, "Name a model as T3 Code lists it: <provider instance>/<model>.")
  .max(256);
/** The default model the owner picks for T3 Code, or null to leave it to T3. */
export const t3DefaultModelInputSchema = z.object({ model: t3ModelIdSchema.nullable() }).strict();
/** What the owner granted on T3's approval page, and when that sign-in lapses. */
export const integrationGrantSchema = z.object({
  level: t3AccessLevelSchema,
  grantedAt: z.number(),
  expiresAt: z.number().nullable(),
});
export type IntegrationGrant = z.infer<typeof integrationGrantSchema>;
/** One remote or hosted integration as personal-data reports it; the gateway holds the tokens. */
export const integrationConnectionStateSchema = z.object({
  id: z.string().min(1),
  status: integrationConnectionStatusSchema,
  error: z.string().optional(),
  /** The endpoint the owner entered, for a connection whose endpoint is theirs to choose. */
  endpoint: z.string().optional(),
  /** The owner's name for a T3 Code machine, when they gave it one. */
  label: z.string().optional(),
  /**
   * A pairing that says it is this T3 Code machine, at another address, waiting for the owner to
   * move the machine there (or to forget the pairing).
   */
  move: z.object({ pairing: z.string(), endpoint: z.string() }).optional(),
  /** What the endpoint granted, once a sign-in completed. */
  grant: integrationGrantSchema.optional(),
  /** The T3 Code build the endpoint runs, as Quiet last read it. */
  build: t3BuildSchema.optional(),
  /**
   * For T3 Code, the model the owner picked for Quiet to launch with when T3 has no default of
   * its own for the project, named as `t3ModelIdSchema` names one.
   */
  defaultModel: z.string().optional(),
  /**
   * For T3 Code, the folder on the machine Quiet clones GitHub repositories under, as
   * `<root>/<owner>/<name>` (t3-projects.ts); none is cloned there without one.
   */
  cloneRoot: z.string().optional(),
});
export type IntegrationConnectionState = z.infer<typeof integrationConnectionStateSchema>;
/**
 * The owner's T3 Code machines, from Runtime's `GET /v1/coding/t3`, each with the models T3 lists
 * there where Runtime could read them from a supported build: what the owner picks its default
 * model from. Runtime answers 404 where it cannot reach T3 Code at all.
 */
export const t3CodeMachinesSchema = z.object({
  machines: z.array(
    z.object({
      connection: integrationConnectionStateSchema,
      models: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
    }),
  ),
});
export type T3CodeMachines = z.infer<typeof t3CodeMachinesSchema>;
/** Every integration's connection state, from `GET /v1/data/integrations/connections`. */
export const integrationConnectionStatesSchema = z.object({
  connections: z.array(integrationConnectionStateSchema),
});
