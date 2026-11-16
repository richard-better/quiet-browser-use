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

/** One part of a suite split to run in several sittings: `index` of `count`, from 1. */
export type Part = { index: number; count: number };

/** `--part=2/3`, checked. */
export function parsePart(text: string): Part {
  const match = /^(\d+)\/(\d+)$/.exec(text.trim());
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || count < 1 || index < 1 || index > count)
    throw new Error(
      `--part takes <index>/<count>, as 2/3, with 1 <= index <= count; got "${text}".`,
    );
  return { index, count };
}

/**
 * Every arm runs every scenario once per repetition, interleaved: within a repetition the
 * scenarios alternate, and the arms' order rotates from one scenario and repetition to the next,
 * so no arm always goes first, last, or straight after another one.
 *
 * With `part`, the schedule's blocks (a scenario in a repetition, every arm once) are dealt to the
 * parts in turn, and the arms' order rotates over the part's own blocks, so each part is a fair
 * comparison on its own. A run keeps the index of its block's place in the whole schedule, so the
 * parts' runs never share a name, and together they are every run of the whole schedule.
 */
export function schedule(options: {
  arms: readonly ArmName[];
  scenarios: readonly string[];
  repetitions: number;
  part?: Part;
}): PlannedRun[] {
  const part = options.part ?? { index: 1, count: 1 };
  const runs: PlannedRun[] = [];
  let block = 0;
  for (let repetition = 1; repetition <= options.repetitions; repetition++) {
    let position = 0;
    for (const scenario of options.scenarios) {
      if (block % part.count === part.index - 1) {
        const shift = (repetition - 1 + position) % options.arms.length;
        const order = [...options.arms.slice(shift), ...options.arms.slice(0, shift)];
        order.forEach((arm, slot) =>
          runs.push({ index: block * options.arms.length + slot + 1, repetition, scenario, arm }),
        );
        position++;
      }
      block++;
    }
  }
  return runs;
}

/**
 * The most model calls one run of an arm makes: its step limit, plus the one delivery repair the
 * competitors allow. Quiet's agent also asks a step check about a turn's kept step and a finish
 * check about a report, at most twice; this counts one step check a turn, which a page_batch of
 * several kept steps can pass, and the cap still bounds it.
 */
export function callsPerRun(arm: ArmName, maxSteps: number) {
  if (arm === "quiet") return maxSteps;
  if (arm === "quiet-agent") return 2 * maxSteps + 2;
  return maxSteps + 1;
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
