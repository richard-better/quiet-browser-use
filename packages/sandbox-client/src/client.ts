import type { JsonValue } from "@earendil-works/chord/json";
import { spawnedProcessSchema, type SpawnedProcess } from "./process-proof";
import { z } from "zod";
import {
  encodeFrame,
  FrameDecoder,
  type FrameHeader,
  MAX_BODY_BYTES,
  MAX_HEADER_BYTES,
} from "./frames";

/** Error codes the agent may return. Filesystem codes match Durable's `FileErrorCode`. */
const AGENT_ERROR_CODES = [
  "aborted",
  "not_found",
  "permission_denied",
  "not_directory",
  "is_directory",
  "invalid",
  "not_supported",
  "spawn_error",
  "unknown",
] as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

/**
 * Outcome of one request. Expected failures are values, not exceptions. The agent replies only
 * once a request's work has ended, so every result is settlement evidence except `unanswered`:
 * the request reached the agent and the connection was lost before its reply, or the agent's
 * reply said the work may still run (`unsettled`, a command whose group it could not verify).
 */
export type AgentResult =
  | { ok: true; value: JsonValue; body: Uint8Array }
  | { ok: false; code: AgentErrorCode; message: string; errno?: string; unanswered?: true };

export interface RequestOptions {
  /** Raw bytes sent as the request body, used by `write` and `stdin`. */
  body?: Uint8Array;
  /** Receives each `output` event for this request, in arrival order, with the frame's header. */
  onOutput?: OutputListener;
  /** Called with the request id once the request has been written to the agent. */
  onStart?: (id: number) => void;
  /** Persist this exact process record before allowing command execution. Refusal cancels it. */
  onSpawn?: (record: SpawnedProcess) => void | Promise<void>;
  /** Sends `cancel` for this request when aborted. The request still settles with the agent's reply. */
  signal?: AbortSignal;
}

/** Bytes written to the agent. Structurally matches a Bun subprocess stdin or a Bun socket. */
export interface SandboxTransport {
  write(bytes: Uint8Array): number | void | Promise<number | void>;
  end(): number | void | Promise<number | void>;
}

/** The stdio of a spawned agent, as returned by `Bun.spawn` with piped stdin and stdout. */
export interface SubprocessStdio {
  stdin: SandboxTransport;
  stdout: ReadableStream<Uint8Array>;
}

const replyHeader = z.discriminatedUnion("type", [
  spawnedProcessSchema.extend({
    id: z.number().int().positive(),
    type: z.literal("spawned"),
  }),
  z.object({
    id: z.number().int().positive(),
    type: z.literal("result"),
    value: z.json(),
  }),
  z.object({
    id: z.number().int().positive(),
    type: z.literal("error"),
    code: z.enum(AGENT_ERROR_CODES),
    message: z.string(),
    errno: z.string().optional(),
    unsettled: z.literal(true).optional(),
  }),
  z.object({
    id: z.number().int().positive(),
    type: z.literal("output"),
  }),
]);

/** Receives one `output` event: its body and its frame header (which names `stream` when split). */
export type OutputListener = (chunk: Uint8Array, header: FrameHeader) => void;

interface Pending {
  resolve: (result: AgentResult) => void;
  onOutput?: OutputListener;
  onSpawn?: (record: SpawnedProcess) => void | Promise<void>;
  spawned?: boolean;
  signal?: AbortSignal;
}

const EMPTY = new Uint8Array(0);

/**
 * One duplex connection to a `quiet-sandbox-daemon`. Requests are multiplexed by id; replies may arrive in any order.
 * A protocol violation or a lost stream fails the connection: every outstanding request settles with code `unknown`
 * and later requests fail immediately.
 */
export class SandboxConnection {
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private failure: string | undefined;
  private readonly closeListeners: Array<(reason: string) => void> = [];

  constructor(private readonly transport: SandboxTransport) {}

