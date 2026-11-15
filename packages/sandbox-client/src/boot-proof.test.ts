import { z } from "zod";
import { SandboxAgent } from "./agent";
import { processIdentitySchema } from "./process-proof";
import { FrameDecoder, encodeFrame } from "./frames";
import { expect, test } from "@quietlabs/development-support/settled-test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { SandboxConnection } from "./client";
import { sandboxAgentPath, TEMP } from "./testing";

const binary = sandboxAgentPath();

test("C7 C10 C19: a real exec waits for durable acknowledgement before applying its command environment", async () => {
  const root = await mkdtemp(join(TEMP, "boot-barrier-"));
  const marker = join(root, "ran");
  const child = Bun.spawn([binary, "--stdio", "--unconfined"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const connection = SandboxConnection.fromSubprocess(child);
  let sawSpawn = false;
  try {
    const result = await connection.request(
      "exec",
      {
        argv: ["/bin/sh", "-c", 'printf "%s" "$TOKEN" > "$1"', "quiet-test", marker],
        cwd: root,
        env: { TOKEN: "only-after-ack" },
        policy: { read: [root], write: [root] },
        barrier: true,
      },
      {
        async onSpawn(record) {
          sawSpawn = true;
          expect(record.process.pid).toBeGreaterThan(0);
          expect(record.sid).toBe(record.process.pid);
          expect(await Bun.file(marker).exists()).toBe(false);
        },
      },
    );
    expect(sawSpawn).toBe(true);
    expect(result.ok).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("only-after-ack");
  } finally {
    connection.close();
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
});

test("C8: refusing a real spawned record cancels the blocked child and never acknowledges it", async () => {
  const root = await mkdtemp(join(TEMP, "boot-refuse-"));
  const marker = join(root, "ran");
  const child = Bun.spawn([binary, "--stdio", "--unconfined"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const connection = SandboxConnection.fromSubprocess(child);
  let refused = false;
  try {
    const result = await connection.request(
      "exec",
      {
        argv: ["/usr/bin/touch", marker],
        cwd: root,
        env: {},
        policy: { read: [root], write: [root] },
        barrier: true,
      },
      {
        onSpawn() {
          refused = true;
          throw new Error("durable record refused");
        },
      },
    );
    expect(refused).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "aborted" });
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    connection.close();
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
});

test("C6: only a barrier hello matching the actual child and Runtime observation domain is trusted", async () => {
  const child = Bun.spawn([binary, "--stdio", "--unconfined"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const real = SandboxConnection.fromSubprocess(child);
  try {
    const reply = await real.request("hello", { protocol: 1 });
    if (!reply.ok) throw new Error(reply.message);
    const greeting = z.record(z.string(), z.json()).parse(reply.value);
    const process = processIdentitySchema.parse(greeting.process);
    for (const mismatch of ["none", "barrier", "child", "boot", "namespace"] as const) {
      const value = { ...greeting };
      if (mismatch === "barrier") delete value.spawnBarrier;
      const decoder = new FrameDecoder();
      const connection = new SandboxConnection({
        write(bytes) {
          for (const { header } of decoder.push(bytes))
            queueMicrotask(() =>
              connection.receive(encodeFrame({ id: header.id!, type: "result", value })),
            );
        },
        end() {},
      });
      const agent = new SandboxAgent({
        open: async () => ({
          connection,
          close: () => connection.close(),
          process: {
            pid: mismatch === "child" ? child.pid + 1 : child.pid,
            exited: child.exited.then(() => {}),
            kill() {},
            localObserver: {
              ...process,
              osBootId: mismatch === "boot" ? "other" : process.osBootId,
              pidns: mismatch === "namespace" ? "other" : process.pidns,
            },
          },
        }),
      });
      const opened = await agent.connection();
      expect(agent.localOrigin(opened)).toEqual(mismatch === "none" ? process : undefined);
      connection.close();
    }
  } finally {
    real.close();
    child.kill();
    await child.exited;
  }
});
