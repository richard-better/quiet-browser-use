/**
 * The runner end to end against the fake Codex backend: real browsers, real agents, the real
 * proxy and grader, a scripted model. Needs `mise run bench:setup` and Patchright's Chromium.
 */
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LedgerEntry } from "./proxy/proxy";
import type { RunRecord } from "./record";
import { SCENARIOS } from "./scenarios";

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
  // Every family, three arms, one repetition: 12 Quiet runs at 25 calls, 24 competitor runs at 26.
  expect(run.stderr).toContain("Planned: 36 runs");
  expect(run.stderr).toContain("would make ~924 paid calls costing about $50.82");
  expect(run.stderr).toContain("pass --max-spend-usd=<cap>");
  expect(run.batch).toBeUndefined();
});

// timeout-justified: 36 agent runs, each launching its own Chromium; about 75 s at a load average of 46.
test("every arm completes every family and is graded", async () => {
  const run = await bench("--max-spend-usd=5");
  expect(run.stderr).not.toContain("Error");
  expect(run.code).toBe(0);
  const report = z
    .object({
      comparison: z.object({
        arms: z.array(z.object({ arm: z.string(), runs: z.number(), successes: z.number() })),
        scenarios: z.array(
          z.object({
            arm: z.string(),
            scenario: z.string(),
            runs: z.number(),
            successes: z.number(),
          }),
        ),
      }),
      notRun: z.number(),
    })
    .parse(JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8")));
  expect(report.notRun).toBe(0);
  expect(report.comparison.arms).toEqual(
    [
      { arm: "quiet", runs: 12, successes: 12 },
      { arm: "browser-use", runs: 12, successes: 12 },
      { arm: "browser-use-pi", runs: 12, successes: 12 },
    ].map((expected) => expect.objectContaining(expected)),
  );
  expect(
    report.comparison.scenarios
      .filter((summary) => summary.successes !== 1)
      .map((summary) => `${summary.scenario}/${summary.arm}`),
  ).toEqual([]);
  expect(new Set(report.comparison.scenarios.map((summary) => summary.scenario))).toEqual(
    new Set(SCENARIOS),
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
  // The long article's first page (about 43 KB) reaches Quiet's model once, then leaves its
  // requests when the search that supersedes it arrives.
  const article = ledger
    .filter((entry) => entry.arm === "quiet" && entry.scenario === "long-article")
    .map((entry) => entry.requestBytes);
  expect(Math.max(...article)).toBeGreaterThan(50_000);
  expect(article.at(-1)!).toBeLessThan(20_000);
  // Quiet's tools offer only the identity its runs are admitted with, so no open is refused.
  const quietRuns = (await readdir(join(run.batch!, "runs"))).filter((name) =>
    name.includes("-quiet-"),
  );
  expect(quietRuns).toHaveLength(12);
  for (const name of quietRuns) {
    const steps = (await readFile(join(run.batch!, "runs", name, "quiet-trace.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => z.object({ input: z.json(), result: z.json() }).parse(JSON.parse(line)));
    expect(steps[0]?.input).toMatchObject({ operation: "open", identity: "temporary" });
    expect(
      steps.filter((step) =>
        JSON.stringify(step.result).includes("not authorized for that identity"),
      ),
    ).toEqual([]);
  }
  // Quiet's screenshot reaches the model as an image, where the scripted model finds the rectangle.
  const canvas = join(
    run.batch!,
    "runs",
    quietRuns.find((name) => name.includes("-canvas-"))!,
  );
  const requests = await Promise.all(
    (await readdir(join(canvas, "model")))
      .filter((name) => name.endsWith("-request.json"))
      .map((name) => readFile(join(canvas, "model", name), "utf8")),
  );
  expect(requests.some((body) => body.includes('"type":"input_image"'))).toBe(true);
  const record = JSON.parse(
    await readFile(
      join(run.batch!, "runs", "012-invoice-table-browser-use-pi-r1", "run.json"),
      "utf8",
    ),
  ) as RunRecord;
  expect(record.grade).toMatchObject({
    acceptable: true,
    evidenceCorrect: true,
    outcome: "verified",
  });
}, 600_000);

test("a cap the first call could cross stops the batch before anything is spent", async () => {
  const run = await bench("--max-spend-usd=1");
  expect(run.code).toBe(3);
  expect(run.stderr).toContain("would take this run past its $1.00 spend cap");
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  expect(ledger).toEqual([
    expect.objectContaining({ outcome: "refused-cap", status: 402, usd: 0 }),
  ]);
  const record = JSON.parse(
    await readFile(join(run.batch!, "runs", "001-long-article-quiet-r1", "run.json"), "utf8"),
  ) as RunRecord;
  expect(record).toMatchObject({ failure: "spend-cap", model: { calls: 1, usd: 0 } });
  expect(run.stdout).toContain("1 of 36 planned runs; stopped by the spend cap, 35 not run.");
}, 60_000);
