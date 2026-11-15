import { expect, test } from "bun:test";
import { comparePaired } from "./compare";

test("paired comparisons enforce planned-case completeness and bootstrap declared metrics", () => {
  const before = {
    plannedCases: ["a", "b"],
    rows: [
      { case: "a", metrics: { pass: false, cost: 10 } },
      { case: "b", metrics: { pass: true, cost: 8 } },
    ],
  };
  const after = {
    plannedCases: ["a", "b"],
    rows: [
      { case: "a", metrics: { pass: true, cost: 9 } },
      { case: "b", metrics: { pass: true, cost: 7 } },
    ],
  };
  const result = comparePaired(
    before,
    after,
    [
      { name: "pass", direction: "higher" },
      { name: "cost", direction: "lower" },
    ],
    { minimumScenarios: 2 },
  );
  expect(result.compatible).toBe(true);
  if (result.compatible) {
    expect(result.rows.map((row) => row.deltas)).toEqual([
      { pass: 1, cost: 1 },
      { pass: 0, cost: 1 },
    ]);
    expect(result.metrics.cost).toMatchObject({
      meanDelta: 1,
      verdict: "better",
      confidenceInterval: { low: 1, high: 1 },
    });
  }
  const mismatch = comparePaired(before, { plannedCases: ["a", "b"], rows: [after.rows[0]!] }, [
    { name: "pass", direction: "higher" },
  ]);
  expect(mismatch).toMatchObject({ compatible: false, missingCases: { uncollectedAfter: ["b"] } });
  expect(result.compatible && result.verdict).toBe("better");
  const singleScenario = comparePaired(
    { plannedCases: ["a"], rows: [{ case: "a", metrics: { cost: 2 } }] },
    { plannedCases: ["a"], rows: [{ case: "a", metrics: { cost: 1 } }] },
    [{ name: "cost", direction: "lower" }],
  );
  expect(singleScenario.compatible && singleScenario.metrics.cost?.verdict).toBe(
    "insufficient scenarios",
  );
});

test("rejects crashed, missing and duplicate planned repetitions before comparison", () => {
  const attempts = [
    { caseId: "a", repetition: 1, status: "graded" as const },
    { caseId: "a", repetition: 2, status: "crashed" as const },
  ];
  const compared = comparePaired(
    { plannedCases: ["a"], rows: [{ case: "a", metrics: { pass: 1 } }], attempts },
    { plannedCases: ["a"], rows: [{ case: "a", metrics: { pass: 1 } }], attempts },
    [{ name: "pass", direction: "higher" }],
  );
  expect(compared).toMatchObject({
    compatible: false,
    attemptIssues: { incompleteBefore: ["a#2"], incompleteAfter: ["a#2"] },
  });
  const duplicate = comparePaired(
    {
      plannedCases: ["a"],
      rows: [
        { case: "a", metrics: {} },
        { case: "a", metrics: {} },
      ],
    },
    { plannedCases: ["a"], rows: [{ case: "a", metrics: {} }] },
    [],
  );
  expect(duplicate.compatible).toBe(false);
});

test("rejects attempts lost to infrastructure like crashed ones", () => {
  const attempts = [
    { caseId: "a", repetition: 1, status: "graded" as const },
    { caseId: "a", repetition: 2, status: "infra" as const },
  ];
  const rows = [{ case: "a", metrics: { pass: 1 } }];
  const compared = comparePaired(
    { plannedCases: ["a"], rows, attempts },
    { plannedCases: ["a"], rows, attempts: attempts.slice(0, 1) },
    [{ name: "pass", direction: "higher" }],
  );
  expect(compared).toMatchObject({
    compatible: false,
    attemptIssues: { incompleteBefore: ["a#2"], incompleteAfter: [] },
  });
});

test("uses a primary scenario objective, applies an A/A noise band and checks provenance", () => {
  const plannedCases = ["a", "b", "c", "d", "e"];
  const beforeRows = plannedCases.map((scenario) => ({
    case: scenario,
    metrics: { regret: 0.5, pass: 1 },
  }));
  const afterRows = plannedCases.map((scenario) => ({
    case: scenario,
    metrics: { regret: 0.3, pass: 0 },
  }));
  const before = {
    plannedCases,
    rows: beforeRows,
    caseDefinitionHash: "same",
    referenceVersion: "v1",
    date: "2026-01-01",
  };
  const after = {
    plannedCases,
    rows: plannedCases.map((scenario) => ({ case: scenario, metrics: { regret: 0.3, pass: 1 } })),
    caseDefinitionHash: "same",
    referenceVersion: "v1",
    date: "2026-01-01",
  };
  const result = comparePaired(
    before,
    after,
    [
      { name: "regret", direction: "lower" },
      { name: "pass", direction: "higher" },
    ],
    { primaryMetric: "regret", guardrails: ["pass"], noiseBands: { regret: 0.2 } },
  );
  expect(result.compatible && result.verdict).toBe("can't tell");
  const guardrailResult = comparePaired(
    before,
    { ...after, rows: afterRows },
    [
      { name: "regret", direction: "lower" },
      { name: "pass", direction: "higher" },
    ],
    { primaryMetric: "regret", guardrails: ["pass"] },
  );
  expect(guardrailResult.compatible && guardrailResult.verdict).toBe("worse");
  const mismatch = comparePaired(before, { ...after, referenceVersion: "v2" }, [
    { name: "regret", direction: "lower" },
  ]);
  expect(mismatch).toMatchObject({ compatible: false, provenanceCompatible: false });
});
