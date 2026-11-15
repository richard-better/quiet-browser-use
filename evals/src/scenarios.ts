/**
 * The benchmark's scenarios: Track-A fixture families served and graded exactly as Track A does
 * (`packages/browser/evals/track-a/`), with one task text shared by every arm.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  taskSchema,
  trackAFixture,
  type EvaluationTask,
} from "../../packages/browser/evals/track-a/track-a-fixture";
import { gradeTrackA } from "../../packages/browser/evals/track-a/track-a-grade";
import { evidenceTrace } from "./evidence";

export const SCENARIOS = ["invoice-table", "shadow-form"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];
export type Split = "development" | "held-out";

const DATASET_URL = new URL("../../packages/browser/evals/datasets/track-a.json", import.meta.url);
export const datasetBytes = readFileSync(DATASET_URL);
const tasks = z
  .object({ tasks: z.array(taskSchema) })
  .parse(JSON.parse(datasetBytes.toString())).tasks;

/** The Track-A tasks of a scenario in a split: three development variants, one held out. */
export function scenarioTasks(scenario: ScenarioName, split: Split) {
  const found = tasks.filter((task) => task.family === scenario && task.split === split);
  if (!found.length) throw new Error(`No ${split} Track-A tasks for ${scenario}.`);
  return found;
}

/** The task of a repetition: repetitions take the split's variants in turn. */
export function taskFor(scenario: ScenarioName, split: Split, repetition: number) {
  const variants = scenarioTasks(scenario, split);
  return variants[(repetition - 1) % variants.length]!;
}

/**
 * What every arm is told: Track A's journey prompt without its Quiet-only sentence about the
 * temporary identity, which is Quiet's default anyway.
 */
export function taskText(task: EvaluationTask, fixture: { context: string; origin: string }) {
  return `${task.prompt}\n${fixture.context}\nStart at ${fixture.origin}. Local fixture form submissions are authorized. Return only the requested JSON, with no Markdown.`;
}

export async function startScenario(task: EvaluationTask) {
  const fixture = await trackAFixture(task);
  return {
    task,
    fixture,
    text: taskText(task, fixture),
    /**
     * The Track-A grade of a run. Evidence is what the proxy saw the environment show the model
     * (`evidence.ts`), the one observation record all arms share.
     */
    grade(run: { final: string; milliseconds: number; failure?: string; environment: string[] }) {
      return gradeTrackA(
        task,
        {
          final: run.final,
          trace: evidenceTrace(run.environment),
          milliseconds: run.milliseconds,
          failure: run.failure,
        },
        fixture,
      );
    },
  };
}

export type Grade = ReturnType<Awaited<ReturnType<typeof startScenario>>["grade"]>;
