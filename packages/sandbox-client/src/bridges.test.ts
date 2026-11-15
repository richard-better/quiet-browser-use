import { afterAll, expect, test } from "bun:test";
import type { Socket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { startListeningSandboxAgent, TEMP } from "./testing";
import { CdpBridge, EgressBridge } from "./bridges";

const directory = mkdtempSync(join(TEMP, "sandbox-bridges-"));
const egressPort = await freePort();
const agent = await startListeningSandboxAgent(["--egress-listen", `127.0.0.1:${egressPort}`]);
// Stands in for Chromium's DevTools endpoint inside the sandbox.
const devtools = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/json/version")
      return Response.json({
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/abc`,
      });
    if (url.pathname === "/devtools/browser/abc" && server.upgrade(request)) return;
    return new Response("not found", { status: 404 });
  },
  websocket: {
    message: (socket, message) => {
      // A reply larger than the host's socket buffers, as a page's snapshot or screenshot can be.
      if (message === "large") socket.send(Buffer.alloc(32 * 1024 * 1024, "x"));
      else socket.send(`cdp ${message}`);
    },
  },
});

async function freePort() {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

afterAll(async () => {
  devtools.stop(true);
  await agent.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a sandbox client's egress reaches the proxy listener through a parked connection", async () => {
  const proxySocket = join(directory, "egress-code.sock");
  const proxy = Bun.listen({
    unix: proxySocket,
    socket: { data: (socket, chunk) => void socket.write(`proxied ${Buffer.from(chunk)}`) },
  });
  const bridge = new EgressBridge(agent.socketPath, proxySocket, 2).start();
  try {
    const reply = Promise.withResolvers<string>();
    await Bun.sleep(200);
    await Bun.connect({
      hostname: "127.0.0.1",
      port: egressPort,
      socket: {
        open: (socket) => void socket.write("CONNECT example.com:443"),
        data: (_socket, chunk) => reply.resolve(Buffer.from(chunk).toString()),
      },
    });
    expect(await reply.promise).toBe("proxied CONNECT example.com:443");
  } finally {
    bridge.stop();
    proxy.stop(true);
  }
});

test("a reply the proxy sends and closes at once reaches the sandbox client whole", async () => {
  const proxySocket = join(directory, "egress-truncate.sock");
  const reply = Buffer.alloc(8 * 1024 * 1024, "x");
  // Sends the reply as the socket accepts it and ends right behind the last byte.
  const sendAndEnd = (socket: Socket<{ offset: number }>) => {
    while (socket.data.offset < reply.byteLength) {
      const written = socket.write(reply.subarray(socket.data.offset));
      if (written <= 0) return;
      socket.data.offset += written;
    }
    socket.end();
  };
  const proxy = Bun.listen<{ offset: number }>({
    unix: proxySocket,
    socket: {
      open: (socket) => {
        socket.data = { offset: 0 };
        sendAndEnd(socket);
      },
      drain: sendAndEnd,
      data() {},
    },
  });
  // Its own agent, so connections the other tests left parked cannot be claimed here.
  const port = await freePort();
  const ownAgent = await startListeningSandboxAgent(["--egress-listen", `127.0.0.1:${port}`]);
  const bridge = new EgressBridge(ownAgent.socketPath, proxySocket, 2).start();
  try {
    await Bun.sleep(200);
    const received = Promise.withResolvers<number>();
    let length = 0;
    await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data: (_socket, chunk) => void (length += chunk.byteLength),
        close: () => received.resolve(length),
      },
    });
    expect(await received.promise).toBe(reply.byteLength);
  } finally {
    bridge.stop();
    proxy.stop(true);
    await ownAgent.close();
  }
});

test("Patchright's DevTools socket reaches the sandbox only with the bridge's secret", async () => {
  const bridge = new CdpBridge(agent.socketPath, devtools.port).start();
  try {
    const endpoint = await bridge.browserEndpoint();
    expect(endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[\w-]{32}\/devtools\/browser\/abc$/u);
    const socket = new WebSocket(endpoint);
    const reply = Promise.withResolvers<string>();
    socket.onopen = () => socket.send("ping");
    socket.onmessage = (event) => reply.resolve(String(event.data));
    expect(await reply.promise).toBe("cdp ping");
    socket.close();
    const forged = endpoint.replace(/\/[\w-]{32}\//u, "/wrong-secret/");
    const refused = await fetch(forged.replace("ws://", "http://")).catch((error) => error);
    expect(refused instanceof Response ? refused.status : 403).toBe(403);
  } finally {
    bridge.stop();
  }
});

test("a DevTools reply reaches a client that falls behind reading it", async () => {
  const bridge = new CdpBridge(agent.socketPath, devtools.port).start();
  try {
    const url = new URL(await bridge.browserEndpoint());
    const size = 32 * 1024 * 1024;
    const received = Promise.withResolvers<number>();
    let length = 0;
    // A raw WebSocket client that stops reading for a while, as Patchright does when its event
    // loop is busy, so the host socket's buffers fill and the bridge has to wait for them to drain.
    const client = connect(Number(url.port), "127.0.0.1", () => {
      client.write(
        `GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\n` +
          "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
      );
      // A masked text frame "large" with an all-zero mask.
      client.write(Buffer.concat([Buffer.from([0x81, 0x85, 0, 0, 0, 0]), Buffer.from("large")]));
      client.pause();
      setTimeout(() => client.resume(), 1_000);
    });
    client.on("data", (chunk) => {
      length += chunk.byteLength;
      if (length >= size) received.resolve(length);
    });
    const timeout = Bun.sleep(10_000).then(() => length);
    expect(await Promise.race([received.promise, timeout])).toBeGreaterThanOrEqual(size);
    client.destroy();
  } finally {
    bridge.stop();
  }
}, 20_000);
