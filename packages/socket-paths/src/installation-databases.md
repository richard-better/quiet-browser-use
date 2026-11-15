# Installation database inventory

`installation-databases.ts`, alongside this package's default installation state directory, inventories the local installation's fixed SQLite paths and diagnostic snapshot
allowlist. The snapshot CLI and local gateway/replica composition consume it. Standalone
Runtime and personal-data accept their own state roots; their constructors below remain
owned by their packages. This inventory does not relocate them or change their lifetime.
Paths are relative to `InstallationState.root`, not a hosted filesystem contract.

## Local constructors and recovery boundaries

Source anchors below are repository-relative. No live database was opened for this inventory.
Snapshot inclusion means diagnostic copying only, not supported installation restoration.
All six previously supported snapshot names, ordering and default choices are preserved.
Exclusion is deliberate even when a store is durable or needed for recovery.

| Entry                        | Production constructor and schema owner                                                                                                                            | Authority, bytes, deletion and recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| runtime/runtime              | `packages/runtime/src/local/start.ts` -> `local/store-persistence.ts` -> `LocalRuntimeStore`; `store/schema.ts` and feature schema owners                          | Runtime writes owner/database identity, writer authority, schedules, responsibilities, todos, capabilities, settings, findings, approvals, attachment ownership, thread/message/run projections, sync cursors, deleted thread/output/attachment tombstones and command results. Local SQLite is not encrypted by this adapter. Snapshot includes SQL, not external bytes. Runtime owns erasure and migration; old database backup restore and automatic live-task transfer remain unsupported.                            |
| runtime/replica-publications | `packages/runtime/src/workspace/replicas/publisher.ts`, `RuntimeOwnerReplicaPublisher` / `configuredOwnerReplicaPublisher`                                         | Optional publisher journal: publication_outbox, orphan_chunks, file_fingerprints. Contains queue/cursor/fingerprint state, not the signed remote replica authority. Publisher retries and removes orphan chunks; included as before.                                                                                                                                                                                                                                                                                      |
| runtime/notifications        | `packages/runtime/src/local/start.ts` -> `notifications/outbox.ts`; schema `notifications/outbox-core.ts`                                                          | Optional relay configuration. identity (including secret/cursor), settings, devices (preview keys/tokens), announced, notification_outbox, pairing, deliveries. Runtime outbox owns retry, held delivery and deletion handling. Plain local SQL; excluded as before. Copying Runtime alone does not recover pending notifications.                                                                                                                                                                                        |
| runtime/live-activities      | `packages/runtime/src/notifications/live-activity/config.ts` -> `delivery.ts`, `RuntimeActivityDelivery`                                                           | Optional APNs configuration or personal-data relay. identity, activities, pending, outcomes, retired_cutover_activities; tokens, cursor and retry/terminal state. Delivery owner retires and prunes activities; excluded as before.                                                                                                                                                                                                                                                                                       |
| personal-data/ledger         | `packages/personal-data/src/local/start.ts`, `CredentialLedger`, `GrantStore` and `CanaryAlertStore`                                                               | Credential descriptions/audit events, egress grants and canary alerts share this database. Integration credentials, account links, GitHub state and canary values use VaultCredentials; hosted servers also use hosted-servers.json. Ledger snapshots do not capture that feature state. Personal-data is the writer, separate from Runtime policy preferences. Local SQL is not encrypted by this adapter; actual secret values belong to vault. Existing snapshot inclusion retained, without adding restore semantics. |
| personal-data/calendar-oauth | `packages/personal-data/src/local/start.ts` -> `calendar/google-runtime.ts` and shared OAuth store                                                                 | OAuth flow/account state under the owner instance identity, including plaintext PKCE verifier values in google_oauth_state. Access/refresh tokens and client secrets use VaultCredentials; flow credentials in this SQL remain sensitive. Personal-data disconnect/reconnect owns recovery; existing snapshot inclusion retained, without implying that OAuth data is safe to publish.                                                                                                                                    |
| personal-data/calendar       | `packages/personal-data/src/calendar/local.ts` lazily opens Google DB; `calendar/google-store.ts`                                                                  | Optional Google cache: google_calendar_sync, google_calendar_events, google_calendar_stage. Provider content and sync tokens; personal-data owns account disconnect and resync. Plain SQL cache, included as before.                                                                                                                                                                                                                                                                                                      |
| personal-data/vault          | `packages/personal-data/src/local/vault.ts` -> `packages/vault/src/vault.ts`, `Vault.open` / `openReadOnly`; vault/login-records                                   | **Excluded because it contains credentials. No copying, reading contents, or adding snapshots without owner approval.** Vault owns encrypted secret/login rows and their revisions; master key comes from Keychain or private key file, separately from SQL. Owner unlock/recovery is not Runtime restore. Login-access-levels changes existing login records, adds no DB or migration.                                                                                                                                   |
| device-gateway/gateway       | `apps/local-host/src/installation/owner-paths.ts` -> `packages/device-gateway/src/local/store.ts`, `openDatabase` / `createPrivateDatabase`; `authority/schema.ts` | Gateway owns authority, decisions, operations, challenges, requests, proofs, deliveries, recovery_challenges/envelopes, owner_pairing_grants and request_origins. Private filesystem permissions, recovery envelopes encrypted, not whole-file encryption. Existing diagnostic snapshot retained; owner recovery/transfer requires gateway protocol, not copying SQL.                                                                                                                                                     |
| device-gateway/lock          | `packages/device-gateway/src/local/installation-lock.ts`, `acquireInstallationLock`                                                                                | Ephemeral exclusive transaction beside caller's gateway DB. OS releases on exit. Excluded; never transfer or recover it as authority.                                                                                                                                                                                                                                                                                                                                                                                     |
| replica/replica              | `apps/local-host/src/public/replica-store.ts` -> `packages/device-gateway/src/replica-store/signed-store.ts`, `SignedReplicaDatabase`                              | signed_policies, signed_grants, signed_replicas. Encrypted content plus signed policy, grants and cursors. Replica control owns policy transition, expiry, old-host rejection and erasure. Excluded; content recovery cannot resurrect grants, tasks or erased dataset authority.                                                                                                                                                                                                                                         |

