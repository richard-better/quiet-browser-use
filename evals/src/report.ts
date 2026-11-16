/** The comparison a batch's runs add up to: per arm, and per arm and scenario. */
import { bootstrapCI } from "@quietlabs/evals/compare";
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

const percent = (value: number) => `${Math.round(value * 100)}%`;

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
    suite === "track-a" ? `${summary.correctAnswers}/${summary.runs}` : String(summary.blocked),
    summary.medianSeconds === null ? "-" : `${summary.medianSeconds.toFixed(1)} s`,
    summary.medianUsd === null ? "-" : formatUsd(summary.medianUsd),
    summary.medianCalls === null ? "-" : String(summary.medianCalls),
    summary.unmeteredCalls === null ? "not counted" : String(summary.unmeteredCalls),
    failures,
  ];
}

export type Suite = "track-a" | "online-mind2web";

const header = (suite: Suite) => [
  "Arm",
  "Success",
  "95% interval",
  suite === "track-a" ? "Right answer" : "Blocked",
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
    "bootstrap of the success rate (`@quietlabs/evals/compare`). Right answer counts runs whose",
    "answer matched whatever the other checks said. Cost is metered at list price by the proxy.",
    UNMETERED,
  ],
  "online-mind2web": [
    "Success is WebJudge's verdict on the trajectory the harness captured: the same screenshots,",
    "taken the same way for every arm, and the agent's tool calls. Blocked counts runs a bot check,",
    "access wall or outage kept out; they count neither as successes nor as failures, and a task",
    "every arm was blocked on is left out. The interval is a bootstrap of the success rate",
    "(`@quietlabs/evals/compare`). Cost is the arm's own model calls at list price; the judge's",
    "calls are counted apart.",
    UNMETERED,
  ],
};

export function reportMarkdown(
  comparison: ReturnType<typeof compare>,
  context: { title: string; lines: string[]; suite: Suite },
) {
  const suite = context.suite;
  return [
    `# ${context.title}`,
    "",
    ...context.lines,
    "",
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
};

/** The report of `records`: `report.json`'s content and `report.md`'s text. */
export function batchReport(records: RunRecord[], source: ReportSource) {
  const comparison = compare(records, source.arms, source.scenarios);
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
    title: `Browser benchmark${source.suite === "track-a" ? "" : ", Online-Mind2Web"}, ${source.date}`,
    suite: source.suite,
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
