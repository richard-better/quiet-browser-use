import { BrowserArtifactPolicy } from "./artifact-policy";
import { browserArtifactTransferSchema } from "../service/artifact-transfer";
import { registersBrowserCredential } from "../service/credential-operation";
import { Buffer } from "node:buffer";
import { CloudflareSqlDatabase, type CloudflareSqlStorage } from "@quietlabs/cloudflare/sql";
import { z } from "zod";
import { browserRunAdmittedSchema } from "@quietlabs/browser-contract";
import {
  browserContainerPort,
  browserProfileListSchema,
  browserProfileMaxBytes,
  browserVaultOrigin,
  type BrowserContainerEnvironment,
} from "./contract";
import {
  ownerSchema,
  type CloudflareBrowserDeployment,
  type CloudflareBrowserOwner,
} from "./deployment";

/** The native Durable Object Container API the browser host uses. */
export interface CloudflareBrowserContainer {
  readonly running: boolean;
  start(options: { enableInternet: boolean; env: Record<string, string> }): void;
  destroy(reason?: string): Promise<void>;
  getTcpPort(port: number): {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
  setInactivityTimeout(durationMs: number): Promise<void>;
  /** Settles when the Container stops; while pending it keeps the Durable Object loaded. */
  monitor(): Promise<void>;
  interceptOutboundHttp(
    address: string,
    binding: { fetch(request: Request): Promise<Response> },
  ): Promise<void>;
}
interface BrowserBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array): Promise<{ key: string } | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: {
    prefix: string;
    limit: number;
  }): Promise<{ objects: { key: string }[]; truncated: boolean }>;
}
export interface CloudflareBrowserEnvironment {
  BROWSER: { idFromName(name: string): { toString(): string } };
  OUTPUT_BUCKET: BrowserBucket;
  /** How long the browser may sit without requests before its Container stops. */
  BROWSER_IDLE_SECONDS?: string;
}
interface CloudflareBrowserState {
  id: { toString(): string };
  storage: CloudflareSqlStorage & {
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll(): Promise<void>;
  };
  /** Absent where the deployment binds no Container; only starting a browser needs it. */
  container?: CloudflareBrowserContainer;
  waitUntil(operation: Promise<unknown>): void;
}
export const cloudflareBrowserName = (owner: CloudflareBrowserOwner) =>
  JSON.stringify([owner.ownerId, owner.databaseID]);

/** Requests that only read a run's state; they do not count as activity. */
const OBSERVATIONS = new Set(["lookup", "live-tabs", "handoffs"]);
/** Idle Containers stop after this long unless the install sets `BROWSER_IDLE_SECONDS`. */
const DEFAULT_IDLE_MS = 10 * 60_000;
/**
 * A Container runs only while its Durable Object stays loaded, and a pending `monitor()` keeps
 * it loaded for at most 15 minutes. The idle stop must come before that, so a longer
 * `BROWSER_IDLE_SECONDS` is capped; every request renews the hold when it is a minute old.
 */
const MAX_IDLE_MS = 13 * 60_000;
const HOLD_RENEWAL_MS = 60_000;
/** A signed-in profile nobody used for this long is deleted instead of restored. */
const BROWSER_PROFILE_TTL_MS = 30 * 24 * 60 * 60_000;
const START_DEADLINE_MS = 120_000;
const MAX_REQUEST_BYTES = 36_000_000;

const runAdmission = z.object({ sessionId: z.string().min(1), runId: z.string().min(1) });
const runSession = z.object({ sessionId: z.string().min(1) }).passthrough();
const handoffSchema = z.object({ tab: z.string(), generation: z.number().int().nonnegative() });
const liveTabsSchema = z.object({
  tabs: z.array(
    z.object({
      id: z.string(),
      control: z.string(),
      generation: z.number().int().nonnegative(),
    }),
  ),
});
const artifactsSchema = z.object({ artifacts: z.array(z.object({ id: z.uuid() })).optional() });
const savedSchema = z.object({
  owner_id: z.string(),
  database_id: z.string(),
  provisioning_id: z.uuid(),
  secret: z.instanceof(Uint8Array),
});
const bootSchema = z.object({
  generation: z.number().int().nonnegative(),
  token: z.string().nullable(),
  stopped: z.enum(["running", "idle", "lost", "erased"]),
});
const runRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  boot: z.number().int(),
  lost: z.enum(["stopped-idle", "restarted"]).nullable(),
});

