/** What a batch will run, in what order, and what it may cost. */
import type { PlannedCalls } from "@quietlabs/development-support/spend-guard";
import type { ArmName } from "./arms/arm";

export type PlannedRun = {
  index: number;
  repetition: number;
  /** A Track-A family, or an Online-Mind2Web task id. */
  scenario: string;
  arm: ArmName;
};

/**
 * Every arm runs every scenario once per repetition, interleaved: within a repetition the
 * scenarios alternate, and the arms' order rotates from one scenario and repetition to the next,
 * so no arm always goes first, last, or straight after another one.
 */
export function schedule(options: {
  arms: readonly ArmName[];
  scenarios: readonly string[];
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

/** What one Online-Mind2Web run's WebJudge may ask, per call kind (`online-mind2web/webjudge.ts`). */
export const JUDGE_CALLS = {
  /** One call: the task in, a numbered list out (reasoning included). */
  keyPoints: { inputTokens: 1_000, outputTokens: 2_000 },
  /** One call per look, and the observer looks once per model request: a screenshot at high detail. */
  screenshot: { inputTokens: 3_000, outputTokens: 2_000 },
  /** One call: up to 50 screenshots, their reasons and the action history. */
  outcome: { inputTokens: 80_000, outputTokens: 4_000 },
} as const;

/**
 * The spend guard's plan: every run at its call limit, each call at `inputTokens` uncached input
 * (20,000 by default, the convention of `packages/browser/evals/shared/spend.ts`) and 1,500
 * output tokens. It errs high; these tasks usually take a handful of calls. With a judge, every
 * run is also judged at its worst: a screenshot call for each of its model calls.
 */
export function spendPlan(
  runs: readonly PlannedRun[],
  model: string,
  maxSteps: number,
  options: { inputTokens?: number; judgeModel?: string } = {},
): PlannedCalls[] {
  const calls = runs.reduce((total, run) => total + callsPerRun(run.arm, maxSteps), 0);
  const plan: PlannedCalls[] = [
    { model, calls, inputTokens: options.inputTokens ?? 20_000, outputTokens: 1_500 },
  ];
  if (options.judgeModel)
    plan.push(
      { model: options.judgeModel, calls: runs.length, ...JUDGE_CALLS.keyPoints },
      { model: options.judgeModel, calls, ...JUDGE_CALLS.screenshot },
      { model: options.judgeModel, calls: runs.length, ...JUDGE_CALLS.outcome },
    );
  return plan;
}
