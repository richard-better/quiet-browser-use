import { randomBytes } from "node:crypto";
import type { Socket, TCPSocketListener } from "bun";
import { z } from "zod";
import { SandboxConnection, type RawStream } from "./client";

/** Copies bytes between a sandbox stream and a host socket until either side ends. */
function splice(stream: RawStream, socket: Socket<SpliceState>) {
  socket.data.stream = stream;
  socket.data.writer = stream.writable.getWriter();
  for (const pending of socket.data.pending.splice(0)) void socket.data.writer.write(pending);
  void (async () => {
    try {
      for await (const chunk of stream.readable) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = socket.write(chunk.subarray(offset));
          if (written < 0) return;
          if (written === 0) await new Promise<void>((resolve) => (socket.data.onDrain = resolve));
          offset += written;
        }
      }
    } catch {
      // The sandbox side ended abnormally; close the host side below.
    }
    socket.end();
  })();
}

type SpliceState = {
  stream?: RawStream;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
  pending: Uint8Array[];
  /** Resumes copying to the host socket once it can take more bytes. */
  onDrain?: () => void;
};

const spliceHandlers = {
  data(socket: Socket<SpliceState>, chunk: Uint8Array) {
    if (socket.data.writer) void socket.data.writer.write(chunk).catch(() => socket.end());
    else socket.data.pending.push(chunk);
  },
  drain(socket: Socket<SpliceState>) {
    const resume = socket.data.onDrain;
    socket.data.onDrain = undefined;
    resume?.();
  },
  close(socket: Socket<SpliceState>) {
    // The host side ended after sending its last bytes. Closing the stream outright would drop
    // those bytes still queued for the sandbox, so end its writer once they are written.
    const { writer, stream } = socket.data;
    if (writer) void writer.close().catch(() => stream?.close());
    else stream?.close();
  },
  error(socket: Socket<SpliceState>) {
    socket.data.stream?.close();
  },
};

function spliceState(): SpliceState {
  return { pending: [] };
}

/**
 * Gives a sandbox's processes egress through the binary: keeps `size` connections parked on the
 * agent's egress listener and splices each one a sandbox client claims onto the egress proxy's
 * Unix listener for that sandbox, which names the client's principal.
 */
export class EgressBridge {
  private stopped = false;
  private parked = 0;
  /** Connections that reached the agent and wait for a client. */
  private readonly waiting = new Set<RawStream>();
  private established = 0;
  private readonly onEstablished: (() => void)[] = [];

  constructor(
    private readonly agentSocket: string,
    private readonly proxySocket: string,
    private readonly size = 8,
  ) {}

  start() {
    for (let index = 0; index < this.size; index++) void this.park();
    return this;
  }

  /** Resolves once the agent holds a full pool, so a client's first request finds a connection. */
  async ready() {
    while (this.established < this.size) {
      if (this.stopped) throw new Error("The egress bridge stopped.");
      await new Promise<void>((resolve) => this.onEstablished.push(resolve));
    }
  }

  /**
   * Stops parking and lets go of the connections no client has claimed. Spliced connections end
   * with their clients. Nothing here ever starts a sandbox: a reconnect only dials its socket.
   */
  stop() {
    this.stopped = true;
    for (const stream of this.waiting) stream.close();
    this.waiting.clear();
    this.notify();
  }

  private notify() {
    for (const resolve of this.onEstablished.splice(0)) resolve();
  }

  private async park(delay = 0): Promise<void> {
    if (this.stopped) return;
    if (delay) await Bun.sleep(delay);
    if (this.stopped) return;
    this.parked += 1;
    let claimed = false;
    let parked: RawStream | undefined;
    try {
      const { accepted, stream } = await SandboxConnection.parkEgress(this.agentSocket);
      if (this.stopped) {
        stream.close();
        this.parked -= 1;
        return;
      }
      parked = stream;
      this.waiting.add(stream);
      this.established += 1;
      this.notify();
      await accepted;
      this.waiting.delete(stream);
      claimed = true;
      this.parked -= 1;
      void this.park();
      await Bun.connect<SpliceState>({
        unix: this.proxySocket,
        data: spliceState(),
        socket: { ...spliceHandlers, open: (socket) => splice(stream, socket) },
      }).catch(() => stream.close());
    } catch {
      if (!claimed) {
        if (parked) {
          this.waiting.delete(parked);
          this.established -= 1;
        }
        this.parked -= 1;
        // The agent restarted or refused; try again shortly instead of spinning.
        void this.park(500);
      }
    }
  }
}

