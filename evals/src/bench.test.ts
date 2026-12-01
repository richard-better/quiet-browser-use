/**
 * The runner end to end against the fake Codex backend: real browsers, real agents, the real
 * proxy and grader, a scripted model. Needs `mise run bench:setup` and Patchright's Chromium.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";
import { gitBlobId, readSelection } from "./online-mind2web/dataset";
import type { Look } from "./online-mind2web/observer";
import type { LedgerEntry } from "./proxy/proxy";
import type { RunRecord } from "./record";
import { combineBatches } from "./report-batches";
import { replayQuietRun } from "./replay";
import { SCENARIOS } from "./scenarios";
import { responsesRequest, toCodexRequest } from "./codex/protocol";

const ROOT = new URL("../../", import.meta.url).pathname;

async function bench(...args: string[]) {
  const child = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "evals/src/bench.ts",
      "--upstream=fake",
      // The competitors speak only the Responses API, which the Codex fake serves.
      "--model=gpt-6.1-sol",
      "--reps=1",
      // Host-load admission is tested in pool.test.ts; unrelated work must not stall these tests.
      "--max-load=1000",
      // One run at a time unless a test asks for more; a later --concurrency wins.
      "--concurrency=1",
      ...args,
    ],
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

/** A ledger row's cells, trimmed of the table's padding. */
const cellsOf = (row: string) =>
  row
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());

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

/** The most runs whose arms were going on at the same moment. */
function mostAtOnce(records: readonly RunRecord[]) {
  const edges = records.flatMap((record) => {
    const start = Date.parse(record.startedAt!);
    return [
      { at: start, change: 1 },
      { at: start + record.milliseconds, change: -1 },
    ];
  });
  let running = 0;
  let most = 0;
  for (const edge of edges.toSorted((a, b) => a.at - b.at || a.change - b.change))
    most = Math.max(most, (running += edge.change));
  return most;
}

const runRecords = async (batch: string) =>
  await Promise.all(
    (await readdir(join(batch, "runs")))
      .filter((name) => existsSync(join(batch, "runs", name, "run.json")))
      .map(
        async (name) =>
          JSON.parse(await readFile(join(batch, "runs", name, "run.json"), "utf8")) as RunRecord & {
            directory: string;
          },
      ),
  );

/** Processes whose command line names one of `directories`: what a run left running. */
function processesIn(directories: readonly string[]) {
  const listing = Bun.spawnSync(["ps", "-axo", "pid=,command="], { stdout: "pipe" });
  return listing.stdout
    .toString()
    .split("\n")
    .filter((line) => directories.some((directory) => line.includes(directory)));
}

// timeout-justified: 36 agent runs, four at a time, each launching its own Chromium.
test("every arm completes every family and is graded, four runs at a time", async () => {
  const run = await bench("--max-spend-usd=5", "--concurrency=4");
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
  // Every Quiet run replays through the tool loop to the requests the proxy carried, byte for
  // byte, and one key holds each run's requests on one prompt cache.
  for (const name of quietRuns) {
    const replayed = await replayQuietRun(join(run.batch!, "runs", name));
    expect(replayed.map((request) => request.bytes)).toEqual(
      ledger.filter((entry) => entry.run === name).map((entry) => entry.requestBytes),
    );
    const modelDirectory = join(run.batch!, "runs", name, "model");
    const recordedBodies = await Promise.all(
      (await readdir(modelDirectory))
        .filter((file) => file.endsWith("-request.json"))
        .toSorted((a, b) => parseInt(a) - parseInt(b))
        .map(async (file) =>
          toCodexRequest(
            responsesRequest.parse(JSON.parse(await readFile(join(modelDirectory, file), "utf8"))),
          ),
        ),
    );
    expect(replayed.map((request) => request.upstream)).toEqual(recordedBodies);
    const keys = new Set(
      replayed.map(
        (request) => (request.upstream as { prompt_cache_key?: unknown }).prompt_cache_key,
      ),
    );
    expect(keys.size).toBe(1);
    expect([...keys][0]).toEqual(expect.any(String));
  }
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
  // Runs went on at the same time, never more than four, each in a directory of its own that
  // nothing outlived.
  const records = await runRecords(run.batch!);
  expect(records).toHaveLength(36);
  expect(mostAtOnce(records)).toBeGreaterThan(1);
  expect(mostAtOnce(records)).toBeLessThanOrEqual(4);
  expect(new Set(records.map((record) => record.directory)).size).toBe(36);
  expect(processesIn(records.map((record) => record.directory))).toEqual([]);
  expect(run.stderr).toContain("Up to 4 runs at a time");
}, 600_000);

