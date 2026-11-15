/**
 * The runner end to end against the fake Codex backend: real browsers, real agents, the real
 * proxy and grader, a scripted model. Needs `mise run bench:setup` and Patchright's Chromium.
 */
import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { gitBlobId, readSelection } from "./online-mind2web/dataset";
import type { Look } from "./online-mind2web/observer";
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

// timeout-justified: 6 agent runs and their preflights, each launching its own Chromium.
test("every arm runs a live task, WebJudge grades it on the harness's screenshots, and a walled task is left out", async () => {
  const fixture = await onlineFixture();
  try {
    const run = await bench(...fixture.args, "--max-spend-usd=5");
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
      // own tab, past the popup it left open and, for Quiet, past the encoder page its failed
      // operation opened.
      expect(looks.at(-1)).toMatchObject({ title: "Example Shop" });
      expect(looks.at(-1)!.url).toEndWith("/shop?page=2");
      expect(looks.at(-1)!.screenshot).toBeString();
      expect(looks.at(-1)!.others).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/\/deals$/),
          ...(name.includes("-quiet-") ? ["https://encoder.invalid/"] : []),
        ]),
      );
      expect(looks.map((look) => look.url)).not.toContain("https://encoder.invalid/");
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
    expect(preflights).toEqual([
      expect.objectContaining({ task: "shop-task", reachable: true }),
      expect.objectContaining({ task: "wall-task", challenge: "HTTP 403" }),
    ]);
    expect(run.stdout).toContain("Left out, blocked for every arm in every run: wall-task.");
  } finally {
    await fixture.close();
  }
}, 600_000);
