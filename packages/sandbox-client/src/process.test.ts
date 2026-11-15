import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "@quietlabs/development-support/settled-test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { contextWithSignal } from "./context";
import { SandboxExecutionEnv } from "./env";
import { startSandboxAgent, TEMP } from "./testing";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// These tests start a sandbox agent and a second process; allow for parallel suite load.
setDefaultTimeout(15_000);

describe("spawned processes", () => {
  let root: string | undefined;
  let close: (() => void) | undefined;
  afterEach(async () => {
    close?.();
    close = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function environment(): Promise<SandboxExecutionEnv> {
    root = await mkdtemp(join(TEMP, "sandbox-process-"));
    const agent = await startSandboxAgent();
    close = agent.close;
    return new SandboxExecutionEnv({
      connection: agent.connection,
      id: "process-test",
      cwd: root,
      policy: { read: [TEMP], write: [root] },
    });
  }

  test("keeps stdin open until it is closed", async () => {
    const env = await environment();
    const output: string[] = [];
    const process = env.spawn(["/bin/cat"], {
      onOutput: (chunk) => output.push(decoder.decode(chunk)),
    });
    expect((await process.write(encoder.encode("hello\n"))).ok).toBe(true);
    expect((await process.write(encoder.encode("world\n"))).ok).toBe(true);
    expect((await process.close()).ok).toBe(true);
    expect(await process.exited).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(output.join("")).toBe("hello\nworld\n");
  });

  test("labels each chunk with its pipe when output is split", async () => {
    const env = await environment();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const process = env.spawn(["/bin/sh", "-c", "echo out; echo err >&2; exit 4"], {
      split: true,
      onOutput: (chunk, stream) => {
        const target = stream === "stderr" ? stderr : stdout;
        target.push(decoder.decode(chunk));
      },
    });
    expect(await process.exited).toEqual({ ok: true, value: { exitCode: 4 } });
    expect(stdout.join("")).toBe("out\n");
    expect(stderr.join("")).toBe("err\n");
  });

  test("merged output carries no pipe label", async () => {
    const env = await environment();
    const streams = new Set<string | undefined>();
    const process = env.spawn(["/bin/sh", "-c", "echo out; echo err >&2"], {
      onOutput: (_chunk, stream) => streams.add(stream),
    });
    await process.exited;
    expect([...streams]).toEqual([undefined]);
  });

  test("writes fail once the process has exited", async () => {
    const env = await environment();
    const process = env.spawn(["/usr/bin/true"]);
    expect(await process.exited).toEqual({ ok: true, value: { exitCode: 0 } });
    const late = await process.write(encoder.encode("late"));
    expect(late.ok).toBe(false);
  });

  test("aborting kills the process and settles as aborted", async () => {
    const env = await environment();
    const controller = new AbortController();
    const process = env.spawn(["/bin/cat"], { signal: controller.signal });
    controller.abort();
    const exited = await process.exited;
    expect(exited.ok).toBe(false);
    if (exited.ok) throw new Error("expected an error");
    expect(exited.error.code).toBe("aborted");
  });

  test("environment cleanup stops running spawned processes", async () => {
    const env = await environment();
    const process = env.spawn(["/bin/cat"], { signal: contextWithSignal(undefined).abortSignal });
    await env.cleanup(contextWithSignal(undefined));
    const exited = await process.exited;
    expect(exited.ok).toBe(false);
  });
});
