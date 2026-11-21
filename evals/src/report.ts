/** The comparison a batch's runs add up to: per arm, and per arm and scenario. */
import { bootstrapCI } from "./bootstrap";
import { counted, type Baseline, type BaselineArm } from "./batches";
import { formatUsd } from "./format";
import type { RunRecord } from "./record";

export type ArmSummary = {
  arm: string;
  scenario: string | null;
  /**
   * Runs that count: those that ran to an outcome the grade could judge. Runs the cap stopped,
   * runs a site blocked and runs the judge could not finish are counted apart.
   */
  runs: number;
  /** Runs the site blocked (Online-Mind2Web), which count neither way. */
  blocked: number;
  /** Runs the judge could not grade, as when the cap stopped it. */
  unjudged: number;
  successes: number;
  successRate: number | null;
  interval: { low: number; high: number } | null;
  /** Runs whose answer was right, whatever the grader's other checks said. */
  correctAnswers: number;
  medianSeconds: number | null;
  /** Cost by the usage the replies reported; a call that reported none adds nothing. */
  medianUsd: number | null;
  totalUsd: number;
  medianCalls: number | null;
  /** Calls whose replies reported no usage, in every run of the arm; null when a run predates the count. */
  unmeteredCalls: number | null;
  failures: Record<string, number>;
  efforts: string[];
};

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function summarize(arm: string, scenario: string | null, records: RunRecord[]): ArmSummary {
  const outcome = (record: RunRecord) => record.grade.outcome;
  const ran = records.filter(
    (record) =>
      record.failure !== "spend-cap" &&
      outcome(record) !== "blocked" &&
      outcome(record) !== "unjudged",
  );
  const outcomes = ran.map((record) => (record.grade.acceptable ? 1 : 0));
  const failures: Record<string, number> = {};
  for (const record of ran)
    if (!record.grade.acceptable)
      failures[record.grade.outcome] = (failures[record.grade.outcome] ?? 0) + 1;
  const successes = outcomes.reduce<number>((total, value) => total + value, 0);
  return {
    arm,
    scenario,
    runs: ran.length,
    blocked: records.filter((record) => outcome(record) === "blocked").length,
    unjudged: records.filter((record) => outcome(record) === "unjudged").length,
    successes,
    successRate: ran.length ? successes / ran.length : null,
    interval: ran.length ? bootstrapCI(outcomes) : null,
    correctAnswers: ran.filter(
      (record) => "answerCorrect" in record.grade && record.grade.answerCorrect,
    ).length,
    medianSeconds: median(ran.map((record) => record.milliseconds / 1000)),
    medianUsd: median(ran.map((record) => record.model.usd)),
    totalUsd: records.reduce((total, record) => total + record.model.usd, 0),
    medianCalls: median(ran.map((record) => record.model.calls)),
    unmeteredCalls: records.some((record) => record.model.unmeteredCalls === undefined)
      ? null
      : records.reduce((total, record) => total + (record.model.unmeteredCalls ?? 0), 0),
    failures,
    efforts: [...new Set(ran.flatMap((record) => record.model.efforts))].sort(),
  };
}

/**
 * Per arm, and per arm and scenario. A scenario whose every run was blocked, in every arm, is
 * left out of both and listed in `excluded`: a site that kept everyone out says nothing about
 * the arms.
 */
export function compare(
  records: RunRecord[],
  arms: readonly string[],
  scenarios: readonly string[],
) {
  const excluded = scenarios.filter((scenario) => {
    const runs = records.filter((record) => record.scenario === scenario);
    return runs.length > 0 && runs.every((record) => record.grade.outcome === "blocked");
  });
  const compared = records.filter((record) => !excluded.includes(record.scenario));
  return {
    arms: arms.map((arm) =>
      summarize(
        arm,
        null,
        compared.filter((record) => record.arm === arm),
      ),
    ),
    scenarios: scenarios
      .filter((scenario) => !excluded.includes(scenario))
      .flatMap((scenario) =>
        arms.map((arm) =>
          summarize(
            arm,
            scenario,
            compared.filter((record) => record.arm === arm && record.scenario === scenario),
          ),
        ),
      ),
    excluded,
  };
}

