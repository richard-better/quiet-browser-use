import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "@quietlabs/development-support/settled-test";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { publishedSandboxAgent } from "./agent";
import { SandboxLifecycleClient } from "./lifecycle";
import { EgressBridge } from "./bridges";
import { contextWithSignal } from "./context";
import { countedSandboxLeases, startListeningSandboxAgent, TEMP } from "./testing";

/*
 * What a retained environment does with an instance's lifetime, against a real agent: leases here
 * are counted by hand, and the state machine behind real ones has its own tests.
 */

setDefaultTimeout(20_000);

const encoder = new TextEncoder();

describe("an environment under leases", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  async function fixture() {
    const agent = await startListeningSandboxAgent();
    const cwd = await mkdtemp(join(TEMP, "leases-"));
    const counted = countedSandboxLeases();
    const access = publishedSandboxAgent(agent.socketPath, { leases: counted.leases });
    const sandbox = {
      env: access.env({
        id: "leases",
        cwd,
        policy: { read: ["/"], write: [cwd] },
        env: { PATH: "/usr/bin:/bin" },
      }),
      access,
      cwd,
      ...counted,
    };
    cleanup = async () => {
      access.close();
      await agent.close();
      await rm(cwd, { recursive: true, force: true });
    };
    return sandbox;
  }

  test("a spawned process pins the instance until it has exited and its output drained", async () => {
    const { env, state } = await fixture();
    let output = "";
    let liveAtLastOutput = 0;
    const child = env.spawn(["/bin/sh", "-c", 'read line; echo "got $line"'], {
      onOutput: (chunk) => {
        output += new TextDecoder().decode(chunk);
        liveAtLastOutput = state.live;
      },
    });
    expect((await child.write(encoder.encode("hello\n"))).ok).toBe(true);
    const exited = await child.exited;
    expect(exited).toMatchObject({ ok: true, value: { exitCode: 0 } });
    expect(output).toBe("got hello\n");
    expect(liveAtLastOutput).toBe(1);
    expect(state.live).toBe(0);
  });

  test("cancelling a process keeps its pin until the agent has settled the cancel", async () => {
    const { env, state } = await fixture();
    const controller = new AbortController();
    const seen = Promise.withResolvers<void>();
    const child = env.spawn(["/bin/sh", "-c", "echo up; exec sleep 30"], {
      signal: controller.signal,
      onOutput: () => seen.resolve(),
    });
    await seen.promise;
    expect(state.live).toBe(1);
    controller.abort();
    expect(state.live).toBe(1);
    expect(await child.exited).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(state.live).toBe(0);
  });

  test("writing to a process that has exited fails without asking for an instance", async () => {
    const { env, state } = await fixture();
    const child = env.spawn(["/bin/sh", "-c", "exit 0"]);
    await child.exited;
    const acquiredBefore = state.acquired;
    const written = await child.write(encoder.encode("too late\n"));
    expect(written.ok).toBe(false);
    expect(state.acquired).toBe(acquiredBefore);
  });

  test("an exec's pin covers its output, and its timeout does not count the instance's start", async () => {
    const { env, state } = await fixture();
    const started = Promise.withResolvers<void>();
    state.gate = started.promise;
    const run = env.exec("echo hi", { timeout: 1 }, contextWithSignal(undefined));
    // Well past the timeout while the instance is still starting.
    await Bun.sleep(1_200);
    state.gate = undefined;
    started.resolve();
    const result = await run;
    expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
    expect(state.live).toBe(0);
  });

  test("cancelling while an instance starts settles at once and runs nothing", async () => {
    const { env, state, cwd } = await fixture();
    state.gate = new Promise(() => {});
    const controller = new AbortController();
    const marker = join(cwd, "ran");
    const run = env.run(["/usr/bin/touch", marker], { signal: controller.signal });
    controller.abort();
    expect(await run).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(state.live).toBe(0);
  });

  test("an environment retained across a retirement uses the new instance's connection", async () => {
    const { env, state, access } = await fixture();
    const context = contextWithSignal(undefined);
    expect((await env.exists("/", context)).ok).toBe(true);
    const lease = await access.lease();
    const first = await access.connection(lease);
    lease?.release();

    state.generation = 2;
    expect((await env.exists("/", context)).ok).toBe(true);
    expect(first.closed).toBe(true);

    // An operation still naming the retired generation cannot reach the new instance.
    await expect(
      access.connection({ generation: 1, verify: async () => {}, release() {} }),
    ).rejects.toThrow("replaced");
  });
});