### Runtime journal and byte custody within the Runtime boundary

Pi journal/custody is not a second local database. Runtime's SQL database also hosts
`durable_conversation_journal`, durable_conversations, durable_conversation_deletions,
durable_settled_conversation_deletions and journal-owned state through `conversation/engine/journal.ts` and
`packages/durable-conversation`. `custody/effect-custody.ts` owns durable_effect_custody;
`custody/artifact-schema.ts` owns durable_artifact_ownership, references, deletions,
mutations and reservations. `kernel/approval-authority-schema.ts` owns
durable_approval_grants, durable_policy_authority and durable_policy_preferences.
These records bind effects, approvals and artifact births to conversation/operation identity;
thread projections do not replace their authority. Runtime deletion must retain fences and
reconcile external bytes rather than restoring SQL and resuming work on another host.

Local workspace files, personal Git repository, attachments, tool outputs and artifact bytes
are separate filesystem custody boundaries. Runtime's local storage adapters and
`packages/personal-repository` own their writes and deletion. Git restores content, not
execution/credential authority. Encrypted replica publication is another content recovery
path, not a backup of all installation state. None is added to SQLite snapshots here.

### Optional tool-managed databases

`packages/personal-data/src/calendar/vdirsyncer.ts` opens provider-managed
`<account directory>/status/<pair>/<collection>.items` read-only in `syncedItem` and
`syncedItemFiles`. vdirsyncer writes its status table; it is an optional CalDAV sync boundary,
excluded from snapshots. `calendar/khal.ts`, `KhalReader`, invokes khal, which writes
`calendar/khal/khal.db`; reset removes that derived cache and calendar links. ICS/vdir files
remain separate provider content. Mail's mbsync/notmuch files and indexes are also tool-owned
byte/index state, not additional Bun SQLite constructors or snapshot entries.

## Hosted storage is separate

These constructors adapt a Durable Object's `storage.sql` (or use it directly), with no
local inventory path. All are outside `db:snapshot`. Worker storage and R2 encryption are
platform concerns; application credential encryption remains with vault/retention owners.
Hosted erasure/recovery uses each object's authorization, retained generation and namespace
protocol. A local snapshot is never a hosted backup or a host-transfer mechanism.

