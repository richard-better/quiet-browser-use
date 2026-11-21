/**
 * Baselines, task selection and the per-task report on stored batches written here: no browser,
 * no model. Each batch is a manifest and its runs' `run.json`, as the runner writes them.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBaseline, manifestSchema, measurementOf, readBatch } from "./batches";
import { revisionGrading } from "./grading";
import type { RunRecord } from "./record";
import { batchReport, byTask, flips, paired } from "./report";
import { controls, failedAndPassed, parseTasksFrom } from "./tasks";

const directory = await mkdtemp(join(tmpdir(), "bench-batches-test-"));
afterAll(() => rm(directory, { recursive: true, force: true }));

const TASKS = ["t1", "t2", "t3", "t4"];
/** A batch as an old revision of the runner wrote it: no grading fingerprint, no concurrency. */
const OLD_MANIFEST = {
  startedAt: "2026-11-16T00:00:00.000Z",
  revision: "HEAD",
  dirty: false,
  suite: "online-mind2web",
  upstream: "https://chatgpt.com/backend-api/codex",
  model: "gpt-6.1-sol",
  reasoningEffort: "medium",
  maxSteps: 40,
  maxSeconds: 600,
  split: "development",
  repetitions: 2,
  scenarios: TASKS,
  arms: { quiet: "quiet at its revision", "browser-use": "browser-use 1.0.5" },
  capUsd: 25,
  onlineMind2Web: { revision: "eacad896", gitBlob: "e8a5e5a9" },
  judge: { method: "WebJudge", upstreamCommit: "1a8db931", model: "gpt-6-luna", effort: "medium" },
  runs: [],
};

/** A run of `arm` on `scenario`: a success, a failure, or one a site blocked. */
function run(
  arm: string,
  scenario: string,
  repetition: number,
  outcome: "success" | "failure" | "blocked",
) {
  return {
    run: `${scenario}-${arm}-r${repetition}`,
    arm,
    scenario,
    task: scenario,
    repetition,
    milliseconds: 60_000,
    final: "",
    // Runs from before unmetered calls were counted have no such field.
    model: {
      calls: 10,
      usd: 0.3,
      inputTokens: 1,
      cachedInputTokens: 0,
      outputTokens: 1,
      efforts: ["medium"],
      upstreamErrors: [],
    },
    grade: {
      acceptable: outcome === "success",
      outcome,
      blocked: outcome === "blocked",
      screenshots: 1,
      looks: 1,
    },
  } as unknown as RunRecord;
}

let made = 0;
async function batch(manifest: Record<string, unknown>, records: RunRecord[]) {
  const path = join(directory, `batch-${++made}`);
  await mkdir(join(path, "runs"), { recursive: true });
  await writeFile(join(path, "manifest.json"), JSON.stringify(manifest));
  for (const record of records) {
    await mkdir(join(path, "runs", record.run));
    await writeFile(join(path, "runs", record.run, "run.json"), JSON.stringify(record));
  }
  return path;
}

/** browser-use passes t1 and t2 twice, fails t3 twice, and is blocked once on t4. */
const COMPETITOR = [
  ...["t1", "t2"].flatMap((task) => [1, 2].map((rep) => run("browser-use", task, rep, "success"))),
  ...[1, 2].map((rep) => run("browser-use", "t3", rep, "failure")),
  run("browser-use", "t4", 1, "blocked"),
  run("browser-use", "t4", 2, "success"),
];

/** This round's measurement, with the grading this commit has. */
const thisRound = async () =>
  measurementOf(
    manifestSchema.parse({
      ...OLD_MANIFEST,
      gradingSources: revisionGrading("online-mind2web", "HEAD"),
    }),
  );

test("a baseline batch from before grading and concurrency were recorded is accepted, read from its revision", async () => {
  const old = await batch(OLD_MANIFEST, [...COMPETITOR, run("quiet", "t1", 1, "failure")]);
  expect(measurementOf((await readBatch(old)).manifest).grading).toBe(
    revisionGrading("online-mind2web", "HEAD"),
  );
  const baseline = await loadBaseline([old], {
    measurement: await thisRound(),
    arms: ["quiet"],
    scenarios: TASKS,
  });
  // Only the arms the new batch does not run, on its tasks: the old batch's Quiet run stays out.
  expect(baseline.records.map((record) => record.arm)).toEqual(COMPETITOR.map(() => "browser-use"));
  expect(baseline.arms).toEqual([
    {
      arm: "browser-use",
      version: "browser-use 1.0.5",
      runs: 8,
      batches: [
        expect.objectContaining({ revision: "HEAD", gradingFromRevision: true, concurrency: 1 }),
      ],
    },
  ]);
});