// timeout-justified: two Track-A runs, each launching Chromium, and a worktree's install the first time.
test("a candidate runs beside its base revision, from a worktree, in one batch", async () => {
  // f973385 is the first revision whose quiet-agent runs on GLM; its worktree is kept for reuse.
  const run = await bench(
    "--model=glm-5.3-flash",
    "--arms=quiet-agent,quiet-agent-base",
    "--base=f973385",
    "--scenarios=invoice-table",
    "--max-spend-usd=1",
    "--concurrency=2",
  );
  expect(run.stderr).not.toContain("Error");
  expect(run.code).toBe(0);
  const manifest = JSON.parse(await readFile(join(run.batch!, "manifest.json"), "utf8"));
  const base = "f973385627d7ae689bf7327f553ab0cc564b4d40";
  expect(manifest.base).toEqual({ ref: "f973385", commit: base });
  expect(manifest.arms["quiet-agent-base"]).toEndWith(
    `from the worktree of ${base} (--base=f973385)`,
  );
  expect(existsSync(join(run.batch!, "candidate.patch"))).toBe(true);
  const report = JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8"));
  expect(report.comparison.arms).toEqual(
    ["quiet-agent", "quiet-agent-base"].map((arm) =>
      expect.objectContaining({ arm, runs: 1, successes: 1 }),
    ),
  );
  expect(report.paired).toEqual([
    expect.objectContaining({ arm: "quiet-agent", against: "quiet-agent-base", difference: 0 }),
  ]);
}, 300_000);

// timeout-justified: two runs, each launching Chromium.
test("the failure-cause suite runs its fixtures and grades them from what their sites recorded", async () => {
  const run = await bench(
    "--model=glm-5.3-flash",
    "--suite=causes",
    "--tasks=cart,sticky-filters",
    "--arms=quiet-agent",
    "--max-spend-usd=1",
    "--concurrency=2",
  );
  expect(run.stderr).not.toContain("Error");
  expect(run.code).toBe(0);
  expect(run.stderr).toContain("failure-cause fixtures cart, sticky-filters x quiet-agent");
  const manifest = JSON.parse(await readFile(join(run.batch!, "manifest.json"), "utf8"));
  expect(manifest.suite).toBe("causes");
  const report = JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8"));
  // The script opens the start page and gives up, so nothing the tasks ask for is recorded.
  expect(report.comparison.arms).toEqual([
    expect.objectContaining({ arm: "quiet-agent", runs: 2, successes: 0 }),
  ]);
  const records = await Promise.all(
    ["001-cart-quiet-agent-r1", "002-sticky-filters-quiet-agent-r1"].map(async (name) =>
      JSON.parse(await readFile(join(run.batch!, "runs", name, "run.json"), "utf8")),
    ),
  );
  expect(records.map((record) => [record.grade.answer, record.grade.outcome])).toEqual([
    ["unsolved", "effect-missing"],
    ["unsolved", "effect-missing"],
  ]);
  expect(records[0].fixture.requests).toContain("GET /");
  expect(await readFile(join(run.batch!, "report.md"), "utf8")).toContain(
    "Browser benchmark, failure causes",
  );
}, 300_000);

