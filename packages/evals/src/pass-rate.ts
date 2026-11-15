import { bootstrapCI } from "./compare";

/**
 * Pass rates for repeated eval runs, so a small count such as "3/3" reads with its uncertainty.
 *
 * - The Wilson score interval bounds a case's true pass rate (95% by default); 3/3 has a lower
 *   bound of 44%, 10/10 of 72%.
 * - pass^k is the chance that k independent runs of a case all pass, estimated without bias from
 *   c passes in n runs as C(c, k) / C(n, k) (tau-bench). A suite's pass^k is the mean over cases.
 */

export type RunOutcome = { case: string; pass: boolean };

/** The Wilson score interval for `passes` out of `runs`, as fractions. */
function wilson(passes: number, runs: number, z = 1.96) {
  if (runs === 0) return { low: 0, high: 1 };
  const rate = passes / runs;
  const z2 = z * z;
  const centre = (rate + z2 / (2 * runs)) / (1 + z2 / runs);
  const spread =
    (z / (1 + z2 / runs)) * Math.sqrt((rate * (1 - rate)) / runs + z2 / (4 * runs * runs));
  return { low: Math.max(0, centre - spread), high: Math.min(1, centre + spread) };
}

/** The unbiased estimate of the chance that `k` runs all pass, given `passes` out of `runs`. */
function passHatK(passes: number, runs: number, k: number) {
  if (k > runs) throw new Error(`pass^${k} needs at least ${k} runs, not ${runs}`);
  let estimate = 1;
  for (let index = 0; index < k; index++) estimate *= (passes - index) / (runs - index);
  return Math.max(0, estimate);
}

const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** Per-case and suite pass rates, with Wilson intervals and pass^k, as JSON and printable lines. */
export function summarizeRuns(outcomes: RunOutcome[]) {
  const names = [...new Set(outcomes.map((outcome) => outcome.case))];
  const cases = names.map((name) => {
    const own = outcomes.filter((outcome) => outcome.case === name);
    const passes = own.filter((outcome) => outcome.pass).length;
    const interval = wilson(passes, own.length);
    return {
      case: name,
      passes,
      runs: own.length,
      rate: own.length ? passes / own.length : 0,
      low: interval.low,
      high: interval.high,
      allPassed: passes === own.length,
    };
  });
  const passes = cases.reduce((sum, entry) => sum + entry.passes, 0);
  const runs = cases.reduce((sum, entry) => sum + entry.runs, 0);
  const fewest = Math.min(...cases.map((entry) => entry.runs));
  const ks = [...new Set([1, 3, fewest])].filter((k) => k <= fewest).sort((a, b) => a - b);
  const passK = Object.fromEntries(
    ks.map((k) => [
      k,
      cases.reduce((sum, entry) => sum + passHatK(entry.passes, entry.runs, k), 0) / cases.length,
    ]),
  );
  const rate = cases.length ? cases.reduce((sum, entry) => sum + entry.rate, 0) / cases.length : 0;
  const interval = cases.length
    ? bootstrapCI(cases.map((entry) => entry.rate))
    : { low: 0, high: 1 };
  const suite = { passes, runs, rate, ...interval, passK };
  const lines = [
    ...cases.map(
      (entry) =>
        `${entry.case}: ${entry.passes}/${entry.runs} passed (${percent(entry.rate)}, 95% CI ${percent(entry.low)}-${percent(entry.high)})`,
    ),
    `all: ${passes}/${runs} passed (${percent(suite.rate)}, 95% CI ${percent(interval.low)}-${percent(interval.high)}); ` +
      ks.map((k) => `pass^${k} ${percent(passK[k]!)}`).join(", "),
  ];
  return { cases, suite, lines };
}
