import { assertSkillCataloguesCompatible, type SkillCatalogue } from "./skill-catalogue";
import { z } from "zod";

export type EvalMetric = number | boolean | undefined;
export type MetricSpec = { name: string; direction: "higher" | "lower" };
export type MetricCase = { case: string; metrics: Record<string, EvalMetric> };
export type AttemptIdentity = {
  caseId: string;
  repetition: number;
  status: "planned" | "collected" | "graded" | "crashed" | "infra";
};

export function bootstrapCI(values: readonly number[], iterations = 10_000, seed = 0x51f15e) {
  if (!values.length) throw new Error("Cannot bootstrap an empty comparison.");
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const means = Array.from({ length: iterations }, () => {
    let total = 0;
    for (let index = 0; index < values.length; index++)
      total += values[Math.floor(random() * values.length)]!;
    return total / values.length;
  }).sort((a, b) => a - b);
  return {
    low: means[Math.floor(iterations * 0.025)]!,
    high: means[Math.min(iterations - 1, Math.floor(iterations * 0.975))]!,
  };
}

/** Better or worse once the interval clears the noise band on one side; otherwise can't tell. */
function metricVerdict(interval: { low: number; high: number } | undefined, noiseBand: number) {
  if (!interval || (interval.low <= noiseBand && interval.high >= -noiseBand)) return "can't tell";
  return interval.low > noiseBand ? "better" : "worse";
}

const numericSchema = z.union([z.number(), z.boolean(), z.undefined()]);
const numeric = (value: EvalMetric) => {
  const parsed = numericSchema.parse(value);
  return parsed === undefined ? undefined : Number(parsed);
};