// timeout-justified: four Track-A runs, each launching Chromium.
test("GLM-5.3-Flash runs both Quiet arms over Chat Completions on the fake backend", async () => {
  const run = await bench(
    "--model=glm-5.3-flash",
    "--scenarios=invoice-table,shadow-form",
    "--max-spend-usd=5",
    "--concurrency=4",
  );
  expect(run.stderr).not.toContain("Error");
  expect(run.code).toBe(0);
  expect(run.stderr).toContain("glm-5.3-flash at high effort");
  const report = z
    .object({
      comparison: z.object({
        arms: z.array(z.object({ arm: z.string(), runs: z.number(), successes: z.number() })),
      }),
    })
    .parse(JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8")));
  expect(report.comparison.arms).toEqual(
    [
      { arm: "quiet-agent", runs: 2, successes: 2 },
      { arm: "quiet", runs: 2, successes: 2 },
    ].map((expected) => expect.objectContaining(expected)),
  );
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  expect(new Set(ledger.map((entry) => entry.route))).toEqual(new Set(["chat"]));
  expect(new Set(ledger.map((entry) => entry.model))).toEqual(new Set(["glm-5.3-flash"]));
  // The agent asks at the batch's effort, and its checks at high effort (`CHECK_EFFORT`).
  expect(new Set(ledger.map((entry) => entry.effort))).toEqual(new Set(["high"]));
  for (const entry of ledger) expect(entry).toMatchObject({ outcome: "ok", usageReported: true });
  const manifest = JSON.parse(await readFile(join(run.batch!, "manifest.json"), "utf8"));
  expect(manifest).toMatchObject({ upstream: "fake", model: "glm-5.3-flash" });
  const runName = (await readdir(join(run.batch!, "runs"))).find((name) =>
    name.includes("-quiet-agent-"),
  )!;
  // Requests are numbered across the batch: the run's first is its lowest.
  const model = join(run.batch!, "runs", runName, "model");
  const first = (await readdir(model))
    .filter((name) => name.endsWith("-request.json"))
    .toSorted((a, b) => parseInt(a) - parseInt(b))[0]!;
  const request = JSON.parse(await readFile(join(model, first), "utf8"));
  expect(request).toMatchObject({ model: "glm-5.3-flash", reasoning_effort: "high" });
  expect(Array.isArray(request.messages)).toBe(true);

  // Forked at its first step with this checkout's prompt, the run's request goes out again as it
  // was recorded: at the revision that recorded it, the current prompt and tools are the run's.
  const fork = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "evals/src/fork.ts",
      join(run.batch!, "runs", runName),
      "--step=1",
      "--samples=2",
      "--prompt=current",
      "--upstream=fake",
      "--max-spend-usd=1",
    ],
    {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
  const [forkOut, forkErr, forkCode] = await Promise.all([
    new Response(fork.stdout).text(),
    new Response(fork.stderr).text(),
    fork.exited,
  ]);
  expect(forkErr).not.toContain("Error");
  expect(forkCode).toBe(0);
  expect(forkOut).toContain("Step 1 of");
  const forks = join(run.batch!, "runs", runName, "forks");
  const [forked] = await readdir(forks);
  const result = JSON.parse(await readFile(join(forks, forked!, "fork.json"), "utf8"));
  expect(result).toMatchObject({
    step: 1,
    prompt: "current",
    samples: [[expect.stringMatching(/^page_find /)], [expect.stringMatching(/^page_find /)]],
  });
  expect(result.recorded).toHaveLength(1);
  const sent = join(forks, forked!, "sample-1", "model");
  const [sentName] = await readdir(sent);
  const resent = JSON.parse(await readFile(join(sent, sentName!), "utf8"));
  // Asked whole, without the stream's options.
  const { stream_options: _streamOptions, ...whole } = request;
  expect(resent).toEqual({ ...whole, stream: false });
}, 120_000);

test("a Chat Completions model refuses the competitors before anything runs", async () => {
  const run = await bench("--model=glm-5.3-flash", "--arms=quiet,browser-use");
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain("browser-use speak only the Responses API so far");
});

test("a model's efforts are its own: GLM takes max and refuses medium", async () => {
  const refused = await bench("--model=glm-5.3-flash", "--effort=medium");
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain("effort");
  const planned = await bench("--model=glm-5.3-flash", "--effort=max");
  expect(planned.code).toBe(2);
  expect(planned.stderr).toContain("glm-5.3-flash at max effort");
});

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

test("four runs at a time stop at a cap their first calls could cross, spending nothing", async () => {
  const run = await bench("--max-spend-usd=1", "--concurrency=4");
  expect(run.code).toBe(3);
  const records = await runRecords(run.batch!);
  // Every run that started before the first refusal was refused too, and none started after.
  expect(records.length).toBeGreaterThanOrEqual(1);
  expect(records.length).toBeLessThanOrEqual(4);
  for (const record of records)
    expect(record).toMatchObject({ failure: "spend-cap", model: { usd: 0 } });
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  expect(ledger.map((entry) => entry.outcome)).toEqual(records.map(() => "refused-cap"));
  expect(ledger.every((entry) => entry.usd === 0 && entry.totalUsd === 0)).toBe(true);
  expect(run.stdout).toContain(
    `${records.length} of 36 planned runs; stopped by the spend cap, ${36 - records.length} not run.`,
  );
}, 120_000);

/** Waits for `found` to return something, checking every 100 ms for at most `ms`. */
async function until<T>(found: () => Promise<T | undefined>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await found();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(100);
  }
}

for (const signal of ["SIGTERM", "SIGINT"] as const)
  // timeout-justified: a Quiet run and the start of a browser-use run, each launching Chromium.
  test(`${signal} stops the run in progress and still writes the report and the ledger row`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-stop-"));
    const ledger = join(directory, "ledger.md");
    await writeFile(
      ledger,
      "| When (UTC) | Batch | Runs | Spend | Running total |\n| --- | --- | --- | --- | --- |\n| 2026-11-15 15:04 | `earlier` | 6 | $1.0000 | $1.0000 |\n",
    );
    const child = Bun.spawn(
      [
        "bun",
        "--no-env-file",
        "evals/src/bench.ts",
        "--upstream=fake",
        // The competitors speak only the Responses API, which the Codex fake serves.
        "--model=gpt-6.1-sol",
        "--reps=1",
        "--max-load=1000",
        "--concurrency=1",
        "--scenarios=invoice-table",
        "--max-spend-usd=5",
        `--ledger=${ledger}`,
      ],
      {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      },
    );
    let stderr = "";
    const decoder = new TextDecoder();
    const reading = (async () => {
      for await (const chunk of child.stderr) stderr += decoder.decode(chunk);
    })();
    const stdout = new Response(child.stdout).text();
    try {
      const batch = await until(
        async () => /Writing the batch to (\S+)\./.exec(stderr)?.[1],
        60_000,
        "the batch directory",
      );
      // The second run, browser-use's, is in progress once its first model request arrives.
      const second = join(ROOT, batch, "runs", "002-invoice-table-browser-use-r1");
      await until(
        async () =>
          (await readdir(join(second, "model")).catch(() => [])).some((name) =>
            name.endsWith("-request.json"),
          ) || undefined,
        120_000,
        "browser-use's first model request",
      );
      child.kill(signal);
      const code = await child.exited;
      await reading;
      expect(code).toBe(signal === "SIGTERM" ? 143 : 130);
      expect(stderr).toContain(`002-invoice-table-browser-use-r1: interrupted by ${signal}`);
      const report = JSON.parse(await readFile(join(ROOT, batch, "report.json"), "utf8"));
      expect(report).toMatchObject({ stoppedBecause: signal, notRun: 2 });
      expect(report.comparison.arms).toEqual([
        expect.objectContaining({ arm: "quiet", runs: 1, successes: 1 }),
        expect.objectContaining({ arm: "browser-use", runs: 0 }),
        expect.objectContaining({ arm: "browser-use-pi", runs: 0 }),
      ]);
      expect(await stdout).toContain(`1 of 3 planned runs; stopped by ${signal}, 2 not run.`);
      // The run cut short has its trace and a note, but no result.
      expect(JSON.parse(await readFile(join(second, "interrupted.json"), "utf8"))).toMatchObject({
        stoppedBy: signal,
      });
      expect(existsSync(join(second, "run.json"))).toBe(false);
      const spent = report.spentUsd as number;
      expect(spent).toBeGreaterThan(0);
      const row = cellsOf((await readFile(ledger, "utf8")).trim().split("\n").at(-1)!);
      expect(row.slice(1)).toEqual([
        `\`${batch}\` (stopped by ${signal}, 2 not run)`,
        "1",
        `$${spent.toFixed(4)}`,
        `$${(1 + spent).toFixed(4)}`,
      ]);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(directory, { recursive: true, force: true });
    }
  }, 240_000);