/** One task's results: per arm, its successes among the runs that count, and its blocked runs. */
export type TaskResult = {
  scenario: string;
  arms: Record<string, { successes: number; runs: number; blocked: number }>;
};

export function byTask(
  records: readonly RunRecord[],
  arms: readonly string[],
  scenarios: readonly string[],
): TaskResult[] {
  return scenarios.map((scenario) => ({
    scenario,
    arms: Object.fromEntries(
      arms.map((arm) => {
        const runs = records.filter((record) => record.arm === arm && record.scenario === scenario);
        const ran = runs.filter(counted);
        return [
          arm,
          {
            successes: ran.filter((record) => record.grade.acceptable).length,
            runs: ran.length,
            blocked: runs.filter((record) => record.grade.outcome === "blocked").length,
          },
        ];
      }),
    ),
  }));
}

/**
 * One arm's success against another's, paired by task: on every task where both have a run that
 * counts, the difference of their success rates on it; `difference` is the mean over those tasks,
 * and `interval` a bootstrap of that mean resampling tasks (`bootstrap.ts`). Pairing
 * by task takes the tasks' very different difficulty out of the comparison, which pooling every
 * run does not.
 */
export type Paired = {
  arm: string;
  against: string;
  tasks: number;
  difference: number | null;
  interval: { low: number; high: number } | null;
  /** Mean runs that count per paired task, for each side. */
  runsPerTask: { arm: number; against: number };
};

export function paired(results: readonly TaskResult[], arm: string, against: string): Paired {
  const both = results.filter(
    (result) => (result.arms[arm]?.runs ?? 0) > 0 && (result.arms[against]?.runs ?? 0) > 0,
  );
  const rate = (result: TaskResult, name: string) =>
    result.arms[name]!.successes / result.arms[name]!.runs;
  const differences = both.map((result) => rate(result, arm) - rate(result, against));
  const mean = (values: number[]) =>
    values.reduce((total, value) => total + value, 0) / values.length;
  return {
    arm,
    against,
    tasks: both.length,
    difference: both.length ? mean(differences) : null,
    interval: both.length >= 2 ? bootstrapCI(differences) : null,
    runsPerTask: {
      arm: both.length ? mean(both.map((result) => result.arms[arm]!.runs)) : 0,
      against: both.length ? mean(both.map((result) => result.arms[against]!.runs)) : 0,
    },
  };
}

/**
 * A task on which two arms differ: each side's runs that count, by name and outcome, so their
 * traces can be read side by side. A full-batch difference is too noisy to act on alone; the
 * flips say which tasks moved it and where to look for why.
 */
export type Flip = {
  scenario: string;
  /** The arm's success rate on the task less the other's. */
  difference: number;
  arm: { arm: string; runs: { run: string; success: boolean }[] };
  against: { arm: string; runs: { run: string; success: boolean }[] };
};