export function comparePaired(
  before: {
    skillCatalogue?: SkillCatalogue;
    plannedCases: readonly string[];
    rows: readonly MetricCase[];
    attempts?: readonly AttemptIdentity[];
    caseDefinitionHash?: string;
    referenceVersion?: string;
    date?: string;
  },
  after: {
    skillCatalogue?: SkillCatalogue;
    plannedCases: readonly string[];
    rows: readonly MetricCase[];
    attempts?: readonly AttemptIdentity[];
    caseDefinitionHash?: string;
    referenceVersion?: string;
    date?: string;
  },
  metrics: readonly MetricSpec[],
  options: {
    minimumScenarios?: number;
    primaryMetric?: string;
    guardrails?: readonly string[];
    noiseBands?: Readonly<Record<string, number>>;
  } = {},
) {
  assertSkillCataloguesCompatible(before.skillCatalogue, after.skillCatalogue);
  const plannedA = [...before.plannedCases].sort();
  const plannedB = [...after.plannedCases].sort();
  const caseA = [...new Set(before.rows.map((row) => row.case))].sort();
  const caseB = [...new Set(after.rows.map((row) => row.case))].sort();
  const missing = (a: string[], b: string[]) => a.filter((id) => !b.includes(id));
  const missingCases = {
    missingFromBefore: missing(caseB, caseA),
    missingFromAfter: missing(caseA, caseB),
    plannedOnlyBefore: missing(plannedA, plannedB),
    plannedOnlyAfter: missing(plannedB, plannedA),
    uncollectedBefore: missing(plannedA, caseA),
    uncollectedAfter: missing(plannedB, caseB),
    unexpectedBefore: missing(caseA, plannedA),
    unexpectedAfter: missing(caseB, plannedB),
  };
  const attemptKey = (attempt: AttemptIdentity) => `${attempt.caseId}#${attempt.repetition}`;
  const duplicateAttempts = (attempts: readonly AttemptIdentity[] = []) => {
    const keys = attempts.map(attemptKey);
    return [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))].sort();
  };
  const expectedAttempts = [...(before.attempts ?? [])].map(attemptKey).sort();
  const actualAttempts = [...(after.attempts ?? [])].map(attemptKey).sort();
  const attemptIssues = {
    duplicatesBefore: duplicateAttempts(before.attempts),
    duplicatesAfter: duplicateAttempts(after.attempts),
    missingBefore: before.attempts ? missing(actualAttempts, expectedAttempts) : [],
    missingAfter: before.attempts ? missing(expectedAttempts, actualAttempts) : [],
    incompleteBefore: (before.attempts ?? [])
      .filter(
        (attempt) =>
          attempt.status === "crashed" ||
          attempt.status === "infra" ||
          attempt.status === "planned" ||
          attempt.status === "collected",
      )
      .map(attemptKey),
    incompleteAfter: (after.attempts ?? [])
      .filter(
        (attempt) =>
          attempt.status === "crashed" ||
          attempt.status === "infra" ||
          attempt.status === "planned" ||
          attempt.status === "collected",
      )
      .map(attemptKey),
    unexpectedBefore: (before.attempts ?? [])
      .filter((attempt) => !plannedA.includes(attempt.caseId))
      .map(attemptKey),
    unexpectedAfter: (after.attempts ?? [])
      .filter((attempt) => !plannedB.includes(attempt.caseId))
      .map(attemptKey),
  };
  const duplicateRows = (rows: readonly MetricCase[]) => {
    const ids = rows.map((row) => row.case);
    return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))].sort();
  };
  const rowIssues = {
    duplicatesBefore: duplicateRows(before.rows),
    duplicatesAfter: duplicateRows(after.rows),
  };
  const guardrailNames = new Set(options.guardrails ?? []);
  const missingFor = (spec: MetricSpec) => {
    const beforeMissing = before.rows
      .filter((row) => numeric(row.metrics[spec.name]) === undefined)
      .map((row) => `${row.case}:${spec.name}`);
    const afterMissing = after.rows
      .filter((row) => numeric(row.metrics[spec.name]) === undefined)
      .map((row) => `${row.case}:${spec.name}`);
    return [
      ...beforeMissing.map((key) => `before:${key}`),
      ...afterMissing.map((key) => `after:${key}`),
    ];
  };
  // A missing guardrail measurement is reported per metric but must not discard the
  // primary-objective comparison; every other missing metric makes the pair incomparable.
  const missingMetrics = metrics
    .filter((spec) => !guardrailNames.has(spec.name) || spec.name === options.primaryMetric)
    .flatMap(missingFor);
  const unavailableMetrics = Object.fromEntries(
    metrics
      .filter((spec) => guardrailNames.has(spec.name) && spec.name !== options.primaryMetric)
      .map((spec) => [spec.name, missingFor(spec)] as const)
      .filter(([, missing]) => missing.length),
  );
  if (Boolean(before.attempts) !== Boolean(after.attempts)) {
    if (!before.attempts) attemptIssues.missingBefore.push(...actualAttempts);
    if (!after.attempts) attemptIssues.missingAfter.push(...expectedAttempts);
  }
  const provenanceCompatible =
    (!before.caseDefinitionHash || before.caseDefinitionHash === after.caseDefinitionHash) &&
    (!before.referenceVersion || before.referenceVersion === after.referenceVersion) &&
    (!before.date || before.date === after.date);
  if (
    Object.values(missingCases).some((list) => list.length) ||
    Object.values(attemptIssues).some((list) => list.length) ||
    Object.values(rowIssues).some((list) => list.length) ||
    missingMetrics.length ||
    !provenanceCompatible
  )
    return {
      compatible: false as const,
      missingCases,
      attemptIssues,
      rowIssues,
      missingMetrics,
      unavailableMetrics,
      provenanceCompatible,
      metrics: {},
      rows: [],
    };
  const minimum = options.minimumScenarios ?? 5;
  const a = new Map(before.rows.map((row) => [row.case, row]));
  const b = new Map(after.rows.map((row) => [row.case, row]));
  const rows = plannedA.map((caseId) => {
    const delta: Record<string, number | undefined> = {};
    for (const spec of metrics) {
      const left = numeric(a.get(caseId)?.metrics[spec.name]);
      const right = numeric(b.get(caseId)?.metrics[spec.name]);
      if (left !== undefined && right !== undefined)
        delta[spec.name] = (right - left) * (spec.direction === "higher" ? 1 : -1);
    }
    return { case: caseId, deltas: delta };
  });
  const reports = Object.fromEntries(
    metrics.map((spec, index) => {
      const values = rows
        .map((row) => row.deltas[spec.name])
        .filter((value): value is number => value !== undefined);
      const interval = values.length ? bootstrapCI(values, 10_000, 0x51f15e + index) : undefined;
      const mean = values.length
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : undefined;
      let verdict: string;
      if (plannedA.length < minimum) verdict = "insufficient scenarios";
      else if (unavailableMetrics[spec.name]) verdict = "unavailable";
      else verdict = metricVerdict(interval, options.noiseBands?.[spec.name] ?? 0);
      return [
        spec.name,
        {
          direction: spec.direction,
          pairedCases: values.length,
          unavailableCases: plannedA.length - values.length,
          meanDelta: mean,
          confidenceInterval: interval,
          verdict,
        },
      ];
    }),
  );
  const clear = Object.values(reports).filter((item) => item.verdict !== "can't tell");
  const better = clear.filter((item) => item.verdict === "better").length;
  const worse = clear.filter((item) => item.verdict === "worse").length;
  const primary = options.primaryMetric ? reports[options.primaryMetric] : undefined;
  const guardrails = Object.fromEntries(
    (options.guardrails ?? []).map((name) => [name, reports[name]?.verdict ?? "can't tell"]),
  );
  const blockedByGuardrail = Object.values(guardrails).some((item) => item === "worse");
  let verdict: string;
  if (plannedA.length < minimum) verdict = "insufficient scenarios";
  else if (blockedByGuardrail) verdict = "worse";
  else if (primary) verdict = primary.verdict;
  else if (better > worse) verdict = "better";
  else if (worse > better) verdict = "worse";
  else verdict = "can't tell";
  return {
    compatible: true as const,
    metrics: reports,
    rows,
    verdict,
    scenarioCount: plannedA.length,
    minimumScenarios: minimum,
    guardrails,
    unavailableMetrics,
  };
}