// timeout-justified: up to four agent runs at once, each launching Chromium, before the stop.
test("SIGTERM at four runs at a time stops every run in progress and starts no other", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bench-stop-"));
  const ledger = join(directory, "ledger.md");
  await writeFile(
    ledger,
    "| When (UTC) | Batch | Runs | Spend | Running total |\n| --- | --- | --- | --- | --- |\n",
  );
  const child = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "evals/src/bench.ts",
      "--upstream=fake",
      // The competitors speak only the Responses API, which the Codex fake serves.
      "--model=gpt-6.1-sol",
      "--reps=1",
      "--max-load=1000",
      "--scenarios=invoice-table,shadow-form,recipe,dialog",
      "--concurrency=4",
      "--max-spend-usd=5",
      `--ledger=${ledger}`,
    ],
    {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
  let stderr = "";
  const decoder = new TextDecoder();
  const reading = (async () => {
    for await (const chunk of child.stderr) stderr += decoder.decode(chunk);
  })();
  const stdout = new Response(child.stdout).text();
  try {
    const batch = join(
      ROOT,
      await until(
        async () => /Writing the batch to (\S+)\./.exec(stderr)?.[1],
        60_000,
        "the batch directory",
      ),
    );
    // Two runs are under way once each has sent a model request.
    await until(
      async () => {
        const names = await readdir(join(batch, "runs")).catch(() => []);
        const asking = await Promise.all(
          names.map(async (name) =>
            (await readdir(join(batch, "runs", name, "model")).catch(() => [])).some((file) =>
              file.endsWith("-request.json"),
            ),
          ),
        );
        return asking.filter(Boolean).length >= 2 || undefined;
      },
      120_000,
      "two runs' model requests",
    );
    child.kill("SIGTERM");
    const code = await child.exited;
    await reading;
    expect(code).toBe(143);
    const names = await readdir(join(batch, "runs"));
    const interrupted = names.filter((name) =>
      existsSync(join(batch, "runs", name, "interrupted.json")),
    );
    const finished = names.filter((name) => existsSync(join(batch, "runs", name, "run.json")));
    // Every run that started either finished or was stopped and left out; none started after.
    expect(interrupted.length).toBeGreaterThanOrEqual(1);
    expect([...interrupted, ...finished].toSorted()).toEqual(names.toSorted());
    expect(interrupted.filter((name) => finished.includes(name))).toEqual([]);
    for (const name of interrupted)
      expect(stderr).toContain(`${name}: interrupted by SIGTERM, left out of the report.`);
    const report = JSON.parse(await readFile(join(batch, "report.json"), "utf8"));
    expect(report).toMatchObject({ stoppedBecause: "SIGTERM", notRun: 12 - finished.length });
    expect(await stdout).toContain(
      `${finished.length} of 12 planned runs; stopped by SIGTERM, ${12 - finished.length} not run.`,
    );
    const row = cellsOf((await readFile(ledger, "utf8")).trim().split("\n").at(-1)!);
    expect(row[1]).toEndWith(`(stopped by SIGTERM, ${12 - finished.length} not run)`);
    expect(row[2]).toBe(String(finished.length));
    // Nothing a stopped run started outlives it.
    const directories = await Promise.all(
      names.map(
        async (name) =>
          JSON.parse(
            await readFile(
              join(batch, "runs", name, finished.includes(name) ? "run.json" : "interrupted.json"),
              "utf8",
            ),
          ).directory as string,
      ),
    );
    expect(processesIn(directories)).toEqual([]);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
}, 240_000);

