import { randomUUID } from "node:crypto";
import { closeSync, readFileSync } from "node:fs";
import { z } from "zod";

/** Where a child service finds the supervisor's lifecycle endpoint. */
export const LIFECYCLE_SOCKET_VARIABLE = "QUIET_SANDBOX_LIFECYCLE_SOCKET";
/**
 * The descriptor a child reads its credential from: a pipe the supervisor writes and closes. A
 * credential in the environment would reach everything the child starts, since Bun passes its
 * original environment to a subprocess even after `delete process.env.X`.
 */
export const LIFECYCLE_CREDENTIAL_DESCRIPTOR = 3;

export const sandboxInstanceStates = [
  "stopped",
  "starting",
  "ready",
  "retiring",
  "failed",
  "shutdown",
] as const;
export type SandboxInstanceState = (typeof sandboxInstanceStates)[number];

/** What the endpoint grants for an acquire. */
export const leaseGrant = z.strictObject({ boot: z.string(), generation: z.number().int() });
/** What the endpoint reports without starting anything. */
export const instanceReport = z.strictObject({
  state: z.enum(sandboxInstanceStates),
  generation: z.number().int(),
});

/**
 * Keeps one sandbox instance running for an operation. It grants lifetime, not permission: every
 * tool's own authorization has already happened. Releasing twice is harmless.
 */
export interface SandboxLease {
  /** The instance this lease pins; a connection opened for another generation is not usable. */
  readonly generation: number;
  /**
   * Fails unless this lease still pins its generation. A connection opened before this succeeds,
   * and after the grant, reached that generation: every generation publishes the same socket path,
   * so a connection alone cannot say which it reached.
   */
  verify(signal?: AbortSignal): Promise<void>;
  release(): void;
  /** Observes confirmed death of this exact instance, independently of releasing its lease.
   * Absent for unmanaged adapters; a lost response or failed observation proves nothing. */
  terminated?(): Promise<void>;
}

/** The leases of one sandbox kind. */
export interface SandboxLeases {
  /** Resolves once the instance is ready for work, starting it when needed. */
  acquire(signal?: AbortSignal): Promise<SandboxLease>;
  /**
   * A lease on the instance if it is ready now, for a read that is not demand. It starts nothing and
   * does not extend the instance's idle time.
   */
  observe(signal?: AbortSignal): Promise<SandboxLease | undefined>;
  /**
   * A lease on exactly `generation` if it still runs; undefined otherwise. It starts nothing, and is
   * how work spanning several operations stays on one instance.
   */
  join(
    generation: number,
    options: { passive: boolean; signal?: AbortSignal },
  ): Promise<SandboxLease | undefined>;
  /** Reports the instance without waking it. */
  state(signal?: AbortSignal): Promise<SandboxInstanceState>;
}

/** A child service's channel to the supervisor's instance lifecycle. */
export class SandboxLifecycleClient {
  constructor(
    private readonly socket: string,
    private readonly credential: string,
  ) {}

  /** The leases of `kind`, which names a sandbox such as `code`, `web` or `mail`. */
  leases(kind: string): SandboxLeases {
    return {
      acquire: (signal) => this.acquire(kind, signal),
      observe: (signal) => this.ask("/v1/join", { passive: true }, kind, signal),
      join: (generation, { passive, signal }) =>
        this.ask("/v1/join", { generation, passive }, kind, signal),
      state: (signal) => this.state(kind, signal),
    };
  }

  private request(path: string, init: RequestInit) {
    return fetch(`http://lifecycle${path}`, {
      ...init,
      unix: this.socket,
      headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
    });
  }

  private releaser(requestId: string) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      void this.request("/v1/release", {
        method: "POST",
        body: JSON.stringify({ requestId }),
      }).catch(() => {
        // The supervisor is gone, and every lease with it.
      });
    };
  }

  /**
   * Asks for a lease under a name of this client's choosing. Until a whole grant has been read and
   * handed to the caller as a lease, any failure may have left one on the supervisor, so every
   * failure releases that name. Undefined when the supervisor grants nothing, which is no failure.
   */
  private async ask(
    path: string,
    body: Record<string, boolean | number | string | undefined>,
    kind: string,
    signal?: AbortSignal,
  ): Promise<SandboxLease | undefined> {
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const release = this.releaser(requestId);
    try {
      const response = await this.request(path, {
        method: "POST",
        body: JSON.stringify({ ...body, kind, requestId }),
        signal,
      });
      if (response.status === 204) return undefined;
      if (!response.ok) {
        const refusal = await response.text().catch(() => "");
        throw new Error(refusal || `The ${kind} sandbox did not start (${response.status}).`);
      }
      const grant = leaseGrant.parse(await response.json());
      signal?.throwIfAborted();
      return {
        generation: grant.generation,
        release,
        terminated: async () => {
          const response = await this.request("/v1/termination", {
            method: "POST",
            body: JSON.stringify({ kind, ...grant }),
          });
          if (response.status !== 204) throw new Error("Sandbox termination is not confirmed.");
        },
        verify: (verifySignal) => this.verify(kind, requestId, grant, verifySignal),
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Whether the lease still pins the generation it was granted. */
  private async verify(
    kind: string,
    requestId: string,
    grant: z.output<typeof leaseGrant>,
    signal?: AbortSignal,
  ) {
    const response = await this.request(`/v1/leases/${requestId}`, { method: "GET", signal });
    const live = response.ok ? leaseGrant.parse(await response.json()) : undefined;
    if (live?.boot !== grant.boot || live.generation !== grant.generation)
      throw new Error(`The ${kind} sandbox instance of this operation has been replaced.`);
  }

  private async acquire(kind: string, signal?: AbortSignal): Promise<SandboxLease> {
    const lease = await this.ask("/v1/acquire", {}, kind, signal);
    if (!lease) throw new Error(`The ${kind} sandbox did not start.`);
    return lease;
  }

  private async state(kind: string, signal?: AbortSignal) {
    const response = await this.request(`/v1/instances/${encodeURIComponent(kind)}`, {
      method: "GET",
      signal,
    });
    if (!response.ok) throw new Error(`The ${kind} sandbox state is unavailable.`);
    return instanceReport.parse(await response.json()).state;
  }
}

let claimed: SandboxLifecycleClient | undefined;

/**
 * Reads this process's lifecycle credential from its private pipe and closes it, so no helper or
 * sandbox command it starts can reach the credential. A service calls this before anything else;
 * later calls return the same client. Undefined when no supervisor gave this process a channel.
 */
export function claimSandboxLifecycle() {
  const socket = process.env[LIFECYCLE_SOCKET_VARIABLE];
  if (claimed || !socket) return claimed;
  const credential = readFileSync(LIFECYCLE_CREDENTIAL_DESCRIPTOR, "utf8");
  closeSync(LIFECYCLE_CREDENTIAL_DESCRIPTOR);
  claimed = new SandboxLifecycleClient(socket, credential);
  return claimed;
}

/** The channel this process claimed; undefined where sandboxes are not started on demand. */
export function sandboxLifecycle() {
  return claimed;
}
