import { expect, test } from "@quietlabs/development-support/settled-test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const transport of ["sse", "websocket"] as const) {
  for (const scenario of ["success", "insufficient"] as const) {
    test(`the real Codex SDK ${transport} ${scenario} path respects the budget using recorded provider events`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "recorded-codex-budget-"));
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "fixtures", "replay-codex.ts"),
          transport,
          scenario,
          directory,
        ],
        { stdout: "pipe", stderr: "pipe", env: { NODE_ENV: "test" } },
      );
      const watchdog = setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 8000);
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        expect(JSON.parse(stdout)).toMatchObject({ verified: true, transport, scenario });
      } finally {
        clearTimeout(watchdog);
        if (child.exitCode === null) {
          child.kill();
          await child.exited;
        }
        await rm(directory, { recursive: true, force: true });
      }
    }, 15_000);
  }
}
