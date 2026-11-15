import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const pinned = spawnSync("mise", ["which", "bun"], { cwd: root, encoding: "utf8" });
assert.equal(pinned.status, 0, pinned.stderr);
const bun = pinned.stdout.trim();

for (const script of [
  "fixture/run-fixture.ts",
  "fixture/run-procedure.ts",
  "fixture/run-standard.ts",
  "jev/run-jev.ts",
])
  test(`${script} estimates before credentials or browser resources`, () => {
    const directory = mkdtempSync(join(tmpdir(), "browser-paid-preflight-"));
    try {
      const args: string[] = [];
      const expectedFiles: string[] = [];
      if (script === "fixture/run-standard.ts") {
        const dataset = join(directory, "public-tasks.json");
        writeFileSync(
          dataset,
          JSON.stringify([
            {
              task_id: "preflight",
              website: "https://example.com",
              task_description: "Open Help",
              reference_length: 1,
            },
          ]),
        );
        args.push(dataset, "preflight");
        expectedFiles.push("public-tasks.json");
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TMPDIR: directory,
        QUIET_BROWSER_EVAL_ENV: join(directory, "missing.env"),
        QUIET_EVAL_ENV_FILE: join(directory, "missing.env"),
      };
      for (const name of [
        "QUIET_MAX_SPEND_USD",
        "GEMINI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENCODE_API_KEY",
        "TYPESAFE_API_KEY",
        "TYPESAFE_AI_API_KEY",
      ])
        delete env[name];
      const result = spawnSync(
        bun,
        ["--no-env-file", join(root, "packages/browser/evals", script), ...args],
        {
          cwd: directory,
          env,
          encoding: "utf8",
          timeout: 15000,
        },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /paid calls costing about \$/u);
      assert.deepEqual(readdirSync(directory).sort(), expectedFiles);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
