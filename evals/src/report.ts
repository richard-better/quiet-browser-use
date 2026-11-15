/** The comparison a batch's runs add up to: per arm, and per arm and scenario. */
import { bootstrapCI } from "@quietlabs/evals/compare";
import { formatUsd } from "./format";
import type { RunRecord } from "./record";

export type ArmSummary = {
  arm: string;
  scenario: string | null;
  /** Runs that ran to an outcome; runs the cap stopped before they started are not among them. */
  runs: number;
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
  const ran = records.filter((record) => record.failure !== "spend-cap");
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
    successes,
    successRate: ran.length ? successes / ran.length : null,
    interval: ran.length ? bootstrapCI(outcomes) : null,
    correctAnswers: ran.filter((record) => record.grade.answerCorrect).length,
    medianSeconds: median(ran.map((record) => record.milliseconds / 1000)),
    medianUsd: median(ran.map((record) => record.model.usd)),
    totalUsd: records.reduce((total, record) => total + record.model.usd, 0),
    medianCalls: median(ran.map((record) => record.model.calls)),
    failures,
    efforts: [...new Set(ran.flatMap((record) => record.model.efforts))].sort(),
  };
}

export function compare(
  records: RunRecord[],
  arms: readonly string[],
  scenarios: readonly string[],
) {
  return {
    arms: arms.map((arm) =>
      summarize(
        arm,
        null,
        records.filter((record) => record.arm === arm),
      ),
    ),
    scenarios: scenarios.flatMap((scenario) =>
      arms.map((arm) =>
        summarize(
          arm,
          scenario,
          records.filter((record) => record.arm === arm && record.scenario === scenario),
        ),
      ),
    ),
  };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function row(summary: ArmSummary) {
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
    `${summary.correctAnswers}/${summary.runs}`,
    summary.medianSeconds === null ? "-" : `${summary.medianSeconds.toFixed(1)} s`,
    summary.medianUsd === null ? "-" : formatUsd(summary.medianUsd),
    summary.medianCalls === null ? "-" : String(summary.medianCalls),
    failures,
  ];
}

const HEADER = [
  "Arm",
  "Success",
  "95% interval",
  "Right answer",
  "Median time",
  "Median cost",
  "Median calls",
  "Failures by cause",
];

function table(rows: string[][]) {
  return [HEADER, HEADER.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

export function reportMarkdown(
  comparison: ReturnType<typeof compare>,
  context: { title: string; lines: string[] },
) {
  return [
    `# ${context.title}`,
    "",
    ...context.lines,
    "",
    "## By arm",
    "",
    table(comparison.arms.map(row)),
    "",
    "## By arm and scenario",
    "",
    table(comparison.scenarios.map(row)),
    "",
    "Success is the Track-A grader's verdict: the right answer, the right side effects, the",
    "evidence seen by the model, no failure, and within the time limit. The interval is a",
    "bootstrap of the success rate (`@quietlabs/evals/compare`). Right answer counts runs whose",
    "answer matched whatever the other checks said. Cost is metered at list price by the proxy.",
    "",
  ].join("\n");
}
