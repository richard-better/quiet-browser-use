/** What a batch will run, in what order, and what it may cost. */
import type { PlannedCalls } from "@quietlabs/development-support/spend-guard";
import type { ArmName } from "./arms/arm";
import type { ScenarioName } from "./scenarios";

export type PlannedRun = {
  index: number;
  repetition: number;
  scenario: ScenarioName;
  arm: ArmName;
};

/**
 * Every arm runs every scenario once per repetition, interleaved: within a repetition the
 * scenarios alternate, and the arms' order rotates from one scenario and repetition to the next,
 * so no arm always goes first, last, or straight after another one.
 */
export function schedule(options: {
  arms: readonly ArmName[];
  scenarios: readonly ScenarioName[];
  repetitions: number;
}): PlannedRun[] {
  const runs: PlannedRun[] = [];
  for (let repetition = 1; repetition <= options.repetitions; repetition++)
    options.scenarios.forEach((scenario, offset) => {
      const shift = (repetition - 1 + offset) % options.arms.length;
      const order = [...options.arms.slice(shift), ...options.arms.slice(0, shift)];
      for (const arm of order) runs.push({ index: runs.length + 1, repetition, scenario, arm });
    });
  return runs;
}

/** The most model calls one run of an arm makes: its step limit, plus the one delivery repair the competitors allow. */
export function callsPerRun(arm: ArmName, maxSteps: number) {
  return arm === "quiet" ? maxSteps : maxSteps + 1;
}

/**
 * The spend guard's plan: every run at its call limit, each call at 20,000 uncached input and
 * 1,500 output tokens, the convention of `packages/browser/evals/shared/spend.ts`. It errs high;
 * these tasks usually take a handful of calls.
 */
export function spendPlan(
  runs: readonly PlannedRun[],
  model: string,
  maxSteps: number,
): PlannedCalls[] {
  const calls = runs.reduce((total, run) => total + callsPerRun(run.arm, maxSteps), 0);
  return [{ model, calls, inputTokens: 20_000, outputTokens: 1_500 }];
}