type BrowserReply = z.infer<ReturnType<typeof z.json>>;
type BrowserTab = { tab: string; control: string; generation: number };
function json(status: number, value: BrowserReply) {
  return Response.json(value, { status });
}
const unavailable = (lost?: { browser: string; tabs: BrowserTab[] }) =>
  json(404, { error: "Run unavailable.", ...lost });

/**
 * The owner's browser: Quiet's browser service in this Durable Object's private Container.
 * Only Runtime reaches it, through `connectCloudflareBrowser`, and only with the custody
 * generation it currently holds. The object keeps which Runtime session owns each browser run
 * and the control generation of each tab it saw, so a Runtime that reconnects is told whether
 * its run survived or the browser behind it was replaced. Account profiles and downloads are
 * checkpointed to R2 under this owner's key; an idle browser checkpoints and stops.
 */
export class CloudflareBrowserHost {
  private readonly database: CloudflareSqlDatabase;
  private readonly artifacts: BrowserArtifactPolicy;
  private booting?: Promise<{ generation: number; token: string }>;
  /** The idle stop under way; a request or boot that comes meanwhile waits for it to finish. */
  private stopping?: Promise<void>;
  private checkpoints: Promise<void> = Promise.resolve();
  private active = 0;
  /** Requests in flight that do work; watching the run's state does not hold off the idle stop. */
  private working = 0;
  private erasing = false;
  private readonly idleMs: number;
  /** This instance applied its inactivity timeout to the running Container. */
  private timeoutSet = false;
  /** When this instance last started a `monitor()` on the Container. */
  private heldAt?: number;

  constructor(
    private readonly state: CloudflareBrowserState,
    private readonly env: CloudflareBrowserEnvironment,
    private readonly deployment: CloudflareBrowserDeployment,
  ) {
    this.idleMs = Math.min(
      env.BROWSER_IDLE_SECONDS
        ? z.coerce.number().int().min(10).max(86_400).parse(env.BROWSER_IDLE_SECONDS) * 1000
        : DEFAULT_IDLE_MS,
      MAX_IDLE_MS,
    );
    this.database = new CloudflareSqlDatabase(state.storage);
    this.database
      .exec(`CREATE TABLE IF NOT EXISTS browser_owner(id INTEGER PRIMARY KEY CHECK(id=1), owner_id TEXT NOT NULL, database_id TEXT NOT NULL, provisioning_id TEXT NOT NULL, secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_boot(id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL, token TEXT, stopped TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_runs(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, boot INTEGER NOT NULL, finished INTEGER NOT NULL, lost TEXT);
      CREATE TABLE IF NOT EXISTS browser_tabs(run TEXT NOT NULL, tab TEXT NOT NULL, control TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(run, tab));
      CREATE TABLE IF NOT EXISTS browser_profiles(name TEXT PRIMARY KEY, boot INTEGER NOT NULL, revision INTEGER NOT NULL, used_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_artifacts(run TEXT NOT NULL, artifact TEXT NOT NULL, PRIMARY KEY(run, artifact));`);
    this.artifacts = new BrowserArtifactPolicy(this.database);
  }

  private saved() {
    const row = this.database
      .query("SELECT owner_id,database_id,provisioning_id,secret FROM browser_owner WHERE id=1")
      .get();
    return row ? savedSchema.parse(row) : null;
  }

  private boot() {
    const row = this.database
      .query("SELECT generation,token,stopped FROM browser_boot WHERE id=1")
      .get();
    return row ? bootSchema.parse(row) : { generation: 0, token: null, stopped: "lost" as const };
  }

  private async provisioning(owner: CloudflareBrowserOwner, id: string) {
    const record = await this.deployment.allocation(id);
    if (
      record.id !== id ||
      record.ownerId !== owner.ownerId ||
      record.databaseID !== owner.databaseID
    )
      throw new Error("Browser provisioning belongs to another owner database.");
    if (record.status !== "active") throw new Error("Browser provisioning is not active.");
    return record;
  }