describe("an egress bridge", () => {
  test("holds its pool when ready and lets go of it when stopped", async () => {
    const port = await freePort();
    const agent = await startListeningSandboxAgent([
      "--egress-listen",
      `127.0.0.1:${port}`,
      "--egress-wait-ms",
      "200",
    ]);
    const proxy = join(await mkdtemp(join(TEMP, "bridge-proxy-")), "proxy.sock");
    const clients: string[] = [];
    const server = Bun.listen<undefined>({
      unix: proxy,
      socket: {
        open: (socket) => void socket.write("through the bridge"),
        data: (_socket, data) => void clients.push(data.toString()),
      },
    });
    const bridge = new EgressBridge(agent.socketPath, proxy, 2).start();
    try {
      await bridge.ready();
      expect(await readClient(port)).toBe("through the bridge");

      bridge.stop();
      // The pool is gone, so a client now finds nothing and is closed when its wait ends.
      await Bun.sleep(100);
      expect(await readClient(port)).toBe("");
    } finally {
      bridge.stop();
      server.stop(true);
      await agent.close();
    }
  });

  test("waiting for a bridge that stopped before its pool formed fails", async () => {
    const missing = join(TEMP, `no-agent-${process.pid}.sock`);
    const bridge = new EgressBridge(missing, missing, 1).start();
    const ready = bridge.ready();
    bridge.stop();
    await expect(ready).rejects.toThrow("stopped");
  });
});

async function freePort() {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

/** Connects as a sandbox client and returns everything received until the connection ends. */
function readClient(port: number) {
  return new Promise<string>((resolve) => {
    let received = "";
    const socket = connect(port, "127.0.0.1");
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received) socket.destroy();
    });
    socket.on("close", () => resolve(received));
    socket.on("error", () => resolve(received));
  });
}

describe("a lifecycle answer interrupted on its way back", () => {
  /** A supervisor that grants, but stalls partway through the grant's body. */
  async function stallingSupervisor() {
    const directory = await mkdtemp(join(TEMP, "stalling-"));
    const socket = join(directory, "lifecycle.sock");
    const requested = new Map<string, string>();
    const released: string[] = [];
    const reached = Promise.withResolvers<void>();
    // eslint-disable-next-line anti-slop/no-bare-test-server -- a private Unix socket, which no stray request can reach
    const server = Bun.serve({
      unix: socket,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        const body = z.object({ requestId: z.string() }).parse(await request.json());
        if (pathname === "/v1/release") {
          released.push(body.requestId);
          return new Response(null, { status: 204 });
        }
        requested.set(pathname, body.requestId);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"boot":"b",'));
              reached.resolve();
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    cleanupServer = async () => {
      await server.stop(true);
      await rm(directory, { recursive: true, force: true });
    };
    return { socket, requested, released, reached };
  }

  let cleanupServer: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanupServer?.();
    cleanupServer = undefined;
  });

  test("an acquire abandoned there releases what it may have been granted", async () => {
    const { socket, requested, released, reached } = await stallingSupervisor();
    const client = new SandboxLifecycleClient(socket, "credential");
    const controller = new AbortController();
    const acquiring = client.leases("code").acquire(controller.signal);
    await reached.promise;
    // Long enough for the client to have the headers and be reading the body.
    await Bun.sleep(200);
    controller.abort(new Error("gave up"));
    await expect(acquiring).rejects.toThrow();
    await until(() => released.length === 1);
    expect(released).toEqual([requested.get("/v1/acquire")!]);
  });

  test("an observation abandoned there releases too", async () => {
    const { socket, requested, released, reached } = await stallingSupervisor();
    const client = new SandboxLifecycleClient(socket, "credential");
    const controller = new AbortController();
    const observing = client.leases("code").observe(controller.signal);
    await reached.promise;
    // Long enough for the client to have the headers and be reading the body.
    await Bun.sleep(200);
    controller.abort(new Error("gave up"));
    await expect(observing).rejects.toThrow();
    await until(() => released.length === 1);
    expect([...requested.values()]).toEqual(released);
  });
});

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 400 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}