test("a baseline measured another way, or without the tasks, is refused", async () => {
  const measurement = await thisRound();
  const refuse = async (manifest: Record<string, unknown>, message: string, scenarios = TASKS) => {
    const path = await batch(manifest, COMPETITOR);
    await expect(loadBaseline([path], { measurement, arms: ["quiet"], scenarios })).rejects.toThrow(
      message,
    );
  };
  await refuse({ ...OLD_MANIFEST, suite: "track-a" }, "its suite: track-a against online-mind2web");
  await refuse({ ...OLD_MANIFEST, model: "gpt-6-luna" }, "its model: gpt-6-luna");
  await refuse({ ...OLD_MANIFEST, reasoningEffort: "high" }, "its reasoning effort: high");
  await refuse({ ...OLD_MANIFEST, maxSteps: 25 }, "its step limit: 25 against 40");
  await refuse({ ...OLD_MANIFEST, maxSeconds: 300 }, "its time limit: 300 s against 600 s");
  await refuse({ ...OLD_MANIFEST, upstream: "fake" }, "its model backend: fake");
  await refuse(
    { ...OLD_MANIFEST, judge: { ...OLD_MANIFEST.judge, model: "gpt-6.1-sol" } },
    "its judge: WebJudge on gpt-6.1-sol",
  );
  await refuse(
    { ...OLD_MANIFEST, onlineMind2Web: { revision: "eacad896", gitBlob: "00000000" } },
    "its task data: Online-Mind2Web eacad896 file 00000000",
  );
  await refuse(
    { ...OLD_MANIFEST, gradingSources: "0".repeat(64) },
    "its grading code: 000000000000",
  );
  await refuse(OLD_MANIFEST, "does not include t9", [...TASKS, "t9"]);
  // A task the baseline lists but never ran for the arm cannot be compared.
  const partial = await batch(
    OLD_MANIFEST,
    COMPETITOR.filter((record) => record.scenario !== "t4"),
  );
  await expect(
    loadBaseline([partial], { measurement, arms: ["quiet"], scenarios: TASKS }),
  ).rejects.toThrow("no run of browser-use on t4");
  // An arm pinned at two versions across the baseline's batches is two arms.
  const other = await batch(
    { ...OLD_MANIFEST, arms: { "browser-use": "browser-use 1.0.6" } },
    COMPETITOR,
  );
  const first = await batch(OLD_MANIFEST, COMPETITOR);
  await expect(
    loadBaseline([first, other], { measurement, arms: ["quiet"], scenarios: TASKS }),
  ).rejects.toThrow("browser-use ran as different versions in the baseline");
});

test("the report pairs Quiet with each baseline arm task by task and says how old the baseline is", async () => {
  const old = await batch(OLD_MANIFEST, COMPETITOR);
  const baseline = await loadBaseline([old], {
    measurement: await thisRound(),
    arms: ["quiet"],
    scenarios: TASKS,
  });
  // Quiet: t1 1/2, t2 2/2, t3 2/2, t4 0/2.
  const quiet = [
    run("quiet", "t1", 1, "success"),
    run("quiet", "t1", 2, "failure"),
    ...[1, 2].flatMap((rep) => [
      run("quiet", "t2", rep, "success"),
      run("quiet", "t3", rep, "success"),
    ]),
    ...[1, 2].map((rep) => run("quiet", "t4", rep, "failure")),
  ];
  const tasks = byTask([...quiet, ...baseline.records], ["quiet", "browser-use"], TASKS);
  expect(tasks.find((task) => task.scenario === "t4")!.arms["browser-use"]).toEqual({
    successes: 1,
    runs: 1,
    blocked: 1,
  });
  // Differences per task: -0.5, 0, +1, -1; their mean is -0.125.
  const comparison = paired(tasks, "quiet", "browser-use");
  expect(comparison).toMatchObject({ tasks: 4, runsPerTask: { arm: 2, against: 1.75 } });
  expect(comparison.difference).toBeCloseTo(-0.125, 10);
  expect(comparison.interval!.low).toBeLessThanOrEqual(-0.125);
  expect(comparison.interval!.high).toBeGreaterThanOrEqual(-0.125);

  const { markdown, json } = batchReport(quiet, {
    suite: "online-mind2web",
    model: "gpt-6.1-sol",
    effort: "medium",
    fake: false,
    maxSteps: 40,
    split: "development",
    arms: ["quiet"],
    scenarios: TASKS,
    planned: 8,
    stopped: [],
    spentUsd: 1,
    capUsd: 5,
    batches: ["new"],
    date: "2026-11-17",
    baseline: { ...baseline, measuredAt: "2026-11-17T06:00:00.000Z" },
  });
  expect(markdown).toContain("8 of 8 planned runs.");
  expect(markdown).toContain(
    "- browser-use (browser-use 1.0.5): 8 runs from 1 batch, started 30.0 h before this batch, at revision HEAD*; one run at a time.",
  );
  expect(markdown).toContain(
    "The oldest baseline run started 30.0 hours before this batch. Live sites drift",
  );
  expect(markdown).toContain("| Task | quiet | browser-use (baseline) |");
  expect(markdown).toContain("| t4 | 0/2 | 1/1 (1 blocked) |");
  expect(markdown).toMatch(
    /- quiet against browser-use: -12 points \(95% interval -\d+ points to \+\d+ points\) over 4 tasks, at 2 and 1\.8 runs per task\./,
  );
  // The baseline's runs predate counting unmetered calls; the report says so instead of NaN.
  expect(markdown).toContain("| browser-use | 5/7 (71%)");
  expect(markdown).toContain("| not counted |");
  expect(json.paired).toEqual([
    expect.objectContaining({ arm: "quiet", against: "browser-use", tasks: 4 }),
  ]);
});