  /** Seals this object to one owner and allocation; the first Runtime request calls it. */
  async bootstrap(input: CloudflareBrowserOwner, provisioningId: string) {
    const owner = ownerSchema.parse(input);
    const id = z.uuid().parse(provisioningId);
    if (
      this.env.BROWSER.idFromName(cloudflareBrowserName(owner)).toString() !==
      this.state.id.toString()
    )
      throw new Error("Browser provisioning belongs to another Durable Object.");
    if (this.erasing) throw new Error("Browser is being erased.");
    await this.provisioning(owner, id);
    const secret = crypto.getRandomValues(new Uint8Array(32));
    this.database.transaction(() => {
      const previous = this.saved();
      if (
        previous &&
        (previous.owner_id !== owner.ownerId ||
          previous.database_id !== owner.databaseID ||
          previous.provisioning_id !== id)
      )
        throw new Error("Browser is already provisioned for another allocation.");
      if (!previous)
        this.database.run("INSERT INTO browser_owner VALUES(1,?,?,?,?)", [
          owner.ownerId,
          owner.databaseID,
          id,
          secret,
        ]);
    })();
  }

  /** Only the Runtime holding the owner's current custody generation drives the browser. */
  private async authorize(request: Request) {
    const saved = this.saved();
    if (!saved) throw new BrowserRefusal(409, "Browser has not been provisioned.");
    const owner = { ownerId: saved.owner_id, databaseID: saved.database_id };
    const record = await this.provisioning(owner, saved.provisioning_id);
    const presented = /^Bearer ([0-9a-f-]{36})$/u.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    const generation = await this.deployment.writerGeneration(owner);
    if (!presented || generation !== presented)
      throw new BrowserRefusal(409, "Browser writer authority is stale.");
    // Logins come only from private personal data, and only when this allocation has one.
    const credentials: BrowserContainerEnvironment["QUIET_BROWSER_CREDENTIALS"] = record.vault
      ? "vault"
      : "none";
    return { saved, credentials };
  }

  private machine() {
    if (!this.state.container) throw new Error("Browser Durable Object has no Container binding.");
    return this.state.container;
  }

  private port() {
    return this.machine().getTcpPort(browserContainerPort);
  }

  /**
   * Keeps the running Container for this instance. Cloudflare stops a Container shortly after its
   * Durable Object becomes inactive unless that instance set an inactivity timeout, and a
   * reloaded instance starts without one; the pending `monitor()` stops the object being evicted
   * while the owner waits on an approval or reads a page.
   */
  private async hold() {
    const container = this.state.container;
    if (!container?.running) return;
    if (!this.timeoutSet) {
      await container.setInactivityTimeout(this.idleMs * 2);
      this.timeoutSet = true;
    }
    if (this.heldAt === undefined || Date.now() - this.heldAt >= HOLD_RENEWAL_MS) {
      this.heldAt = Date.now();
      // A Container that stops or is destroyed settles it, with an error unless it exited cleanly.
      container.monitor().catch(() => {});
    }
  }

  private async container(
    path: string,
    token: string,
    init: { method?: string; body?: string | Uint8Array<ArrayBuffer>; signal?: AbortSignal } = {},
  ) {
    return this.port().fetch(new URL(path, "http://browser.container").href, {
      method: init.method ?? "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init.body,
      signal: init.signal,
    });
  }

