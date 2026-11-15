import { afterEach, describe, expect, test } from "@quietlabs/development-support/settled-test";
import { connect, type Socket } from "node:net";
import { SandboxConnection } from "./client";
import { startListeningSandboxAgent } from "./testing";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Reads from a stream until at least `length` bytes have arrived. */
async function readAtLeast(stream: ReadableStream<Uint8Array>, length: number): Promise<string> {
  const reader = stream.getReader();
  let text = "";
  while (text.length < length) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  reader.releaseLock();
  return text;
}

/** A loopback port with nothing listening on it. */
function closedPort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/** Connects a plain TCP client, retrying while the agent's egress listener starts. */
async function connectClient(port: number): Promise<Socket> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => resolve(socket));
        socket.once("error", reject);
      });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(20);
    }
  }
}

describe("tunnel connections", () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const run of cleanup.splice(0).reverse()) await run();
  });

  test("carries bytes both ways to a loopback port inside the sandbox", async () => {
    const echo = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket, data) => void socket.write(data) },
    });
    cleanup.push(() => echo.stop(true));
    const agent = await startListeningSandboxAgent();
    cleanup.push(agent.close);

    const stream = await SandboxConnection.openTunnel(agent.socketPath, echo.port);
    const writer = stream.writable.getWriter();
    await writer.write(encoder.encode("hello tunnel"));
    writer.releaseLock();
    expect(await readAtLeast(stream.readable, 12)).toBe("hello tunnel");
    stream.close();
  });

  test("rejects when the agent cannot connect to the port", async () => {
    const agent = await startListeningSandboxAgent();
    cleanup.push(agent.close);
    await expect(SandboxConnection.openTunnel(agent.socketPath, closedPort())).rejects.toThrow();
  });
});

describe("egress connections", () => {
  let cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const run of cleanup.splice(0).reverse()) await run();
  });

  test("pairs a local client with a parked connection", async () => {
    const egressPort = closedPort();
    const agent = await startListeningSandboxAgent(["--egress-listen", `127.0.0.1:${egressPort}`]);
    cleanup.push(agent.close);

    const { accepted, stream } = await SandboxConnection.parkEgress(agent.socketPath);
    const client = await connectClient(egressPort);
    cleanup.push(() => void client.destroy());
    client.write("ping!");
    await accepted;

    const writer = stream.writable.getWriter();
    await writer.write(encoder.encode("pong!"));
    writer.releaseLock();
    const received = await new Promise<string>((resolve) => {
      client.once("data", (data) => resolve(data.toString()));
    });
    expect(received).toBe("pong!");
    expect(await readAtLeast(stream.readable, 5)).toBe("ping!");
    stream.close();
  });
});