/** A DevTools client: its request head until admitted, then a spliced stream. */
type DevtoolsClient = SpliceState & { head: Uint8Array[]; admitted: boolean };

/**
 * A loopback endpoint Patchright can dial for a sandboxed Chromium's DevTools. Only WebSocket
 * requests under `/<secret>/devtools/` are forwarded, with the secret removed, each through a new
 * agent tunnel to Chromium's port inside the sandbox; other local processes cannot drive it.
 */
export class CdpBridge {
  private readonly secret = randomBytes(24).toString("base64url");
  private listener?: TCPSocketListener<DevtoolsClient>;

  constructor(
    private readonly agentSocket: string,
    private readonly port = 9222,
  ) {}

  start() {
    this.listener = Bun.listen<DevtoolsClient>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        ...spliceHandlers,
        open: (socket) => {
          socket.data = { ...spliceState(), head: [], admitted: false };
        },
        data: (socket, chunk) => {
          // Once the request is admitted, later bytes wait in `pending` until the tunnel opens.
          if (socket.data.admitted) return spliceHandlers.data(socket, chunk);
          socket.data.head.push(chunk);
          const head = Buffer.concat(socket.data.head);
          const end = head.indexOf("\r\n\r\n");
          if (end < 0) {
            if (head.byteLength > 16_384) socket.end();
            return;
          }
          const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
          const match = /^GET \/([^/ ]+)(\/devtools\/[^ ]*) HTTP\/1\.1$/u.exec(line);
          if (!match || match[1] !== this.secret) {
            socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          const rewritten = Buffer.concat([
            Buffer.from(`GET ${match[2]} HTTP/1.1`, "latin1"),
            head.subarray(head.indexOf("\r\n")),
          ]);
          socket.data.admitted = true;
          socket.data.head = [];
          socket.data.pending.push(rewritten);
          void SandboxConnection.openTunnel(this.agentSocket, this.port).then(
            (stream) => splice(stream, socket),
            () => socket.end(),
          );
        },
      },
    });
    return this;
  }

  /** The browser's DevTools WebSocket URL, routed through this bridge. */
  async browserEndpoint() {
    if (!this.listener) throw new Error("The CDP bridge is not started.");
    const stream = await SandboxConnection.openTunnel(this.agentSocket, this.port);
    const writer = stream.writable.getWriter();
    await writer.write(
      new TextEncoder().encode(
        `GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:${this.port}\r\n\r\n`,
      ),
    );
    let body: string;
    try {
      body = await readHttpBody(stream.readable);
    } finally {
      stream.close();
    }
    const { webSocketDebuggerUrl } = browserVersion.parse(JSON.parse(body));
    const path = new URL(webSocketDebuggerUrl).pathname;
    return `ws://127.0.0.1:${this.listener.port}/${this.secret}${path}`;
  }

  stop() {
    this.listener?.stop(true);
  }
}

/** Chrome's `/json/version` reply; only the browser's DevTools socket URL is used. */
const browserVersion = z.object({ webSocketDebuggerUrl: z.string() });

/** Reads one HTTP/1.1 response's body by its length; Chromium keeps the connection open. */
async function readHttpBody(readable: ReadableStream<Uint8Array>) {
  let received = Buffer.alloc(0);
  for await (const chunk of readable) {
    received = Buffer.concat([received, chunk]);
    const end = received.indexOf("\r\n\r\n");
    if (end < 0) continue;
    const head = received.subarray(0, end).toString("latin1");
    const length = /^content-length:\s*(\d+)\s*$/imu.exec(head)?.[1];
    if (length === undefined) throw new Error("The DevTools response has no length.");
    const body = received.subarray(end + 4);
    if (body.byteLength >= Number(length)) return body.subarray(0, Number(length)).toString();
  }
  throw new Error("The DevTools connection closed before its response.");
}