test("--tasks-from picks the tasks an arm failed and, as controls, a few it passed", async () => {
  const quiet = [
    run("quiet", "t1", 1, "success"),
    run("quiet", "t1", 2, "failure"),
    run("quiet", "t2", 1, "success"),
    run("quiet", "t3", 1, "failure"),
    run("quiet", "t4", 1, "blocked"),
  ];
  const first = await batch(OLD_MANIFEST, quiet);
  const second = await batch(OLD_MANIFEST, [
    run("quiet", "t2", 1, "failure"),
    run("quiet", "t4", 1, "success"),
  ]);
  expect(parseTasksFrom(`${first}:failed:quiet`)).toEqual({ batch: first, arm: "quiet" });
  expect(() => parseTasksFrom(first)).toThrow("--tasks-from takes <batch>:failed:<arm>");
  // One failed run of several fails the task; a blocked run counts neither way.
  const one = await failedAndPassed([{ batch: first, arm: "quiet" }], "online-mind2web");
  expect([...one.failed].toSorted()).toEqual(["t1", "t3"]);
  expect([...one.passed]).toEqual(["t2"]);
  // Failed in any source is failed.
  const both = await failedAndPassed(
    [
      { batch: first, arm: "quiet" },
      { batch: second, arm: "quiet" },
    ],
    "online-mind2web",
  );
  expect([...both.failed].toSorted()).toEqual(["t1", "t2", "t3"]);
  expect([...both.passed]).toEqual(["t4"]);
  await expect(
    failedAndPassed([{ batch: first, arm: "browser-use-pi" }], "online-mind2web"),
  ).rejects.toThrow("did not run browser-use-pi");
  await expect(failedAndPassed([{ batch: first, arm: "quiet" }], "track-a")).rejects.toThrow(
    "ran the online-mind2web suite, not track-a",
  );
  // Controls are the same whatever order the passed tasks come in.
  const passed = ["a", "b", "c", "d", "e", "f"];
  expect(controls(passed, 3)).toEqual(controls(passed.toReversed(), 3));
  expect(controls(passed, 3)).toHaveLength(3);
  expect(controls(passed, 10)).toHaveLength(6);
});

test("a candidate against its base lists the tasks that flipped, largest first, with their runs", () => {
  const outcomes: [string, string, ("success" | "failure")[]][] = [
    ["quiet-agent", "t1", ["success", "success"]],
    ["quiet-agent-base", "t1", ["failure", "failure"]],
    ["quiet-agent", "t2", ["success"]],
    ["quiet-agent-base", "t2", ["success"]],
    ["quiet-agent", "t3", ["failure"]],
    ["quiet-agent-base", "t3", ["success"]],
    ["quiet-agent", "t4", ["success", "failure"]],
    ["quiet-agent-base", "t4", ["success", "success"]],
  ];
  const records = outcomes.flatMap(([arm, task, results]) =>
    results.map((outcome, index) => run(arm, task, index + 1, outcome)),
  );
  const listed = flips(records, "quiet-agent", "quiet-agent-base", TASKS);
  expect(listed.map((flip) => [flip.scenario, flip.difference])).toEqual([
    ["t1", 1],
    ["t3", -1],
    ["t4", -0.5],
  ]);
  expect(listed[2]!.arm.runs).toEqual([
    { run: "t4-quiet-agent-r1", success: true },
    { run: "t4-quiet-agent-r2", success: false },
  ]);
  const { markdown, json } = batchReport(records, {
    suite: "online-mind2web",
    model: "glm-5.3-flash",
    effort: "high",
    fake: false,
    maxSteps: 40,
    split: "development",
    arms: ["quiet-agent", "quiet-agent-base"],
    scenarios: TASKS,
    planned: records.length,
    stopped: [],
    spentUsd: 1,
    capUsd: 5,
    batches: ["new"],
    date: "2026-11-21",
  });
  expect(markdown).toContain("## Flips");
  expect(markdown).toContain(
    "- t1, +100 points: quiet-agent 2/2 (`t1-quiet-agent-r1` pass, `t1-quiet-agent-r2` pass); quiet-agent-base 0/2 (`t1-quiet-agent-base-r1` fail, `t1-quiet-agent-base-r2` fail).",
  );
  expect(markdown).not.toContain("- t2,");
  expect(json.flips).toHaveLength(3);
});