/** The tasks on which `arm` and `against` differ, the largest differences first. */
export function flips(
  records: readonly RunRecord[],
  arm: string,
  against: string,
  scenarios: readonly string[],
): Flip[] {
  const side = (name: string, scenario: string) => ({
    arm: name,
    runs: records
      .filter((record) => record.arm === name && record.scenario === scenario && counted(record))
      .map((record) => ({ run: record.run, success: record.grade.acceptable }))
      .toSorted((a, b) => a.run.localeCompare(b.run)),
  });
  const rate = (runs: { success: boolean }[]) =>
    runs.filter((run) => run.success).length / runs.length;
  return scenarios
    .map((scenario) => ({ scenario, arm: side(arm, scenario), against: side(against, scenario) }))
    .filter((task) => task.arm.runs.length && task.against.runs.length)
    .map((task) => ({ ...task, difference: rate(task.arm.runs) - rate(task.against.runs) }))
    .filter((task) => task.difference !== 0)
    .toSorted((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
}

function flipLine(flip: Flip) {
  const runs = (side: Flip["arm"]) =>
    `${side.arm} ${side.runs.filter((run) => run.success).length}/${side.runs.length} (${side.runs.map((run) => `\`${run.run}\` ${run.success ? "pass" : "fail"}`).join(", ")})`;
  return `- ${flip.scenario}, ${points(flip.difference)}: ${runs(flip.arm)}; ${runs(flip.against)}.`;
}

/** Quiet against every other arm, or the first arm against the rest when Quiet did not run. */
function pairedAll(results: readonly TaskResult[], arms: readonly string[]) {
  const primary = arms.includes("quiet") ? "quiet" : arms[0];
  if (primary === undefined) return [];
  return arms.filter((arm) => arm !== primary).map((arm) => paired(results, primary, arm));
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const points = (value: number) =>
  `${value > 0 ? "+" : value < 0 ? "-" : ""}${Math.abs(Math.round(value * 100))} points`;

function taskTable(results: readonly TaskResult[], arms: readonly string[], baseline: Set<string>) {
  const cell = (result: TaskResult, arm: string) => {
    const counts = result.arms[arm]!;
    const blocked = counts.blocked ? ` (${counts.blocked} blocked)` : "";
    return counts.runs ? `${counts.successes}/${counts.runs}${blocked}` : `-${blocked}`;
  };
  const header = ["Task", ...arms.map((arm) => (baseline.has(arm) ? `${arm} (baseline)` : arm))];
  return [
    header,
    header.map(() => "---"),
    ...results.map((result) => [result.scenario, ...arms.map((arm) => cell(result, arm))]),
  ]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

function pairedLine(comparison: Paired) {
  if (comparison.difference === null)
    return `- ${comparison.arm} against ${comparison.against}: no task where both have a run that counts.`;
  const perTask = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));
  return (
    `- ${comparison.arm} against ${comparison.against}: ${points(comparison.difference)}` +
    (comparison.interval
      ? ` (95% interval ${points(comparison.interval.low)} to ${points(comparison.interval.high)})`
      : "") +
    ` over ${comparison.tasks} ${comparison.tasks === 1 ? "task" : "tasks"}, at ${perTask(comparison.runsPerTask.arm)} and ${perTask(comparison.runsPerTask.against)} runs per task.`
  );
}

const hoursBetween = (later: string, earlier: string) =>
  (Date.parse(later) - Date.parse(earlier)) / 3_600_000;

/** Where a baseline arm's runs came from: how old they are and which revisions measured them. */
function baselineLine(arm: BaselineArm, measuredAt: string) {
  const ages = arm.batches.map((batch) => hoursBetween(measuredAt, batch.startedAt));
  const hours = (value: number) => `${value.toFixed(1)} h`;
  const oldest = Math.max(...ages);
  const newest = Math.min(...ages);
  const revisions = [
    ...new Set(
      arm.batches.map(
        (batch) =>
          `${batch.revision?.slice(0, 7) ?? "unknown"}${batch.dirty ? " (dirty)" : ""}${batch.gradingFromRevision ? "*" : ""}`,
      ),
    ),
  ];
  const concurrency = [...new Set(arm.batches.map((batch) => batch.concurrency))].sort();
  return (
    `- ${arm.arm} (${arm.version}): ${arm.runs} runs from ${arm.batches.length} ${arm.batches.length === 1 ? "batch" : "batches"}, ` +
    `started ${oldest === newest ? hours(oldest) : `${hours(oldest)} to ${hours(newest)}`} before this batch, ` +
    `at revision${revisions.length > 1 ? "s" : ""} ${revisions.join(", ")}; ` +
    `${concurrency.map((value) => (value === 1 ? "one run at a time" : `up to ${value} at a time`)).join(" or ")}. ` +
    `Batches: ${arm.batches.map((batch) => `\`${batch.name}\``).join(", ")}.`
  );
}

function row(summary: ArmSummary, suite: Suite) {
  const rate =
    summary.successRate === null
      ? "-"
      : `${summary.successes}/${summary.runs} (${percent(summary.successRate)})`;
  const interval = summary.interval
    ? `${percent(summary.interval.low)} to ${percent(summary.interval.high)}`
    : "-";
  const failures =
    Object.entries(summary.failures)
      .sort(([, a], [, b]) => b - a)
      .map(([cause, count]) => `${cause} ${count}`)
      .join(", ") || "none";
  return [
    summary.scenario ? `${summary.arm} / ${summary.scenario}` : summary.arm,
    rate,
    interval,
    suite === "online-mind2web"
      ? String(summary.blocked)
      : `${summary.correctAnswers}/${summary.runs}`,
    summary.medianSeconds === null ? "-" : `${summary.medianSeconds.toFixed(1)} s`,
    summary.medianUsd === null ? "-" : formatUsd(summary.medianUsd),
    summary.medianCalls === null ? "-" : String(summary.medianCalls),
    summary.unmeteredCalls === null ? "not counted" : String(summary.unmeteredCalls),
    failures,
  ];
}

export type Suite = "track-a" | "online-mind2web" | "causes";

const header = (suite: Suite) => [
  "Arm",
  "Success",
  "95% interval",
  suite === "online-mind2web" ? "Blocked" : "Right answer",
  "Median time",
  "Median cost",
  "Median calls",
  "Unmetered calls",
  "Failures by cause",
];

function table(rows: string[][], suite: Suite) {
  const HEADER = header(suite);
  return [HEADER, HEADER.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

const UNMETERED = [
  "Unmetered calls are calls whose replies reported no usage, such as a stream the backend",
  "failed or the arm abandoned: they add nothing to an arm's cost, and the spend total holds",
  "each at the most it could have billed.",
].join(" ");

const NOTES: Record<Suite, string[]> = {
  "track-a": [
    "Success is the Track-A grader's verdict: the right answer, the right side effects, the",
    "evidence seen by the model, no failure, and within the time limit. The interval is a",
    "bootstrap of the success rate (`bootstrap.ts`). Right answer counts runs whose",
    "answer matched whatever the other checks said. Cost is metered at list price by the proxy.",
    UNMETERED,
  ],
  "online-mind2web": [
    "Success is WebJudge's verdict on the trajectory the harness captured: the same screenshots,",
    "taken the same way for every arm, and the agent's tool calls. Blocked counts runs a bot check,",
    "access wall or outage kept out; they count neither as successes nor as failures, and a task",
    "every arm was blocked on is left out. The interval is a bootstrap of the success rate",
    "(`bootstrap.ts`). Cost is the arm's own model calls at list price; the judge's",
    "calls are counted apart.",
    UNMETERED,
  ],
  causes: [
    "Success is the fixture's own grade (`causes/`): the requested answer, the effect the site",
    "recorded (a filter applied, an item in the cart, a move played), no failure, and within the",
    "time limit; no model grades it. Right answer counts runs whose answer matched whatever the",
    "site recorded. The interval is a bootstrap of the success rate (`bootstrap.ts`). Cost is",
    "metered at list price by the proxy.",
    UNMETERED,
  ],
};

export function reportMarkdown(
  comparison: ReturnType<typeof compare>,
  context: {
    title: string;
    lines: string[];
    suite: Suite;
    arms: readonly string[];
    tasks: readonly TaskResult[];
    paired: readonly Paired[];
    flips?: readonly Flip[][];
    baseline?: { arms: readonly BaselineArm[]; measuredAt: string };
  },
) {
  const suite = context.suite;
  const baseline = context.baseline;
  const oldest = baseline
    ? Math.max(
        ...baseline.arms.flatMap((arm) =>
          arm.batches.map((batch) => hoursBetween(baseline.measuredAt, batch.startedAt)),
        ),
      )
    : 0;
  return [
    `# ${context.title}`,
    "",
    ...context.lines,
    "",
    ...(baseline
      ? [
          "## Baseline",
          "",
          "Arms this batch did not run, from stored batches measured the same way (suite, model, effort, limits, task data, judge and grading code), on this batch's tasks:",
          "",
          ...baseline.arms.map((arm) => baselineLine(arm, baseline.measuredAt)),
          ...(baseline.arms.some((arm) => arm.batches.some((batch) => batch.gradingFromRevision))
            ? [
                "",
                "\\* The batch's manifest predates recorded grading: its grading code was read from its revision, and a dirty checkout's changes could not be.",
              ]
            : []),
          ...(suite === "online-mind2web" && oldest > 24
            ? [
                "",
                `The oldest baseline run started ${oldest.toFixed(1)} hours before this batch. Live sites drift: compare against competitor runs no older than about a day, and refresh the baseline (README, "A Quiet-only round").`,
              ]
            : []),
          "",
        ]
      : []),
    "## By arm",
    "",
    table(
      comparison.arms.map((summary) => row(summary, suite)),
      suite,
    ),
    "",
    "## By arm and scenario",
    "",
    table(
      comparison.scenarios.map((summary) => row(summary, suite)),
      suite,
    ),
    ...(comparison.excluded.length
      ? ["", `Left out, blocked for every arm in every run: ${comparison.excluded.join(", ")}.`]
      : []),
    "",
    "## By task",
    "",
    "Successes among the runs that count, per arm.",
    "",
    taskTable(context.tasks, context.arms, new Set(baseline?.arms.map((arm) => arm.arm))),
    ...(context.paired.length
      ? [
          "",
          "## Paired by task",
          "",
          "The difference of success rates on each task both arms ran, averaged over those tasks, with a 95% bootstrap interval resampling tasks: the comparison that holds the tasks' very different difficulty fixed.",
          "",
          ...context.paired.map(pairedLine),
        ]
      : []),
    ...(context.flips?.some((list) => list.length)
      ? [
          "",
          "## Flips",
          "",
          "The tasks on which the paired arms differ, largest first, with each run that counts: the traces to read for why.",
          "",
          ...context.flips.flatMap((list) => list.map(flipLine)),
        ]
      : []),
    "",
    ...NOTES[suite],
    "",
  ].join("\n");
}