  /**
   * The running boot, starting a new Container when the last one stopped or was lost. A new boot
   * marks the old boot's unfinished runs lost and restores checkpointed account profiles first.
   */
  private ensureBoot(
    saved: z.infer<typeof savedSchema>,
    credentials: BrowserContainerEnvironment["QUIET_BROWSER_CREDENTIALS"],
  ): Promise<{ generation: number; token: string }> {
    return (this.booting ??= (async () => {
      await this.stopping?.catch(() => {});
      const current = this.boot();
      if (current.stopped === "running" && current.token && this.machine().running) {
        const health = await this.port()
          .fetch("http://browser.container/healthz")
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null);
        if (
          z.object({ boot: z.string() }).safeParse(health).data?.boot === String(current.generation)
        )
          return { generation: current.generation, token: current.token };
      }
      if (this.machine().running) await this.machine().destroy("Replace lost browser");
      const generation = current.generation + 1;
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      this.database.transaction(() => {
        this.database.run(
          "UPDATE browser_runs SET lost=? WHERE boot<? AND finished=0 AND lost IS NULL",
          [current.stopped === "idle" ? "stopped-idle" : "restarted", generation],
        );
        this.database.run(
          "INSERT INTO browser_boot VALUES(1,?,NULL,'lost') ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,token=NULL,stopped='lost'",
          [generation],
        );
      })();
      await this.machine().interceptOutboundHttp(
        new URL(browserVaultOrigin).hostname,
        this.deployment.vault({
          ownerId: saved.owner_id,
          databaseID: saved.database_id,
          provisioningId: saved.provisioning_id,
          token,
        }),
      );
      const environment: BrowserContainerEnvironment = {
        QUIET_BROWSER_TOKEN: token,
        QUIET_BROWSER_BOOT: String(generation),
        QUIET_BROWSER_CREDENTIALS: credentials,
      };
      this.machine().start({ enableInternet: true, env: environment });
      this.timeoutSet = false;
      this.heldAt = undefined;
      await this.hold();
      const deadline = Date.now() + START_DEADLINE_MS;
      for (;;) {
        const health = await this.port()
          .fetch("http://browser.container/healthz")
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => null);
        if (z.object({ boot: z.literal(String(generation)) }).safeParse(health).success) break;
        if (Date.now() > deadline) throw new Error("Browser Container did not start.");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await this.restoreProfiles(saved, token, generation);
      this.database.run("UPDATE browser_boot SET token=?,stopped='running' WHERE id=1", [token]);
      // Whatever request started it, a running Container stops once it is idle.
      await this.state.storage.setAlarm(Date.now() + this.idleMs);
      return { generation, token };
    })().finally(() => {
      this.booting = undefined;
    }));
  }

  private async key(saved: z.infer<typeof savedSchema>) {
    return crypto.subtle.importKey("raw", saved.secret, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  private async seal(
    saved: z.infer<typeof savedSchema>,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
        await this.key(saved),
        bytes,
      ),
    );
    const object = new Uint8Array(iv.byteLength + sealed.byteLength);
    object.set(iv);
    object.set(sealed, iv.byteLength);
    return object;
  }

  private async open(saved: z.infer<typeof savedSchema>, name: string, object: ArrayBuffer) {
    const bytes = new Uint8Array(object);
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.subarray(0, 12),
          additionalData: new TextEncoder().encode(name),
        },
        await this.key(saved),
        bytes.subarray(12),
      ),
    );
  }

  private prefix(saved: z.infer<typeof savedSchema>) {
    return this.deployment.storagePrefix({
      ownerId: saved.owner_id,
      databaseID: saved.database_id,
    });
  }

  /** Restores every checkpointed profile still in use; an expired one is deleted instead. */
  private async restoreProfiles(
    saved: z.infer<typeof savedSchema>,
    token: string,
    generation: number,
  ) {
    const profiles = z
      .array(z.object({ name: z.string(), used_at: z.number().int() }))
      .parse(this.database.query("SELECT name,used_at FROM browser_profiles ORDER BY name").all());
    for (const profile of profiles) {
      const key = `${this.prefix(saved)}profiles/${profile.name}`;
      if (Date.now() - profile.used_at > BROWSER_PROFILE_TTL_MS) {
        await this.env.OUTPUT_BUCKET.delete(key);
        this.database.run("DELETE FROM browser_profiles WHERE name=?", [profile.name]);
        continue;
      }
      const object = await this.env.OUTPUT_BUCKET.get(key);
      if (!object) {
        this.database.run("DELETE FROM browser_profiles WHERE name=?", [profile.name]);
        continue;
      }
      const bytes = await this.open(saved, `profiles/${profile.name}`, await object.arrayBuffer());
      const restored = await this.container(`/quiet/profiles/${profile.name}`, token, {
        method: "PUT",
        body: bytes,
      });
      if (!restored.ok) throw new Error("Browser profile could not be restored.");
      this.database.run("UPDATE browser_profiles SET boot=?,revision=0 WHERE name=?", [
        generation,
        profile.name,
      ]);
    }
  }

  /** Copies every account profile whose Chromium exited since its last checkpoint to R2. */
  private checkpoint(
    saved: z.infer<typeof savedSchema>,
    boot: { generation: number; token: string },
  ) {
    const next = this.checkpoints.then(() => this.checkpointProfiles(saved, boot));
    this.checkpoints = next.catch(() => {});
    return next;
  }

  private async checkpointProfiles(
    saved: z.infer<typeof savedSchema>,
    boot: { generation: number; token: string },
  ) {
    const listed = await this.container("/quiet/profiles", boot.token, { method: "GET" });
    if (!listed.ok) throw new Error("Browser profiles could not be listed.");
    const recorded = new Map(
      z
        .array(z.object({ name: z.string(), boot: z.number().int(), revision: z.number().int() }))
        .parse(this.database.query("SELECT name,boot,revision FROM browser_profiles").all())
        .map((row) => [row.name, row] as const),
    );
    for (const profile of browserProfileListSchema.parse(await listed.json()).profiles) {
      const previous = recorded.get(profile.name);
      if (previous && previous.boot === boot.generation && previous.revision >= profile.revision)
        continue;
      const exported = await this.container(`/quiet/profiles/${profile.name}`, boot.token, {
        method: "GET",
      });
      // A profile whose Chromium runs again keeps its last checkpoint until it stops.
      if (exported.status === 409 || exported.status === 404) continue;
      if (!exported.ok) throw new Error("Browser profile could not be exported.");
      const revision = z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(exported.headers.get("x-quiet-profile-revision"));
      const bytes = new Uint8Array(await exported.arrayBuffer());
      if (bytes.byteLength > browserProfileMaxBytes)
        throw new Error("Browser profile is too large.");
      await this.env.OUTPUT_BUCKET.put(
        `${this.prefix(saved)}profiles/${profile.name}`,
        await this.seal(saved, `profiles/${profile.name}`, bytes),
      );
      this.database.run(
        "INSERT INTO browser_profiles VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET boot=excluded.boot,revision=excluded.revision,used_at=excluded.used_at",
        [profile.name, boot.generation, revision, Date.now()],
      );
    }
  }

  private async keepArtifacts(
    saved: z.infer<typeof savedSchema>,
    token: string,
    run: string,
    sessionId: string,
    artifacts: { id: string }[],
  ) {
    for (const { id } of artifacts) {
      if (this.artifacts.state(run).discarded) return;
      if (
        this.database
          .query("SELECT 1 FROM browser_artifacts WHERE run=? AND artifact=?")
          .get(run, id) &&
        this.artifacts.kind(run, id) !== undefined
      )
        continue;
      const response = await this.container(`/runs/${run}/artifacts/${id}`, token, {
        body: JSON.stringify({ sessionId }),
      });
      if (!response.ok) continue;
      const transfer = browserArtifactTransferSchema.parse(await response.json());
      const bytes = Buffer.from(transfer.data, "base64");
      this.acceptArtifact(run, id, transfer, bytes.length);
      if (!this.artifacts.allows(run, id)) continue;
      const name = `artifacts/${run}/${id}`;
      const key = `${this.prefix(saved)}${name}`;
      const sealed = await this.seal(saved, name, bytes);
      if (!this.artifacts.allows(run, id)) continue;
      await this.env.OUTPUT_BUCKET.put(key, sealed);
      if (!this.artifacts.allows(run, id)) {
        await this.env.OUTPUT_BUCKET.delete(key).catch(() => {});
        continue;
      }
      this.database.run("INSERT OR IGNORE INTO browser_artifacts VALUES(?,?)", [run, id]);
    }
  }

  private async discardRun(
    saved: z.infer<typeof savedSchema>,
    run: z.infer<typeof runRowSchema>,
    body: string,
    signal: AbortSignal,
  ) {
    this.artifacts.discard(run.id);
    const boot = this.boot();
    if (this.surviving(run) && this.state.container?.running && boot.token) {
      const current = { generation: boot.generation, token: boot.token };
      const response = await this.container(`/runs/${run.id}/discard`, current.token, {
        body,
        signal,
      });
      // A retry after a lost acknowledgment sees the producer's already-removed task.
      if (!response.ok && response.status !== 404) return response;
      this.state.waitUntil(this.checkpoint(saved, current).catch(() => {}));
    }
    this.database.run("UPDATE browser_runs SET finished=1 WHERE id=?", [run.id]);
    return json(200, { discarded: true });
  }

  private acceptArtifact(
    run: string,
    artifact: string,
    transfer: z.infer<typeof browserArtifactTransferSchema>,
    size: number,
  ) {
    if (transfer.artifact.id !== artifact || transfer.artifact.size !== size)
      throw new BrowserRefusal(409, "Browser artifact attestation does not match its bytes.");
    if (transfer.evidenceRevoked) this.artifacts.revoke(run);
    this.artifacts.classify(run, artifact, transfer.artifact.kind);
  }

  private async readArtifact(
    saved: z.infer<typeof savedSchema>,
    run: z.infer<typeof runRowSchema>,
    artifact: string,
    sessionId: string,
    signal: AbortSignal,
  ) {
    if (this.artifacts.kind(run.id, artifact) === undefined) {
      // Only the exact surviving producer can recover an old cache's missing classification.
      const boot = this.boot();
      if (!this.surviving(run) || !this.state.container?.running || !boot.token)
        return json(409, {
          error: "This retained browser artifact cannot be verified. Its bytes are preserved.",
        });
      const response = await this.container(`/runs/${run.id}/artifacts/${artifact}`, boot.token, {
        body: JSON.stringify({ sessionId }),
        signal,
      });
      if (!response.ok) return response;
      const transfer = browserArtifactTransferSchema.safeParse(await response.json());
      if (!transfer.success)
        return json(409, {
          error: "This retained browser artifact cannot be verified. Its bytes are preserved.",
        });
      const bytes = Buffer.from(transfer.data.data, "base64");
      if (!this.surviving(run) || this.boot().generation !== boot.generation)
        return this.lost(this.run(run.id)!);
      this.acceptArtifact(run.id, artifact, transfer.data, bytes.length);
      if (!this.artifacts.allows(run.id, artifact))
        return json(409, {
          error: "Browser evidence is unavailable after credential entry or discard.",
        });
      return json(200, { data: bytes.toString("base64") });
    }
    if (!this.artifacts.allows(run.id, artifact))
      return json(409, {
        error: "Browser evidence is unavailable after credential entry or discard.",
      });
    const name = `artifacts/${run.id}/${artifact}`;
    const object = await this.env.OUTPUT_BUCKET.get(`${this.prefix(saved)}${name}`);
    if (object) {
      const bytes = await this.open(saved, name, await object.arrayBuffer());
      if (!this.artifacts.allows(run.id, artifact))
        return json(409, {
          error: "Browser evidence is unavailable after credential entry or discard.",
        });
      return json(200, { data: Buffer.from(bytes).toString("base64") });
    }
    const boot = this.boot();
    if (!this.surviving(run) || !this.state.container?.running || !boot.token) return unavailable();
    const response = await this.container(`/runs/${run.id}/artifacts/${artifact}`, boot.token, {
      body: JSON.stringify({ sessionId }),
      signal,
    });
    if (!response.ok) return response;
    const transfer = browserArtifactTransferSchema.parse(await response.json());
    const bytes = Buffer.from(transfer.data, "base64");
    if (!this.surviving(run) || this.boot().generation !== boot.generation)
      return this.lost(this.run(run.id)!);
    this.acceptArtifact(run.id, artifact, transfer, bytes.length);
    if (!this.artifacts.allows(run.id, artifact))
      return json(409, {
        error: "Browser evidence is unavailable after credential entry or discard.",
      });
    return json(200, { data: bytes.toString("base64") });
  }

  private recordTabs(run: string, tabs: BrowserTab[]) {
    for (const tab of tabs)
      this.database.run(
        "INSERT INTO browser_tabs VALUES(?,?,?,?) ON CONFLICT(run,tab) DO UPDATE SET control=excluded.control,generation=excluded.generation WHERE excluded.generation>=browser_tabs.generation",
        [run, tab.tab, tab.control, tab.generation],
      );
  }

  /**
   * What became of a run whose browser was replaced, for the Runtime that asks after it: the
   * browser stopped while idle or was lost and restarted, and the tabs it had and who controlled
   * them. Its account profiles were restored from their last checkpoint; its tabs were not.
   */
  private lost(run: z.infer<typeof runRowSchema>) {
    return unavailable({
      browser: run.lost ?? "restarted",
      tabs: z
        .array(z.object({ tab: z.string(), control: z.string(), generation: z.number().int() }))
        .parse(
          this.database
            .query("SELECT tab,control,generation FROM browser_tabs WHERE run=?")
            .all(run.id),
        ),
    });
  }

  /** A run lives only in the boot that admitted it, and only while that boot still runs. */
  private surviving(run: z.infer<typeof runRowSchema>) {
    const boot = this.boot();
    return run.lost === null && run.boot === boot.generation && boot.stopped === "running";
  }

  private run(id: string) {
    const row = this.database
      .query("SELECT id,session_id,boot,lost FROM browser_runs WHERE id=?")
      .get(id);
    return row ? runRowSchema.parse(row) : undefined;
  }

  async fetch(request: Request): Promise<Response> {
    if (this.erasing) return json(409, { error: "Browser is being erased." });
    // A client that is open keeps asking for live tabs and handoffs; that is watching, not work,
    // and must not keep an idle Container running.
    const watching = OBSERVATIONS.has(new URL(request.url).pathname.split("/").at(-1) ?? "");
    // A run the idle stop ends is reported as stopped, not resumed in a new Container.
    await this.stopping?.catch(() => {});
    this.active++;
    if (!watching) this.working++;
    try {
      // A Container this instance did not start, or last held a while ago.
      await this.hold().catch(() => {});
      return await this.handle(request);
    } catch (error) {
      if (error instanceof BrowserRefusal) return json(error.status, { error: error.message });
      throw error;
    } finally {
      this.active--;
      if (!watching) {
        this.working--;
        await this.hold().catch(() => {});
        await this.state.storage.setAlarm(Date.now() + this.idleMs);
      }
    }
  }

  private async handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { saved, credentials } = await this.authorize(request);
    const path = new URL(request.url).pathname.split("/").filter(Boolean);
    if (path[0] !== "runs") return json(409, { error: "Operation unavailable." });
    const text = await new Response(request.body).text();
    if (text.length > MAX_REQUEST_BYTES) return json(413, { error: "Request too large." });
    const body = z.json().parse(JSON.parse(text));
    const signal = request.signal;
    if (path.length === 2 && path[1] === "lookup") {
      const { sessionId, runId } = runAdmission.parse(body);
      const row = this.database
        .query(
          "SELECT id,session_id,boot,lost FROM browser_runs WHERE session_id=? AND run_id=? AND finished=0 ORDER BY boot DESC LIMIT 1",
        )
        .get(sessionId, runId);
      if (!row) return unavailable();
      const run = runRowSchema.parse(row);
      if (!this.surviving(run)) return this.lost(run);
      const boot = await this.ensureBoot(saved, credentials);
      if (boot.generation !== run.boot) return this.lost(this.run(run.id)!);
      return this.container("/runs/lookup", boot.token, { body: text, signal });
    }
    if (path.length === 1) {
      const { sessionId, runId } = runAdmission.parse(body);
      const boot = await this.ensureBoot(saved, credentials);
      const response = await this.container("/runs", boot.token, { body: text, signal });
      if (!response.ok) return response;
      const admitted = browserRunAdmittedSchema.parse(await response.json());
      const { id } = admitted;
      this.database.transaction(() => {
        this.database.run(
          "INSERT INTO browser_runs VALUES(?,?,?,?,0,NULL) ON CONFLICT(id) DO NOTHING",
          [id, sessionId, runId, boot.generation],
        );
        this.artifacts.admit(id);
      })();
      return json(200, admitted);
    }
    const id = z.uuid().safeParse(path[1]).data;
    const run = id ? this.run(id) : undefined;
    const { sessionId } = runSession.parse(body);
    if (!id || !run || run.session_id !== sessionId) return unavailable();
    const operation = path.slice(2).join("/");
    if (this.artifacts.state(id).discarded && operation !== "discard") return unavailable();
    if (operation === "discard") {
      if (!z.strictObject({ sessionId: z.string().min(1) }).safeParse(body).success)
        return json(400, { error: "Invalid discard operation." });
      return this.discardRun(saved, run, text, signal);
    }
    try {
      if (registersBrowserCredential(operation, body)) this.artifacts.revoke(id);
    } catch (error) {
      if (error instanceof z.ZodError)
        throw new BrowserRefusal(400, "Invalid credential operation.");
      throw error;
    }
    if (path.length === 4 && path[2] === "artifacts") {
      const artifact = z.uuid().safeParse(path[3]).data;
      if (!artifact) return unavailable();
      return this.readArtifact(saved, run, artifact, sessionId, signal);
    }
    if (!this.surviving(run)) {
      if (operation === "finish") {
        this.database.run("UPDATE browser_runs SET finished=1 WHERE id=?", [id]);
        return json(200, { finished: true });
      }
      return this.lost(run);
    }
    const boot = await this.ensureBoot(saved, credentials);
    if (boot.generation !== run.boot) return this.lost(this.run(id)!);
    const response = await this.container(`/runs/${id}/${operation}`, boot.token, {
      body: text,
      signal,
    });
    if (!response.ok) return response;
    const result = z.json().parse(await response.json());
    if (operation === "tools")
      await this.keepArtifacts(
        saved,
        boot.token,
        id,
        sessionId,
        artifactsSchema.safeParse(result).data?.artifacts ?? [],
      );
    if (operation === "live-tabs")
      this.recordTabs(
        id,
        (liveTabsSchema.safeParse(result).data?.tabs ?? []).map((tab) => ({
          tab: tab.id,
          control: tab.control,
          generation: tab.generation,
        })),
      );
    const handoff = handoffSchema.safeParse(result).data;
    if ((operation === "takeover" || operation === "take-control") && handoff)
      this.recordTabs(id, [{ ...handoff, control: "owner" }]);
    if (operation === "finish") {
      this.database.run("UPDATE browser_runs SET finished=1 WHERE id=?", [id]);
      // A finished run released its account profiles; keep them before anything else happens.
      this.state.waitUntil(this.checkpoint(saved, boot).catch(() => {}));
    }
    return json(200, result);
  }

  /** Stops an idle browser after checkpointing; its unfinished runs are reported as stopped. */
  async alarm() {
    if (this.erasing) return;
    if (this.working > 0 || this.booting) {
      await this.state.storage.setAlarm(Date.now() + this.idleMs);
      return;
    }
    const saved = this.saved();
    const boot = this.boot();
    if (!saved || boot.stopped !== "running" || !boot.token) return;
    const token = boot.token;
    this.stopping = (async () => {
      if (this.state.container?.running) {
        const quiesced = await this.container("/quiet/quiesce", token).catch(() => undefined);
        if (quiesced?.ok) await this.checkpoint(saved, { generation: boot.generation, token });
        await this.machine().destroy("Browser was idle");
      }
      this.database.transaction(() => {
        this.database.run(
          "UPDATE browser_runs SET lost='stopped-idle' WHERE boot=? AND finished=0 AND lost IS NULL",
          [boot.generation],
        );
        this.database.run("UPDATE browser_boot SET token=NULL,stopped='idle' WHERE id=1");
      })();
    })().finally(() => {
      this.stopping = undefined;
    });
    await this.stopping;
  }

  async erase(allocationId: string, input: CloudflareBrowserOwner) {
    const owner = ownerSchema.parse(input);
    await this.deployment.assertErasure(allocationId, owner);
    this.erasing = true;
    try {
      while (this.active > 0 || this.booting || this.stopping) {
        await this.booting?.catch(() => {});
        await this.stopping?.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // A checkpoint already under way must not write after the prefix is deleted.
      await this.checkpoints;
      if (this.state.container?.running) await this.state.container.destroy("Owner erasure");
      const prefix = this.deployment.storagePrefix(owner);
      for (;;) {
        const page = await this.env.OUTPUT_BUCKET.list({ prefix, limit: 1000 });
        if (page.objects.some(({ key }) => !key.startsWith(prefix)))
          throw new Error("R2 returned another owner's object.");
        if (!page.objects.length) break;
        await this.env.OUTPUT_BUCKET.delete(page.objects.map(({ key }) => key));
      }
      await this.state.storage.deleteAlarm();
      await this.state.storage.deleteAll();
    } finally {
      this.erasing = false;
    }
  }
}

class BrowserRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface CloudflareBrowserNamespace {
  getByName(name: string): {
    bootstrap(owner: CloudflareBrowserOwner, provisioningId: string): Promise<void>;
    fetch(request: Request): Promise<Response>;
  };
}

/** Runtime's private route to the owner's browser; the first request seals its allocation. */
export function connectCloudflareBrowser(
  namespace: CloudflareBrowserNamespace,
  input: CloudflareBrowserOwner,
  provisioningId: string,
) {
  const owner = ownerSchema.parse(input);
  const id = z.uuid().parse(provisioningId);
  const target = namespace.getByName(cloudflareBrowserName(owner));
  let ready: Promise<void> | undefined;
  return {
    async fetch(request: Request) {
      await (ready ??= target.bootstrap(owner, id).catch((error) => {
        ready = undefined;
        throw error;
      }));
      return target.fetch(request);
    },
  };
}
