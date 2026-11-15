/**
 * The runner end to end against the fake Codex backend: real browsers, real agents, the real
 * proxy and grader, a scripted model. Needs `mise run bench:setup` and Patchright's Chromium.
 */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LedgerEntry } from "./proxy/proxy";
import type { RunRecord } from "./record";

const ROOT = new URL("../../", import.meta.url).pathname;

async function bench(...args: string[]) {
  const child = Bun.spawn(
    ["bun", "--no-env-file", "evals/src/bench.ts", "--upstream=fake", "--reps=1", ...args],
    {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const batch = /Batch: `([^`]+)`/.exec(stdout)?.[1];
  return { stdout, stderr, code, batch: batch ? join(ROOT, batch) : undefined };
}

const lines = async (path: string) =>
  (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry);

test("without a cap it prints the plan and the estimate and runs nothing", async () => {
  const run = await bench();
  expect(run.code).toBe(2);
  expect(run.stderr).toContain("Planned: 6 runs");
  expect(run.stderr).toContain("would make ~154 paid calls costing about $8.47");
  expect(run.stderr).toContain("pass --max-spend-usd=<cap>");
  expect(run.batch).toBeUndefined();
});

// timeout-justified: six agent runs, each launching its own Chromium; about 20 s on an idle Mac.
test("every arm completes both scenarios and is graded", async () => {
  const run = await bench("--max-spend-usd=5");
  expect(run.stderr).not.toContain("Error");
  expect(run.code).toBe(0);
  const report = z
    .object({
      comparison: z.object({
        arms: z.array(z.object({ arm: z.string(), runs: z.number(), successes: z.number() })),
      }),
      notRun: z.number(),
    })
    .parse(JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8")));
  expect(report.notRun).toBe(0);
  expect(report.comparison.arms).toEqual(
    [
      { arm: "quiet", runs: 2, successes: 2 },
      { arm: "browser-use", runs: 2, successes: 2 },
      { arm: "browser-use-pi", runs: 2, successes: 2 },
    ].map((expected) => expect.objectContaining(expected)),
  );
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  const routes = Object.fromEntries(ledger.map((entry) => [entry.arm, entry.route]));
  expect(routes).toEqual({
    quiet: "responses",
    "browser-use": "responses",
    "browser-use-pi": "codex",
  });
  expect(new Set(ledger.map((entry) => entry.effort))).toEqual(new Set(["medium"]));
  for (const entry of ledger) expect(entry).toMatchObject({ outcome: "ok", usageReported: true });
  const record = JSON.parse(
    await readFile(
      join(run.batch!, "runs", "003-invoice-table-browser-use-pi-r1", "run.json"),
      "utf8",
    ),
  ) as RunRecord;
  expect(record.grade).toMatchObject({
    acceptable: true,
    evidenceCorrect: true,
    outcome: "verified",
  });
}, 180_000);

test("a cap the first call could cross stops the batch before anything is spent", async () => {
  const run = await bench("--max-spend-usd=1");
  expect(run.code).toBe(3);
  expect(run.stderr).toContain("would take this run past its $1.00 spend cap");
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  expect(ledger).toEqual([
    expect.objectContaining({ outcome: "refused-cap", status: 402, usd: 0 }),
  ]);
  const record = JSON.parse(
    await readFile(join(run.batch!, "runs", "001-invoice-table-quiet-r1", "run.json"), "utf8"),
  ) as RunRecord;
  expect(record).toMatchObject({ failure: "spend-cap", model: { calls: 1, usd: 0 } });
  expect(run.stdout).toContain("1 of 6 planned runs; stopped by the spend cap, 5 not run.");
}, 60_000);