/** What a report says about the batch, or the batches, its runs came from. */
export type ReportSource = {
  suite: Suite;
  model: string;
  effort: string;
  fake: boolean;
  maxSteps: number;
  /** A run's time limit, when the batch recorded it. */
  maxSeconds?: number;
  split: string;
  arms: readonly string[];
  scenarios: readonly string[];
  judge?: { method: string; model: string; effort: string };
  /** Runs planned in the batches the report covers. */
  planned: number;
  /** Why a batch stopped early, one entry per batch that did. */
  stopped: string[];
  spentUsd: number;
  capUsd: number;
  /** The batches the runs came from, relative to the repository root. */
  batches: string[];
  /** Which parts of a split suite the report covers, as "part 2 of 3". */
  parts?: string;
  date: string;
  /** Runs of arms the batches did not run, from stored batches, and when these batches started. */
  baseline?: Baseline & { measuredAt: string };
};

/** The report of `records`: `report.json`'s content and `report.md`'s text. */
export function batchReport(records: RunRecord[], source: ReportSource) {
  const arms = [...source.arms, ...(source.baseline?.arms.map((arm) => arm.arm) ?? [])];
  const everyRecord = [...records, ...(source.baseline?.records ?? [])];
  const comparison = compare(everyRecord, arms, source.scenarios);
  const tasks = byTask(
    everyRecord,
    arms,
    source.scenarios.filter((scenario) => !comparison.excluded.includes(scenario)),
  );
  const pairs = pairedAll(tasks, arms);
  const flipped = pairs.map((pair) =>
    flips(
      everyRecord,
      pair.arm,
      pair.against,
      tasks.map((task) => task.scenario),
    ),
  );
  const notRun = source.planned - records.length;
  const judgeUsd = records.reduce((total, record) => total + (record.judge?.usd ?? 0), 0);
  const judgeCalls = records.reduce((total, record) => total + (record.judge?.calls ?? 0), 0);
  const unmetered = records.reduce(
    (total, record) => ({
      // Runs from before unmetered calls were counted add none.
      calls: total.calls + (record.model.unmeteredCalls ?? 0) + (record.judge?.unmeteredCalls ?? 0),
      usd: total.usd + (record.model.unmeteredUsd ?? 0) + (record.judge?.unmeteredUsd ?? 0),
    }),
    { calls: 0, usd: 0 },
  );
  const stopped = source.stopped.length ? source.stopped.join(" and ") : undefined;
  const several = source.batches.length > 1;
  const markdown = reportMarkdown(comparison, {
    title: `Browser benchmark${{ "track-a": "", "online-mind2web": ", Online-Mind2Web", causes: ", failure causes" }[source.suite]}, ${source.date}`,
    suite: source.suite,
    arms,
    tasks,
    paired: pairs,
    flips: flipped,
    ...(source.baseline
      ? { baseline: { arms: source.baseline.arms, measuredAt: source.baseline.measuredAt } }
      : {}),
    lines: [
      `${records.length} of ${source.planned} planned runs${source.parts ? ` (${source.parts})` : ""}` +
        (stopped ? `; stopped by ${stopped}, ${notRun} not run.` : "."),
      `Model ${source.model} at ${source.effort} effort${source.fake ? ", served by the fake Codex backend (scripted, not a model)" : ""}; at most ${source.maxSteps} model requests${source.maxSeconds === undefined ? "" : ` and ${source.maxSeconds} s`} per run${source.suite === "track-a" ? `; ${source.split} variants` : ""}.`,
      ...(source.suite === "online-mind2web" && source.judge
        ? [
            `Tasks: ${source.scenarios.length} of Online-Mind2Web's 300 (\`evals/online-mind2web/selection.json\`), on their live sites.`,
            `Graded by ${source.judge.method} on ${source.judge.model} at ${source.judge.effort} effort: ${judgeCalls} judge calls, ${formatUsd(judgeUsd)}, counted apart from the arms' cost below.`,
            "Judge validation: the port sends the messages the vendored upstream code sends and reads replies as it does (`webjudge.test.ts`), and reads all 1,790 of upstream's published o4-mini verdicts and 29,791 screenshot scores as upstream recorded them (`check-upstream.ts`). Its agreement with human labels on these runs is measured by `online-mind2web/judge-agreement.ts` once the runs are labelled; upstream reports 87.4% for GPT-6 Luna on its six agents.",
          ]
        : []),
      `Spend ${formatUsd(source.spentUsd)} of ${several ? "caps totalling" : "a"} ${formatUsd(source.capUsd)}${several ? "" : " cap"}${judgeUsd ? ` (arms ${formatUsd(source.spentUsd - judgeUsd)}, judge ${formatUsd(judgeUsd)})` : ""}${unmetered.calls ? `, of which ${formatUsd(unmetered.usd)} holds ${unmetered.calls} unmetered ${unmetered.calls === 1 ? "call" : "calls"} at ${unmetered.calls === 1 ? "its" : "their"} bound` : ""}. ${several ? "Batches" : "Batch"}: ${source.batches.map((batch) => `\`${batch}\``).join(", ")}.`,
    ],
  });
  const json = {
    suite: source.suite,
    comparison,
    byTask: tasks,
    paired: pairs,
    flips: flipped.flat(),
    ...(source.baseline ? { baseline: { arms: source.baseline.arms } } : {}),
    notRun,
    stoppedBecause: stopped ?? null,
    spentUsd: source.spentUsd,
    judgeUsd,
    judgeCalls,
    unmeteredCalls: unmetered.calls,
    unmeteredUsd: unmetered.usd,
    batches: source.batches,
    ...(source.parts ? { parts: source.parts } : {}),
  };
  return { json, markdown };
}
