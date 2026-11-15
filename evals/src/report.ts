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
  medianUsd: number | null;
  totalUsd: number;
  medianCalls: number | null;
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
  "Failures by cause",
];

function table(rows: string[][], suite: Suite) {
  const HEADER = header(suite);
  return [HEADER, HEADER.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

const NOTES: Record<Suite, string[]> = {
  "track-a": [
    "Success is the Track-A grader's verdict: the right answer, the right side effects, the",
    "evidence seen by the model, no failure, and within the time limit. The interval is a",
    "bootstrap of the success rate (`@quietlabs/evals/compare`). Right answer counts runs whose",
    "answer matched whatever the other checks said. Cost is metered at list price by the proxy.",
  ],
  "online-mind2web": [
    "Success is WebJudge's verdict on the trajectory the harness captured: the same screenshots,",
    "taken the same way for every arm, and the agent's tool calls. Blocked counts runs a bot check,",
    "access wall or outage kept out; they count neither as successes nor as failures, and a task",
    "every arm was blocked on is left out. The interval is a bootstrap of the success rate",
    "(`@quietlabs/evals/compare`). Cost is the arm's own model calls at list price; the judge's",
    "calls are counted apart.",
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
