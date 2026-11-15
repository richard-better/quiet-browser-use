import { describe, expect, test } from "bun:test";
import { summarizeRuns } from "./pass-rate";

function report(passes: number, runs: number) {
  return summarizeRuns(
    Array.from({ length: runs }, (_, index) => ({ case: "sample", pass: index < passes })),
  );
}

function interval(passes: number, runs: number) {
  const entry = report(passes, runs).cases[0];
  if (!entry) throw new Error("Expected the sample case in the report.");
  return entry;
}

describe("reported Wilson confidence intervals", () => {
  test("bounds a perfect small sample well below certainty", () => {
    expect(interval(3, 3).low).toBeCloseTo(0.4385, 3);
    expect(interval(10, 10).low).toBeCloseTo(0.7225, 3);
    expect(interval(10, 10).high).toBe(1);
  });

  test("matches the textbook interval for a middling rate", () => {
    const { low, high } = interval(7, 10);
    expect(low).toBeCloseTo(0.3968, 3);
    expect(high).toBeCloseTo(0.8922, 3);
  });
});

describe("reported chance that sampled runs all pass", () => {
  test("is the pass rate at k = 1 and all-or-nothing at k = n", () => {
    expect(report(7, 10).suite.passK[1]).toBeCloseTo(0.7);
    expect(report(9, 10).suite.passK[10]).toBe(0);
    expect(report(10, 10).suite.passK[10]).toBe(1);
  });

  test("is the chance that k runs drawn without replacement all pass", () => {
    expect(report(8, 10).suite.passK[3]).toBeCloseTo((8 * 7 * 6) / (10 * 9 * 8));
    expect(report(2, 10).suite.passK[3]).toBe(0);
  });
});

test("summarizeRuns averages pass^k over cases and reports each case", () => {
  const outcomes = [
    ...Array.from({ length: 10 }, () => ({ case: "steady", pass: true })),
    ...Array.from({ length: 10 }, (_, index) => ({ case: "flaky", pass: index < 5 })),
  ];
  const { cases, suite, lines } = summarizeRuns(outcomes);
  expect(cases.map((entry) => [entry.case, entry.passes, entry.allPassed])).toEqual([
    ["steady", 10, true],
    ["flaky", 5, false],
  ]);
  expect(suite.passK[1]).toBeCloseTo(0.75);
  expect(suite.passK[10]).toBeCloseTo(0.5);
  expect(lines.at(-1)).toBe(
    "all: 15/20 passed (75%, 95% CI 50%-100%); pass^1 75%, pass^3 54%, pass^10 50%",
  );
});