/**
 * A stand-in for two live Online-Mind2Web tasks on loopback: a shop that lets everyone in, with a
 * link that opens a popup, and a site behind a Cloudflare-style wall. The dataset copy and the selection are written for it, so
 * the suite's own checks (the pinned git blob) run as they do on the real file.
 */
async function onlineFixture() {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      const walled = path.startsWith("/wall");
      return new Response(
        walled
          ? "<!doctype html><title>Just a moment...</title><p>Checking your browser before accessing the site.</p>"
          : path === "/deals"
            ? "<!doctype html><title>Deals popup</title><h1>Today's deals</h1>"
            : '<!doctype html><title>Example Shop</title><h1>Bicycles</h1><p>Red bicycle, $250</p><a href="/deals" target="_blank">Deals</a>',
        { status: walled ? 403 : 200, headers: { "content-type": "text/html" } },
      );
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const directory = await mkdtemp(join(tmpdir(), "bench-online-"));
  const records = [
    {
      task_id: "shop-task",
      confirmed_task: "Find a red bicycle under $300.",
      website: `${origin}/shop`,
      reference_length: 3,
      level: "easy",
    },
    {
      task_id: "wall-task",
      confirmed_task: "Find the opening hours.",
      website: `${origin}/wall`,
      reference_length: 2,
      level: "easy",
    },
  ];
  const bytes = Buffer.from(JSON.stringify(records));
  const dataset = join(directory, "Online_Mind2Web.json");
  await writeFile(dataset, bytes);
  const committed = await readSelection();
  const selection = join(directory, "selection.json");
  await writeFile(
    selection,
    JSON.stringify({
      ...committed,
      source: { ...committed.source, gitBlob: gitBlobId(bytes) },
      tasks: records.map((record) => ({
        task_id: record.task_id,
        level: record.level,
        site: "127.0.0.1",
        preflight: { reachable: true },
      })),
    }),
  );
  return {
    args: ["--suite=online-mind2web", `--dataset=${dataset}`, `--selection=${selection}`],
    async close() {
      await server.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("the Online-Mind2Web suite prints its estimate, judge calls included, and runs nothing", async () => {
  const fixture = await onlineFixture();
  try {
    const run = await bench(...fixture.args);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("Planned: 6 runs (2 Online-Mind2Web tasks");
    expect(run.stderr).toContain("graded by WebJudge");
    // Agents: 2 x (40 + 41 + 41) calls. Judge: per run 1 + its calls + 1.
    expect(run.stderr).toContain("would make ~500 paid calls");
    expect(run.batch).toBeUndefined();
  } finally {
    await fixture.close();
  }
});

// timeout-justified: 2 agent runs, each launching Chromium, and WebJudge's slowed calls.
test("a run's grading holds no run slot: the next run starts while WebJudge is still at work", async () => {
  const fixture = await onlineFixture();
  try {
    // One run at a time, so only grading off the pool lets the second run start before the
    // first one's judge, slowed by the fake (JUDGE_DELAY_MS), has answered. Both arms take one
    // task, so they share its preflight and the second starts as soon as the first is done.
    const run = await bench(
      ...fixture.args,
      "--scenarios=shop-task",
      "--arms=quiet,quiet-agent",
      "--max-spend-usd=5",
    );
    expect(run.stderr).not.toContain("Error");
    expect(run.code).toBe(0);
    const [first, second] = await Promise.all(
      (await readdir(join(run.batch!, "runs")))
        .toSorted()
        .map(
          async (name) =>
            JSON.parse(
              await readFile(join(run.batch!, "runs", name, "run.json"), "utf8"),
            ) as RunRecord,
        ),
    );
    const judged = (await lines(join(run.batch!, "ledger.jsonl")))
      .filter((entry) => entry.run === `${first!.run}-judge`)
      .map((entry) => Date.parse(entry.at));
    expect(judged.length).toBeGreaterThanOrEqual(3);
    expect(Date.parse(second!.startedAt!)).toBeLessThan(Math.max(...judged));
    expect(second!.grade).toMatchObject({ outcome: "success" });
  } finally {
    await fixture.close();
  }
}, 120_000);

// timeout-justified: 6 agent runs, four at a time, and their preflights, each launching Chromium.
test("every arm runs a live task, WebJudge grades it on the harness's screenshots, and a walled task is left out", async () => {
  const fixture = await onlineFixture();
  try {
    // Four at a time, so each run's looks must come from its own browser among the others'.
    const run = await bench(...fixture.args, "--max-spend-usd=5", "--concurrency=4");
    expect(run.stderr).not.toContain("Error");
    expect(run.code).toBe(0);
    const report = JSON.parse(await readFile(join(run.batch!, "report.json"), "utf8"));
    expect(report.comparison.excluded).toEqual(["wall-task"]);
    expect(report.comparison.arms).toEqual(
      ["quiet", "browser-use", "browser-use-pi"].map((arm) =>
        expect.objectContaining({ arm, runs: 1, successes: 1, blocked: 0 }),
      ),
    );
    expect(report.judgeUsd).toBeGreaterThan(0);
    const names = await readdir(join(run.batch!, "runs"));
    for (const name of names) {
      const record = JSON.parse(
        await readFile(join(run.batch!, "runs", name, "run.json"), "utf8"),
      ) as RunRecord;
      const looks = JSON.parse(
        await readFile(join(run.batch!, "runs", name, "looks.json"), "utf8"),
      ) as Look[];
      if (name.includes("wall-task")) {
        expect(record.grade).toMatchObject({ outcome: "blocked", blocked: true });
        expect(record.judge?.calls ?? 0).toBe(0);
        expect(looks.at(-1)?.title).toBe("Just a moment...");
        continue;
      }
      // The last look is the page the agent answered on, taken by the harness for every arm: its
      // own tab, past the popup it left open. Quiet's failed operation saved its evidence video
      // in a headless browser of its own, so its encoder page is not among the agent browser's.
      expect(looks.at(-1)).toMatchObject({ title: "Example Shop" });
      expect(looks.at(-1)!.url).toEndWith("/shop?page=2");
      expect(looks.at(-1)!.screenshot).toBeString();
      expect(looks.at(-1)!.others).toEqual(
        expect.arrayContaining([expect.stringMatching(/\/deals$/)]),
      );
      expect(looks.flatMap((look) => [look.url, ...(look.others ?? [])])).not.toContain(
        "https://encoder.invalid/",
      );
      expect(record.grade).toMatchObject({ outcome: "success", acceptable: true, blocked: false });
      const grade = record.grade as { screenshots: number; judge: { input: string } };
      // Key points, one call per screenshot, and the outcome.
      expect(record.judge).toMatchObject({ model: "gpt-6-luna", calls: grade.screenshots + 2 });
      // The action history is the agent's tool calls, each with the page it was chosen on.
      expect(grade.judge.input).toContain("Action History:\n1. ");
      expect(grade.judge.input).not.toContain("Opened the start page");
    }
    const ledger = await lines(join(run.batch!, "ledger.jsonl"));
    expect(
      new Set(ledger.filter((entry) => entry.arm === "judge").map((entry) => entry.model)),
    ).toEqual(new Set(["gpt-6-luna"]));
    expect(
      new Set(ledger.filter((entry) => entry.arm !== "judge").map((entry) => entry.model)),
    ).toEqual(new Set(["gpt-6.1-sol"]));
    const preflights = (await readFile(join(run.batch!, "preflight.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    // One preflight per task, shared by the arms that started together.
    expect(preflights.toSorted((a, b) => a.task.localeCompare(b.task))).toEqual([
      expect.objectContaining({ task: "shop-task", reachable: true }),
      expect.objectContaining({ task: "wall-task", challenge: "HTTP 403" }),
    ]);
    expect(run.stdout).toContain("Left out, blocked for every arm in every run: wall-task.");
  } finally {
    await fixture.close();
  }
}, 600_000);

// timeout-justified: two parts of three agent runs each and their preflights, each launching Chromium.
test("a suite run in parts gives fair parts that combine into one report of every run", async () => {
  const fixture = await onlineFixture();
  try {
    const first = await bench(...fixture.args, "--part=1/2", "--max-spend-usd=5");
    const second = await bench(...fixture.args, "--part=2/2", "--max-spend-usd=5");
    expect([first.code, second.code]).toEqual([0, 0]);
    expect(first.stderr).toContain(
      "Planned: 3 runs (2 Online-Mind2Web tasks x quiet, browser-use, browser-use-pi x 1 repetitions; part 1 of 2)",
    );
    // Each part runs every arm on its tasks, and the parts' runs never share a name.
    expect((await readdir(join(first.batch!, "runs"))).toSorted()).toEqual([
      "001-shop-task-quiet-r1",
      "002-shop-task-browser-use-r1",
      "003-shop-task-browser-use-pi-r1",
    ]);
    expect((await readdir(join(second.batch!, "runs"))).toSorted()).toEqual([
      "004-wall-task-quiet-r1",
      "005-wall-task-browser-use-r1",
      "006-wall-task-browser-use-pi-r1",
    ]);
    const firstReport = JSON.parse(await readFile(join(first.batch!, "report.json"), "utf8"));
    const secondReport = JSON.parse(await readFile(join(second.batch!, "report.json"), "utf8"));
    expect(firstReport.parts).toBe("part 1 of 2");

    const combine = Bun.spawn(
      ["bun", "--no-env-file", "evals/src/report-batches.ts", first.batch!, second.batch!],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(combine.stdout).text(),
      new Response(combine.stderr).text(),
      combine.exited,
    ]);
    expect(code).toBe(0);
    const directory = /Wrote (\S+)\/report\.md/.exec(stderr)?.[1];
    const combined = JSON.parse(await readFile(join(ROOT, directory!, "report.json"), "utf8"));
    expect(combined).toMatchObject({ notRun: 0, stoppedBecause: null, parts: "parts 1, 2 of 2" });
    expect(combined.spentUsd).toBeCloseTo(firstReport.spentUsd + secondReport.spentUsd, 10);
    expect(combined.comparison.excluded).toEqual(["wall-task"]);
    expect(combined.comparison.arms).toEqual(
      ["quiet", "browser-use", "browser-use-pi"].map((arm) =>
        expect.objectContaining({ arm, runs: 1, successes: 1, blocked: 0 }),
      ),
    );
    expect(stdout).toContain("6 of 6 planned runs (parts 1, 2 of 2).");
    expect(stdout).toContain(
      `Batches: \`${relative(ROOT, first.batch!)}\`, \`${relative(ROOT, second.batch!)}\`.`,
    );

    // A part named twice, or a batch measuring something else, does not combine.
    await expect(combineBatches([first.batch!, first.batch!])).rejects.toThrow(
      "Part 1 of 2 is named twice.",
    );
    const other = await mkdtemp(join(tmpdir(), "bench-other-"));
    try {
      const manifest = JSON.parse(await readFile(join(second.batch!, "manifest.json"), "utf8"));
      await writeFile(join(other, "manifest.json"), JSON.stringify({ ...manifest, maxSteps: 25 }));
      await expect(combineBatches([first.batch!, other])).rejects.toThrow(
        "in its step limit: 25 against 40",
      );
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  } finally {
    await fixture.close();
  }
}, 600_000);

// timeout-justified: six agent runs four at a time, then two Quiet runs, each launching Chromium.
test("a Quiet-only round is compared against a stored baseline of the other arms, measured the same way", async () => {
  const tasks = "--scenarios=invoice-table,recipe";
  const full = await bench(tasks, "--concurrency=4", "--max-spend-usd=5");
  expect(full.code).toBe(0);
  // Refused before anything runs: another step limit, or a task the baseline never ran.
  const steps = await bench("--arms=quiet", tasks, "--max-steps=20", `--baseline=${full.batch}`);
  expect(steps.code).not.toBe(0);
  expect(steps.stderr).toContain("in its step limit: 25 against 20");
  const other = await bench(
    "--arms=quiet",
    "--scenarios=invoice-table,dialog",
    `--baseline=${full.batch}`,
  );
  expect(other.code).not.toBe(0);
  expect(other.stderr).toContain("does not include dialog");

  const round = await bench("--arms=quiet", tasks, `--baseline=${full.batch}`, "--max-spend-usd=5");
  expect(round.code).toBe(0);
  expect(round.stderr).toContain(
    "Compared against a baseline of browser-use (2 runs from 1 batch) and browser-use-pi (2 runs from 1 batch) on these tasks.",
  );
  expect((await readdir(join(round.batch!, "runs"))).toSorted()).toEqual([
    "001-invoice-table-quiet-r1",
    "002-recipe-quiet-r1",
  ]);
  const manifest = JSON.parse(await readFile(join(round.batch!, "manifest.json"), "utf8"));
  expect(manifest).toMatchObject({
    baseline: [relative(ROOT, full.batch!)],
    gradingSources: expect.stringMatching(/^[0-9a-f]{64}$/),
    concurrency: 1,
  });
  const report = JSON.parse(await readFile(join(round.batch!, "report.json"), "utf8"));
  expect(report.notRun).toBe(0);
  expect(report.comparison.arms).toEqual(
    ["quiet", "browser-use", "browser-use-pi"].map((arm) =>
      expect.objectContaining({ arm, runs: 2, successes: 2 }),
    ),
  );
  expect(report.paired).toEqual([
    expect.objectContaining({ arm: "quiet", against: "browser-use", tasks: 2, difference: 0 }),
    expect.objectContaining({ arm: "quiet", against: "browser-use-pi", tasks: 2, difference: 0 }),
  ]);
  expect(round.stdout).toContain("2 of 2 planned runs.");
  expect(round.stdout).toContain("## Baseline");
  expect(round.stdout).toContain(
    "| Task | quiet | browser-use (baseline) | browser-use-pi (baseline) |",
  );
  expect(round.stdout).toContain("| invoice-table | 1/1 | 1/1 | 1/1 |");
  expect(round.stdout).toContain("- quiet against browser-use: 0 points");

  // bench:report makes the same comparison from the stored batches.
  const combine = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "evals/src/report-batches.ts",
      round.batch!,
      `--baseline=${full.batch}`,
    ],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, code] = await Promise.all([new Response(combine.stdout).text(), combine.exited]);
  expect(code).toBe(0);
  expect(stdout).toContain("| invoice-table | 1/1 | 1/1 | 1/1 |");
}, 600_000);

test("--tasks-from plans the tasks an arm failed in a batch and a few it passed as controls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bench-tasks-from-"));
  try {
    await writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        startedAt: "2026-11-16T00:00:00.000Z",
        revision: null,
        dirty: false,
        suite: "track-a",
        upstream: "fake",
        model: "gpt-6.1-sol",
        reasoningEffort: "medium",
        maxSteps: 25,
        split: "development",
        repetitions: 1,
        scenarios: ["dialog", "canvas", "recipe", "invoice-table"],
        arms: { quiet: "quiet" },
        capUsd: 5,
        runs: [],
      }),
    );
    for (const [scenario, acceptable] of [
      ["dialog", true],
      ["canvas", false],
      ["recipe", true],
      ["invoice-table", true],
    ] as const) {
      const run = join(directory, "runs", `${scenario}-quiet-r1`);
      await mkdir(run, { recursive: true });
      await writeFile(
        join(run, "run.json"),
        JSON.stringify({
          arm: "quiet",
          scenario,
          grade: { acceptable, outcome: acceptable ? "verified" : "incorrect-answer" },
        }),
      );
    }
    const run = await bench(`--tasks-from=${directory}:failed:quiet`, "--controls=2");
    expect(run.code).toBe(2);
    const planned = /Planned: 9 runs \(([^)]+) x quiet/.exec(run.stderr)?.[1]?.split(", ");
    // The failed task and two controls, in the suite's order.
    expect(planned).toHaveLength(3);
    expect(planned).toContain("canvas");
    expect(planned).toEqual(
      planned!.toSorted((a, b) => SCENARIOS.indexOf(a as never) - SCENARIOS.indexOf(b as never)),
    );
    expect(run.stderr).toMatch(/Tasks: 1 that quiet failed in .+, and 2 controls it passed there/);
    const none = await bench(`--tasks-from=${directory}:failed:browser-use`);
    expect(none.stderr).toContain("did not run browser-use");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// timeout-justified: 36 isolated headless browsers, three at a time, including extension pairing.
test("Browse's two stock MCP surfaces complete Track A through the shared Chat Completions loop", async () => {
  const run = await bench(
    "--model=glm-5.3-flash",
    "--arms=quiet,browse-execute,browse-plain",
    "--max-spend-usd=5",
    "--concurrency=3",
  );
  expect(run.code).toBe(0);
  const records = await runRecords(run.batch!);
  expect(records).toHaveLength(36);
  expect(
    records
      .filter((record) => !record.grade.acceptable)
      .map((record) => [record.run, record.error, record.final]),
  ).toEqual([]);
  const ledger = await lines(join(run.batch!, "ledger.jsonl"));
  expect(ledger.every((entry) => entry.route === "chat" && entry.outcome === "ok")).toBe(true);
  for (const record of records.filter((record) => record.arm.startsWith("browse-"))) {
    const directory = join(run.batch!, "runs", record.run);
    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    expect(manifest.revision).toBe("2bf64f3649d2eab22bd099dd64115035f751e970");
    expect(manifest.surfaceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.instructions).toBeString();
    expect(manifest.tools.some((tool: { name: string }) => tool.name === "execute")).toBe(
      record.arm === "browse-execute",
    );
    const firstRequest = (await readdir(join(directory, "model")))
      .filter((name) => name.endsWith("-request.json"))
      .toSorted((a, b) => parseInt(a) - parseInt(b))[0]!;
    const sent = JSON.parse(await readFile(join(directory, "model", firstRequest), "utf8"));
    expect(sent.messages[0].content).toEndWith(manifest.instructions);
    expect(sent.tools.map((tool: { function: unknown }) => tool.function)).toEqual(
      manifest.tools.map((tool: { name: string; description: string; inputSchema: unknown }) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      })),
    );
    if (record.scenario === "canvas") {
      const requests = await Promise.all(
        (await readdir(join(directory, "model")))
          .filter((name) => name.endsWith("-request.json"))
          .map((name) => readFile(join(directory, "model", name), "utf8")),
      );
      expect(requests.some((request) => request.includes('"type":"image_url"'))).toBe(true);
    }
  }
  expect(processesIn(records.map((record) => record.directory))).toEqual([]);
}, 300_000);

