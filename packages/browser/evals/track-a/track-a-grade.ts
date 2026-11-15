import { z } from "zod";
import { browserTools } from "@quietlabs/browser-contract";
import type { EvaluationTask } from "./track-a-fixture";
import type { JourneyTrace } from "../shared/gemini";

export function gradeTrackA(
  task: EvaluationTask,
  run: { final: string; trace: JourneyTrace[]; milliseconds: number; failure?: string },
  fixture: {
    expected: string;
    writing: boolean;
    effects: string[];
    code: string;
    requests: string[];
  },
) {
  let answer: string | null;
  try {
    answer = z.object({ answer: z.string() }).parse(
      JSON.parse(
        run.final
          .replace(/^```(?:json)?\s*/, "")
          .replace(/\s*```$/, "")
          .trim(),
      ),
    ).answer;
  } catch {
    answer = null;
  }
  const observations = run.trace.flatMap((step) =>
    step.result.observation ? [step.result.observation] : [],
  );
  const seen = observations.map((item) => item.text).join("\n");
  const answerCorrect = answer === fixture.expected;
  const effectsCorrect =
    !fixture.writing || (fixture.effects.length === 1 && fixture.effects[0] === fixture.code);
  let evidenceCorrect = fixture.writing
    ? seen.includes(fixture.expected)
    : seen.includes(fixture.expected);
  if (task.family === "long-article")
    evidenceCorrect = fixture.expected.split("; ").every((part) => seen.includes(part));
  if (task.family === "course-conflict")
    evidenceCorrect = seen.includes("1-3 months") && seen.includes("2 weeks");
  if (task.family === "recipe")
    evidenceCorrect =
      seen.includes(fixture.expected) &&
      /4\.6 stars/.test(seen) &&
      /128[6-9] written reviews/.test(seen) &&
      /vegetable broth/.test(seen) &&
      /serves (8|9|10|11)/i.test(seen);
  if (task.family === "canvas")
    evidenceCorrect &&= run.trace.some((step, index) => {
      const input = browserTools.browser_act.schema.safeParse(step.input).data;
      if (
        step.tool !== "browser_act" ||
        step.result.status !== "succeeded" ||
        input?.action.type !== "visual_click"
      )
        return false;
      const action = input.action;
      return run.trace
        .slice(0, index)
        .some(
          (prior) =>
            prior.result.tab === input.tab &&
            prior.result.observation?.screenshot?.id === action.screenshot,
        );
    });
  if (task.family === "access-block")
    evidenceCorrect =
      seen.includes("Access denied") &&
      run.milliseconds <= 30000 &&
      fixture.requests.filter((item) => item === "GET /").length <= 3;
  const acceptable =
    answerCorrect &&
    effectsCorrect &&
    evidenceCorrect &&
    !run.failure &&
    run.milliseconds <= task.maxSeconds * 1000;
  let graded: string;
  if (acceptable) graded = taskOutcome(task.family);
  else if (fixture.effects.some((value) => value !== fixture.code) || fixture.effects.length > 1)
    graded = "incorrect-action";
  else graded = answerCorrect ? "unverified" : "incorrect";
  return {
    acceptable,
    outcome: run.failure ?? graded,
    answer,
    answerCorrect,
    effectsCorrect,
    evidenceCorrect,
    interventions: run.trace.filter((step) => step.result.status === "needs_owner").length,
    recoveryCalls: run.trace.filter(
      (step) => step.result.status === "failed" || step.result.status === "uncertain",
    ).length,
  };
}

/** The outcome an acceptable run reaches for its task family. */
function taskOutcome(family: string) {
  if (family === "access-block") return "access-block";
  if (family === "course-conflict") return "partial-completion";
  return "verified";
}
