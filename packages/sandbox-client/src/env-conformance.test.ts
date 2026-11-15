import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { SandboxExecutionEnv } from "./env";
import { startSandboxAgent, TEMP } from "./testing";

const agent = await startSandboxAgent();

afterAll(() => agent.close());

/** The agent reads files by path and reports no file changes, so these cases cannot hold. */
const unsupported = (name: string) =>
  name.startsWith("watch ") ||
  name === "binary reader keeps reading the file it opened after a rename";

const runner = {
  describe,
  expect,
  it: (name: string, run: () => Promise<void>, timeoutMs?: number) =>
    (unsupported(name) ? test.skip : test)(name, run, timeoutMs),
};

registerEnvConformance(runner, "SandboxExecutionEnv conformance", async (use) => {
  const root = await mkdtemp(join(TEMP, "sandbox-conformance-"));
  try {
    await use(
      new SandboxExecutionEnv({
        connection: agent.connection,
        id: "sandbox-conformance",
        cwd: root,
        policy: { read: [root, TEMP], write: [root, TEMP] },
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