  /** Connects to an agent spawned with `--stdio`. */
  static fromSubprocess(stdio: SubprocessStdio): SandboxConnection {
    const connection = new SandboxConnection({
      write: (bytes) => stdio.stdin.write(bytes),
      end: () => stdio.stdin.end(),
    });
    void pumpStream(stdio.stdout, connection);
    return connection;
  }

  /** Connects to an agent listening on a Unix socket. */
  static async connectUnix(path: string): Promise<SandboxConnection> {
    let connection: SandboxConnection | undefined;
    let queue: ByteQueue | undefined;
    const socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_socket, data) => connection?.receive(data),
        drain: () => {
          try {
            queue?.flush();
          } catch (error) {
            connection?.disconnect(
              `agent connection failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
        close: () => connection?.disconnect("agent closed the connection"),
        error: (_socket, error) =>
          connection?.disconnect(`agent connection failed: ${error.message}`),
      },
    });
    queue = new ByteQueue((bytes) => socket.write(bytes));
    const byteQueue = queue;
    connection = new SandboxConnection({
      write: (bytes) => byteQueue.push(bytes),
      end: () => socket.end(),
    });
    return connection;
  }

  /**
   * Opens a `tunnel` to `127.0.0.1:<port>` inside the sandbox. Resolves once the agent has connected; the returned
   * stream then carries raw bytes both ways. Rejects when the agent cannot connect.
   */
  static async openTunnel(socketPath: string, port: number): Promise<RawStream> {
    const { accepted, stream } = await openRaw(socketPath, { op: "tunnel", port });
    await accepted;
    return stream;
  }

  /**
   * Parks an `egress` connection with the agent's egress listener. `accepted` resolves when a local client has been
   * paired with it; `stream` then carries that client's bytes. Rejects when the agent refuses the connection or the
   * connection closes first.
   */
  static parkEgress(socketPath: string): Promise<{ accepted: Promise<void>; stream: RawStream }> {
    return openRaw(socketPath, { op: "egress" });
  }

  /** Whether the connection has failed or been closed; every later request fails at once. */
  get closed() {
    return this.failure !== undefined;
  }

  /** Calls `listener` once the connection has failed or been closed, at once if it already has. */
  onClose(listener: (reason: string) => void): void {
    if (this.failure !== undefined) listener(this.failure);
    else this.closeListeners.push(listener);
  }

  /** Sends one request and resolves with its result. Never rejects. */
  request(
    op: string,
    params: FrameHeader = {},
    options: RequestOptions = {},
  ): Promise<AgentResult> {
    if (this.failure !== undefined) return Promise.resolve(unknownFailure(this.failure));
    if (options.signal?.aborted) return Promise.resolve(abortedResult());

    const id = this.nextId++;
    options.onStart?.(id);
    return new Promise<AgentResult>((resolve) => {
      const onAbort = () => {
        // The agent answers the cancelled request with `aborted`; the cancel itself needs no result.
        this.dispatch("cancel", { target: id }, EMPTY, { resolve: () => {} });
      };
      const settle = (result: AgentResult) => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      this.pending.set(id, {
        resolve: settle,
        onOutput: options.onOutput,
        onSpawn: options.onSpawn,
        signal: options.signal,
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.send(id, op, params, options.body ?? EMPTY);
    });
  }

  /** Feeds bytes received from the agent. Called by the transport. */
  receive(chunk: Uint8Array): void {
    if (this.failure !== undefined) return;
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    for (const frame of frames) {
      if (this.failure !== undefined) return;
      this.handleReply(frame.header, frame.body);
    }
  }

  /** Reports that the stream ended or failed. Called by the transport. */
  disconnect(reason: string): void {
    this.fail(reason);
  }

  /** Closes the connection from this side. Outstanding requests fail with `unknown`. */
  close(): void {
    if (this.failure !== undefined) return;
    this.fail("connection closed");
  }

  private dispatch(op: string, params: FrameHeader, body: Uint8Array, pending: Pending): void {
    const id = this.nextId++;
    this.pending.set(id, pending);
    this.send(id, op, params, body);
  }

  private send(id: number, op: string, params: FrameHeader, body: Uint8Array): void {
    try {
      this.transport.write(encodeFrame({ ...params, id, op }, body));
    } catch (error) {
      this.fail(
        `failed to write to agent: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private handleReply(header: FrameHeader, body: Uint8Array): void {
    const parsed = replyHeader.safeParse(header);
    if (!parsed.success) {
      this.fail("agent sent a malformed reply");
      return;
    }
    const reply = parsed.data;
    const pending = this.pending.get(reply.id);
    if (pending === undefined) {
      this.fail(`agent replied to unknown request ${reply.id}`);
      return;
    }
    switch (reply.type) {
      case "spawned": {
        const record = spawnedProcessSchema.safeParse(reply);
        if (!record.success || pending.spawned || !pending.onSpawn) {
          this.fail("agent sent an unexpected process record");
          return;
        }
        pending.spawned = true;
        void (async () => {
          try {
            await pending.onSpawn?.(record.data);
            if (this.pending.get(reply.id) !== pending || pending.signal?.aborted) return;
            this.dispatch("spawn-ack", { target: reply.id }, EMPTY, { resolve: () => {} });
          } catch {
            if (this.pending.get(reply.id) === pending)
              this.dispatch("cancel", { target: reply.id }, EMPTY, { resolve: () => {} });
          }
        })();
        return;
      }
      case "output":
        pending.onOutput?.(body, header);
        return;
      case "result":
        this.pending.delete(reply.id);
        pending.resolve({ ok: true, value: reply.value, body });
        return;
      case "error": {
        this.pending.delete(reply.id);
        const failure: AgentResult = {
          ok: false,
          code: reply.code,
          message: reply.message,
        };
        if (reply.errno !== undefined) failure.errno = reply.errno;
        if (reply.unsettled) failure.unanswered = true;
        pending.resolve(failure);
        return;
      }
    }
  }

  private fail(message: string): void {
    if (this.failure !== undefined) return;
    this.failure = message;
    const outstanding = [...this.pending.values()];
    this.pending.clear();
    for (const pending of outstanding)
      pending.resolve({ ok: false, code: "unknown", message, unanswered: true });
    void this.transportEnd();
    for (const listener of this.closeListeners.splice(0)) listener(message);
  }

  private async transportEnd(): Promise<void> {
    try {
      await this.transport.end();
    } catch {
      // The transport is already gone; the outstanding requests have been settled.
    }
  }
}

/** A duplex byte stream to a connection the agent has switched to raw bytes. */
export interface RawStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Closes both directions from this side. */
  close(): void;
}

const handshakeReply = z.looseObject({
  type: z.string(),
  message: z.string().optional(),
});

/**
 * Connects to the agent, sends the connection's first frame and reads the agent's answer. The stream carries raw
 * bytes once the agent has answered `accepted`; a refusal or a lost connection rejects `accepted`.
 */
async function openRaw(
  socketPath: string,
  first: FrameHeader,
): Promise<{ accepted: Promise<void>; stream: RawStream }> {
  let resolveAccepted!: () => void;
  let rejectAccepted!: (error: Error) => void;
  const accepted = new Promise<void>((resolve, reject) => {
    resolveAccepted = resolve;
    rejectAccepted = reject;
  });
  // Callers that never await `accepted` must not turn a refused connection into an unhandled rejection.
  accepted.catch(() => {});

  let readController!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readController = controller;
    },
    // A reader that stops early (a `for await` that returns) ends the connection.
    cancel() {
      if (finished) return;
      finished = true;
      socket?.end();
    },
  });

  let handshake: Uint8Array = new Uint8Array(0);
  let raw = false;
  let finished = false;
  let queue: ByteQueue | undefined;
  let socket: { end(): void } | undefined;

  const finish = (reason: string | undefined) => {
    if (finished) return;
    finished = true;
    if (!raw) rejectAccepted(new Error(reason ?? "agent closed the connection"));
    else if (reason === undefined) readController.close();
    else readController.error(new Error(reason));
    socket?.end();
  };

  const onBytes = (bytes: Uint8Array) => {
    if (finished) return;
    if (raw) {
      readController.enqueue(bytes);
      return;
    }
    handshake = concatBytes(handshake, bytes);
    const reply = firstFrame(handshake);
    if (reply === undefined) return;
    const rest = handshake.subarray(reply.end);
    handshake = new Uint8Array(0);
    raw = true;
    const parsed = handshakeReply.safeParse(reply.header);
    if (!parsed.success || parsed.data.type !== "accepted") {
      const message = parsed.success ? parsed.data.message : undefined;
      rejectAccepted(new Error(message ?? "agent refused the connection"));
      finish("agent refused the connection");
      return;
    }
    resolveAccepted();
    if (rest.length > 0) readController.enqueue(rest.slice());
  };

  const connected = await Bun.connect({
    unix: socketPath,
    socket: {
      data: (_socket, data) => onBytes(new Uint8Array(data)),
      drain: () => {
        try {
          queue?.flush();
        } catch (error) {
          finish(
            `agent connection failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
      close: () => finish(undefined),
      error: (_socket, error) => finish(`agent connection failed: ${error.message}`),
    },
  });
  socket = connected;
  queue = new ByteQueue((bytes) => connected.write(bytes));
  // The first frame is written before any caller bytes, so the agent sees it first.
  queue.push(encodeFrame(first));

  const stream: RawStream = {
    readable,
    writable: new WritableStream<Uint8Array>({
      write: async (chunk) => {
        if (finished) throw new Error("connection is closed");
        queue?.push(chunk);
        await queue?.idle();
      },
      close: () => finish(undefined),
      abort: () => finish("stream aborted"),
    }),
    close: () => finish(undefined),
  };
  return { accepted, stream };
}

/** The first complete frame in `bytes`, with where it ends. Undefined while it is incomplete. */
function firstFrame(bytes: Uint8Array): { header: FrameHeader; end: number } | undefined {
  if (bytes.length < 8) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(0);
  const bodyLength = view.getUint32(4);
  if (headerLength > MAX_HEADER_BYTES || bodyLength > MAX_BODY_BYTES) {
    throw new Error("agent sent an oversized reply");
  }
  const end = 8 + headerLength + bodyLength;
  if (bytes.length < end) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + headerLength)),
    );
  } catch {
    throw new Error("agent sent a malformed reply");
  }
  const header = z.record(z.string(), z.json()).safeParse(json);
  if (!header.success) throw new Error("agent sent a malformed reply");
  return { header: header.data, end };
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right;
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left);
  joined.set(right, left.length);
  return joined;
}

/**
 * Bytes waiting for a socket to accept them. A Bun socket may accept only part of a write and reports the count,
 * so the rest stays queued until `flush` runs again on drain. Order is preserved. `idle` settles once the queue
 * is empty, which gives writers backpressure.
 */
class ByteQueue {
  private readonly chunks: Uint8Array[] = [];
  private readonly idleWaiters: Array<() => void> = [];

  constructor(private readonly writeSome: (bytes: Uint8Array) => number) {}

  push(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.flush();
  }

  flush(): void {
    for (let head = this.chunks[0]; head !== undefined; head = this.chunks[0]) {
      const written = this.writeSome(head);
      if (written < 0) throw new Error("socket is closed");
      if (written < head.length) {
        this.chunks[0] = head.subarray(written);
        return;
      }
      this.chunks.shift();
    }
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  idle(): Promise<void> {
    if (this.chunks.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }
}

async function pumpStream(
  stream: ReadableStream<Uint8Array>,
  connection: SandboxConnection,
): Promise<void> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      connection.receive(value);
    }
    connection.disconnect("agent closed its output");
  } catch (error) {
    connection.disconnect(
      `agent output failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function unknownFailure(message: string): AgentResult {
  return { ok: false, code: "unknown", message };
}

function abortedResult(): AgentResult {
  return { ok: false, code: "aborted", message: "aborted" };
}