// timeout-justified: six headless browsers plus preflights and the fake WebJudge.
test("Browse's debugger coexists with CDP screenshots and the observer follows its tab past a popup", async () => {
  const fixture = await onlineFixture();
  try {
    const run = await bench(
      ...fixture.args,
      "--model=glm-5.3-flash",
      "--arms=quiet,browse-execute,browse-plain",
      "--max-spend-usd=5",
      "--concurrency=3",
    );
    expect(run.code).toBe(0);
    const records = await runRecords(run.batch!);
    expect(records).toHaveLength(6);
    for (const record of records) {
      const looks = JSON.parse(
        await readFile(join(run.batch!, "runs", record.run, "looks.json"), "utf8"),
      ) as Look[];
      if (record.scenario === "wall-task") {
        expect(record.grade.outcome).toBe("blocked");
        continue;
      }
      expect(record.grade).toMatchObject({ acceptable: true, outcome: "success" });
      expect(looks.at(-1)).toMatchObject({ title: "Example Shop", screenshot: expect.any(String) });
      expect(looks.at(-1)!.url).toEndWith("/shop?page=2");
      expect(looks.at(-1)!.others).toEqual(
        expect.arrayContaining([expect.stringMatching(/\/deals$/)]),
      );
      // After the first open, every look must finish capturing, including subsequent Browse calls.
      expect(looks.slice(1).filter((look) => look.error || !look.screenshot)).toEqual([]);
    }
    expect(processesIn(records.map((record) => record.directory))).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 180_000);
