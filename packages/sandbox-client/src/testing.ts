import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildNativeHelper } from "@quietlabs/development-support/native-helper";
import { SandboxConnection } from "./client";
import type { SandboxLease, SandboxLeases } from "./lifecycle";

const repository = resolve(import.meta.dir, "../../..");

/** The real temp directory, so macOS `/var` links do not leak into expected paths. */
export const TEMP = realpathSync(tmpdir());

/**
 * Builds current sources outside Rust tests' target directory and returns a copy that no later
 * build relinks while another suite's agent runs from it.
 */
export function sandboxAgentPath() {
  const configured = process.env.QUIET_SANDBOX_DAEMON;
  if (configured) return configured;
  return buildNativeHelper({
    repository,
    target: resolve(repository, "target/test-helpers/sandbox-daemon"),
    crate: "quiet-sandbox-daemon",
    binary: "quiet-sandbox-daemon",
  });
}

/** Starts an unconfined agent over stdio and checks its protocol version. */
export async function startSandboxAgent() {
  const agent = Bun.spawn([sandboxAgentPath(), "--stdio", "--unconfined"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const connection = SandboxConnection.fromSubprocess(agent);
  const hello = await connection.request("hello", { protocol: 1 });
  if (!hello.ok) throw new Error(`The sandbox agent refused hello: ${hello.message}`);
  return {
    connection,
    close: () => {
      connection.close();
      agent.kill();
    },
  };
}

/**
 * An unconfined agent listening on a Unix socket, for `tunnel` and `egress` connections. `extra` is passed through
 * (for example `--egress-listen`).
 */
export async function startListeningSandboxAgent(extra: string[] = []) {
  const directory = await mkdtemp(join(TEMP, "agent-"));
  const socketPath = join(directory, "agent.sock");
  const agent = Bun.spawn([sandboxAgentPath(), "--listen", socketPath, "--unconfined", ...extra], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  // The socket file appears when the agent binds it, a moment before it listens, so wait for a
  // connection to succeed rather than for the file.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const probe = await SandboxConnection.connectUnix(socketPath).catch(() => undefined);
    if (probe) {
      probe.close();
      break;
    }
    if (agent.exitCode !== null || Date.now() > deadline) {
      agent.kill();
      throw new Error("The sandbox agent did not start listening.");
    }
    await Bun.sleep(10);
  }
  return {
    socketPath,
    close: async () => {
      agent.kill();
      await agent.exited;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

type LeaseCounts = {
  generation: number;
  acquired: number;
  live: number;
  /** Observations asked for. */
  observed: number;
  /** Operations that asked to stay on an instance they began on. */
  joined: number;
  /** Observing finds nothing while this is set. */
  stopped?: boolean;
  /** When set, an acquire waits for this; a signal still cancels it. */
  gate?: Promise<void>;
};

/** Leases counted by hand, for what a consumer does with an instance's lifetime. */
export function countedSandboxLeases() {
  const state: LeaseCounts = { generation: 1, acquired: 0, live: 0, observed: 0, joined: 0 };
  const pin = (generation: number): SandboxLease => {
    state.live += 1;
    let released = false;
    return {
      generation,
      verify: async () => {
        if (generation !== state.generation) throw new Error("This instance has been replaced.");
      },
      release: () => {
        if (released) return;
        released = true;
        state.live -= 1;
      },
    };
  };
  const leases: SandboxLeases = {
    acquire: async (signal) => {
      signal?.throwIfAborted();
      state.acquired += 1;
      if (state.gate) {
        const cancelled = new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
        await Promise.race([state.gate, cancelled]);
      }
      return pin(state.generation);
    },
    observe: async () => {
      state.observed += 1;
      return state.stopped ? undefined : pin(state.generation);
    },
    join: async (generation) => {
      state.joined += 1;
      return state.stopped || generation !== state.generation ? undefined : pin(generation);
    },
    state: async () => (state.stopped ? "stopped" : "ready"),
  };
  return { state, leases };
}
