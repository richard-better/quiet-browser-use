import { processIdentitySchema, sameProcessDomain, type ProcessIdentity } from "./process-proof";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { SandboxConnection } from "./client";
import { SandboxExecutionEnv, type SandboxExecutionEnvOptions } from "./env";
import type { SandboxLease, SandboxLeases } from "./lifecycle";

export type SandboxConfinement = "landlock" | "vm" | "none";

const helloValue = z.object({
  protocol: z.literal(1),
  confinement: z.enum(["landlock", "vm", "none"]),
  /** The agent's process, and the ops it runs on its own threads: they end when it exits. */
  pid: z.number().int().positive(),
  inProcessOps: z.array(z.string()),
  spawnBarrier: z.literal(1).optional(),
  process: processIdentitySchema.optional(),
});

export type SandboxAgentOptions = {
  /**
   * Opens a connection to the agent; `close` ends it and anything that keeps it alive. A child
   * agent also names its `process`: its pid, `exited` (which resolves once it has exited) and
   * `kill`, which ends it at once when its connection is lost.
   */
  open(): Promise<{
    connection: SandboxConnection;
    close(): void;
    process?: { pid: number; exited: Promise<void>; kill(): void; localObserver?: ProcessIdentity };
  }>;
  /** The confinements the agent may report; anything else refuses the connection. */
  accept?: readonly SandboxConfinement[];
  /** The instance lifecycle this agent lives under; absent, the agent is simply expected to run. */
  leases?: SandboxLeases;
};

type Opened = { connection: SandboxConnection; close(): void; generation: number };

/**
 * One sandbox agent as its callers reach it: a connection cached for the instance generation it
 * was opened on, and the leases that keep that instance running. Environments built from it hold
 * no connection and no lease of their own, so one retained across a retirement resolves the new
 * instance at its next operation.
 */
export class SandboxAgent {
  private current?: Opened;
  private opening?: { generation: number; promise: Promise<SandboxConnection> };
  private closes = 0;
  private readonly origins = new WeakMap<SandboxConnection, ProcessIdentity>();

  localOrigin(connection: SandboxConnection) {
    return this.origins.get(connection);
  }
  /** The exit of the process behind each connection, and the ops that exit ends. */
  private readonly exits = new WeakMap<
    SandboxConnection,
    { exited: Promise<void>; ops: ReadonlySet<string> }
  >();
  /** The instance work in this scope began on: its operations stay there or fail. */
  private readonly bound = new AsyncLocalStorage<{ generation: number; passive: boolean }>();

  constructor(private readonly options: SandboxAgentOptions) {}

  /** Whether instances of this agent start on demand. */
  get onDemand() {
    return this.options.leases !== undefined;
  }

  /** The connection for the instance `lease` pins. */
  async connection(lease?: SandboxLease): Promise<SandboxConnection> {
    if (this.onDemand && !lease)
      throw new Error("A sandbox that starts on demand needs a lease to connect.");
    const generation = lease?.generation ?? 0;
    for (;;) {
      const current = this.current;
      if (current && generation < current.generation)
        throw new Error("The sandbox instance of this operation has been replaced.");
      if (current?.generation === generation && !current.connection.closed)
        return current.connection;
      this.opening ??= this.opened(generation, lease);
      const opening = this.opening;
      if (opening.generation === generation) return await opening.promise;
      await opening.promise.catch(() => {});
    }
  }

  private opened(generation: number, lease: SandboxLease | undefined) {
    const promise = this.open(generation, lease).finally(() => {
      this.opening = undefined;
    });
    return { generation, promise };
  }

  private async open(generation: number, lease: SandboxLease | undefined) {
    const closes = this.closes;
    const opened = await this.options.open();
    const hello = await opened.connection.request("hello", { protocol: 1 });
    const greeting = hello.ok ? helloValue.safeParse(hello.value).data : undefined;
    const reported = greeting?.confinement;
    const { accept } = this.options;
    if (!hello.ok || (accept && (reported === undefined || !accept.includes(reported)))) {
      opened.close();
      throw new Error(
        hello.ok
          ? `The sandbox agent reports ${reported ?? "no"} confinement, not ${accept?.join(" or ")}.`
          : `The sandbox agent did not start: ${hello.message}`,
      );
    }
    if (closes !== this.closes) {
      opened.close();
      throw new Error("The sandbox agent connection was closed while it opened.");
    }
    // Every generation listens on the same path, so only now can this be called `generation`'s.
    await lease?.verify().catch((error: Error) => {
      opened.close();
      throw error;
    });
    // Only the process that answered is the one whose exit proves its requests have ended; a
    // launcher that forked the agent would exit while the agent still runs.
    const child = opened.process;
    if (child && greeting && child.pid === greeting.pid)
      this.exits.set(opened.connection, {
        exited: child.exited,
        ops: new Set(greeting.inProcessOps),
      });
    if (
      child?.localObserver &&
      greeting?.spawnBarrier === 1 &&
      greeting.process &&
      child.pid === greeting.pid &&
      child.pid === greeting.process.pid &&
      sameProcessDomain(child.localObserver, greeting.process)
    )
      this.origins.set(opened.connection, greeting.process);
    let closing = false;
    const close = () => {
      closing = true;
      opened.close();
    };
    this.current?.close();
    this.current = { connection: opened.connection, close, generation };
    // A lost connection ends its process at once, so the exit its lost requests wait on comes.
    opened.connection.onClose(() => {
      if (this.current?.connection === opened.connection) this.current = undefined;
      if (closing) return;
      if (child) child.kill();
      else close();
    });
    return opened.connection;
  }