| Production constructors / source anchors                                                                                                                                                                     | Store and recovery boundary                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/runtime-cloudflare/src/host/store.ts` (`createCloudflareRuntimeStore`); `host/runtime.ts`; `apps/cloudflare-host/src/runtime/object.ts`                                                            | Runtime schema plus cloudflare_runtime_activation, shared journal/custody/projections and storage hygiene. Wrappers in runtime.ts share this object's SQL, not independent databases. Runtime/custody activation fences precede use.                                                                                                              |
| `packages/runtime-cloudflare/src/custody/object.ts`                                                                                                                                                          | Direct DO SQL: custody, custody_ledger, generations, compute_sessions. Retained term/generation and journal custody are independent of Runtime projections.                                                                                                                                                                                       |
| `packages/runtime-cloudflare/src/compute/installation.ts`; `apps/cloudflare-host/src/compute/bootstrap.ts`                                                                                                   | Compute container identity/session SQL plus compute_bootstrap; process/workspace adapters use passed SQL. Compute owns session retirement/reconciliation; no local file equivalent.                                                                                                                                                               |
| `packages/runtime-cloudflare/src/provisioning/store.ts`; `apps/cloudflare-host/src/provisioning/provisioned-installation.ts`                                                                                 | hosted_provisioning, hosted_provisioning_retired, installation_locator. Provisioning identity and retirement remain separate from Runtime DB.                                                                                                                                                                                                     |
| `apps/cloudflare-host/src/control/installation.ts`, `control/draft.ts`                                                                                                                                       | installation_allocation, hosted_control_draft, hosted_control_retired; hosted allocation/control recovery, not local installation config.                                                                                                                                                                                                         |
| `apps/cloudflare-host/src/model-configuration/object.ts`; `packages/runtime-cloudflare/src/model-configuration/codex-login.ts`, `packages/runtime-cloudflare/src/model-configuration/owner-provider-keys.ts` | model_configuration_bootstrap, model_login_sessions, model_owner_key_metadata. Owner provider/login configuration; model_login_sessions persists sensitive deviceAuthId and userCode flow credentials. Provider credentials are separately delegated to personal-data.                                                                            |
| `apps/cloudflare-host/src/device-gateway/object.ts`                                                                                                                                                          | Gateway authority schema on DO SQL. Same protocol authority, distinct storage adapter and lifecycle from local gateway.                                                                                                                                                                                                                           |
| `apps/cloudflare-host/src/notifications/object.ts`                                                                                                                                                           | Notification schema on DO SQL. Delivery owner and alarms own retry/erasure.                                                                                                                                                                                                                                                                       |
| `packages/personal-data/src/cloudflare/personal-data.ts`, `retention.ts`, `mcp-server.ts`; wrappers `apps/cloudflare-personal-data/src/{personal-data,mcp}.ts`                                               | Personal-data bootstrap and shared feature SQL; retained_vault, mcp_runners, egress_sessions; mcp_host. `retained-vault.ts` owns encrypted vault records/receipts/head and delivery state. Retention authority is separate from runtime; erasure must cover retained vault and runner/egress lifetimes. No credential copying is authorized here. |
| `packages/browser/src/cloudflare/host.ts`                                                                                                                                                                    | Browser owner/session SQL, checkpoint bytes in R2. Browser owner/database/provisioning identity scopes recovery and idle checkpoint.                                                                                                                                                                                                              |
| `apps/account-api/src/durable/account-api-object.ts`                                                                                                                                                         | Drizzle on DO SQL, `database/migrations.ts`: auth/session/account/verification/rate limits, account links/grants/revocations and hosted allocation. Account service authority, not an installation database.                                                                                                                                      |
| `apps/push-relay/src/{account-relay,installation-relay}.ts`                                                                                                                                                  | Direct DO SQL for account usage limits and installation revocation, nonces, receipts, activity sequence and usage state. Relay owns delivery and erasure; independent from Runtime notification outbox.                                                                                                                                           |

`packages/runtime-cloudflare/src/search/compute.ts` adds cloudflare_compute_search to passed
compute SQL. `storage/hygiene.ts` adds cloudflare_storage_hygiene to passed Runtime SQL.
`storage/{bytes,output,stream-bytes}.ts and workspace adapters` use R2 for workspace, attachments,
artifacts, outputs and upload parts/registries. Byte identities, deletion markers and
namespace purge are distinct from SQL cursors; hygiene owns orphan cleanup. Hosted replicas
and personal-data bytes retain their own remote custody protocols.

## Other constructor boundaries

- `apps/mobile/infrastructure/persistence/collection-persistence-native.ts` opens
  quiet-tanstack.sqlite and quiet-client.sqlite using Expo SQLite. Collection cache,
  client command/approval/conversation outboxes and owner replica checkpoints belong to
  each device. They are not installation SQL or snapshot inputs.
- Browser IndexedDB constructors in `packages/client/src/authorization/browser/`
  (device database and browser custody), and `apps/web/src/connection/thread-cache.ts`
  own browser-local authorization custody and derived thread caches. Browser reset and
  installation reset are distinct operations.
- `tools/db-snapshot/{copy,replay-state}.ts` opens a selected allowed source and/or
  scratch snapshots for diagnostics and migration replay. `tools/startup-bench/simulator.ts`
  reads simulator database state. These are readers/scratch writers, not additional stores.
  Tests, fixture constructors, and eval installations are not production stores; existing
  credential-copying eval helpers were not run or expanded by this change.

## Adjacent work, inspected read-only

The `compiled-memory` branch's `store/schema.ts` currently defines migration 22 and
memory_pages, memory_page_fields, memory_page_aliases, memory_page_links, memory_lines,
memory_evidence, memory_series, memory_series_occurrences, memory_census_groups,
memory_senders, memory_observations, memory_rejections, memory_insights,
memory_compile_runs, memory_source_state and memory_queries_done in runtime.sqlite.
These are compiled memory tables, not authored Page publication tables. Evidence and
source-derived text share Runtime erasure ownership; job identifiers/hashes and text-free
rejections have different retention needs. No second DB is added. The design seed mentions
migrations 23-24, but those are not present in the inspected branch; reconcile the final
schema and reset/retention implementation at its own landing, without importing unlanded code
here. Sandbox leases remain in review and are not a dependency of this inventory.