  /**
   * A lease on the instance, or none where instances are not managed. Inside `hold`, `within` or
   * `whileRunning` it is a lease on that same instance, or a failure once that instance has gone.
   */
  async lease(signal?: AbortSignal): Promise<SandboxLease | undefined> {
    const { leases } = this.options;
    if (!leases) return undefined;
    const bound = this.bound.getStore();
    if (!bound) return await leases.acquire(signal);
    const lease = await leases.join(bound.generation, { passive: bound.passive, signal });
    if (!lease) throw new Error("The sandbox instance of this operation has been replaced.");
    return lease;
  }

  /**
   * Runs `work` with every operation in it bound to the instance `lease` pins. They never start or
   * move to another: once that instance is gone, each fails. A process started here holds its own
   * lease on the instance, so it may outlive `work`.
   */
  async within<T>(lease: SandboxLease | undefined, work: () => Promise<T>): Promise<T> {
    if (!lease) return await work();
    const passive = this.bound.getStore()?.passive ?? false;
    return await this.bound.run({ generation: lease.generation, passive }, work);
  }

  /** The instance's state, read without waking it; undefined where instances are not managed. */
  async state(signal?: AbortSignal) {
    return await this.options.leases?.state(signal);
  }

  /** Keeps one instance running through `work`, and binds its operations to it; see `within`. */
  async hold<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const lease = await this.lease(signal);
    try {
      return await this.within(lease, work);
    } finally {
      lease?.release();
    }
  }

  /**
   * Runs `work` only if the instance is ready now, without starting it or extending its idle time;
   * undefined otherwise. For a poll of what only work in that instance could change: with nothing
   * running there is nothing new to see. Without a lifecycle, `work` just runs.
   */
  async whileRunning<T>(work: () => Promise<T>): Promise<T | undefined> {
    const { leases } = this.options;
    if (!leases) return await work();
    const bound = this.bound.getStore();
    const lease = bound
      ? await leases.join(bound.generation, { passive: true })
      : await leases.observe();
    if (!lease) return undefined;
    try {
      return await this.bound.run({ generation: lease.generation, passive: true }, work);
    } finally {
      lease.release();
    }
  }

  /** An environment whose every operation leases the instance and finds its connection then. */
  env(options: Omit<SandboxExecutionEnvOptions, "connection" | "lease" | "terminated">) {
    return new SandboxExecutionEnv({
      ...options,
      terminated: (connection, op) => {
        const exit = this.exits.get(connection);
        return exit?.ops.has(op) ? exit.exited : undefined;
      },
      connection: (lease) => this.connection(lease),
      lease: this.onDemand ? (signal) => this.managedLease(signal) : undefined,
      within: (lease, work) => this.within(lease, work),
      join: this.onDemand ? (generation, signal) => this.joined(generation, signal) : undefined,
    });
  }

  /** A lease on `generation` for work that began there, unless this scope is bound elsewhere. */
  private async joined(generation: number, signal?: AbortSignal) {
    const bound = this.bound.getStore();
    if (bound && bound.generation !== generation) return undefined;
    return await this.options.leases?.join(generation, {
      passive: bound?.passive ?? false,
      signal,
    });
  }

  private async managedLease(signal?: AbortSignal) {
    const lease = await this.lease(signal);
    if (!lease) throw new Error("This sandbox's instances are not managed.");
    return lease;
  }

  /** Ends the connection; the next operation opens a new one. */
  close() {
    this.closes += 1;
    this.current?.close();
    this.current = undefined;
  }
}

/** The agent listening on `socket`, as a sandbox publishes it. */
export function publishedSandboxAgent(
  socket: string,
  options: Omit<SandboxAgentOptions, "open"> = {},
) {
  return new SandboxAgent({
    ...options,
    async open() {
      const connection = await SandboxConnection.connectUnix(socket);
      return { connection, close: () => connection.close() };
    },
  });
}
