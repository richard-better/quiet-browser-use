/**
 * How the benchmark grades a run: Track A's grader (`packages/browser/evals/track-a/`) decides
 * the answer, the side effects, the failure and the time limit, and the evidence comes from what
 * the environment showed the model (`evidence.ts`), the one record every arm shares.
 *
 * Track A's evidence check works on that text for nine families. Three need the benchmark's own
 * rule, because Track A's can be passed without doing the task or cannot be passed by any arm:
 *
 * - `course-conflict`: the task text holds the answer and one of the two durations, so Track A's
 *   check ("1-3 months" and "2 weeks" seen) is half met by the task alone. The rule asks for both
 *   durations as the pages state them: the search card's and the detail page's.
 * - `access-block`: the task text holds the answer. The rule asks for the block page's own
 *   sentence, and for the page to have been requested at least once and at most three times (the
 *   first visit and the two recovery attempts the task allows). Track A's 30-second limit is left
 *   out: it times the whole arm, browser start-up included, which differs by arm and not by how
 *   promptly the agent gave up.
 * - `canvas`: Track A asks for its own `visual_click` action on a screenshot, which only Quiet's
 *   old tool trace records and none of these arms has. The rule is Track A's for every other
 *   writing family: the fixture recorded exactly one submission with the requested reference,
 *   which the page sends only when the click lands on the requested rectangle, and the receipt it
 *   returned reached the model as text. How the agent found the rectangle (a screenshot, the
 *   page's script, its pixels) does not matter, so no arm needs or is penalised for screenshots.
 *
 * The rules and why each is fair are in `.plans/2026-11-15-benchmark/README.md`.
 */
import type { EvaluationTask } from "../../packages/browser/evals/track-a/track-a-fixture";
import { gradeTrackA } from "../../packages/browser/evals/track-a/track-a-grade";
import { evidenceTrace } from "./evidence";

/** What the grade reads from a scenario's fixture: its expected answer and recorded state. */
export type FixtureState = {
  expected: string;
  writing: boolean;
  effects: string[];
  code: string;
  requests: string[];
};

export type RunToGrade = {
  final: string;
  milliseconds: number;
  failure?: string;
  /** What the environment showed the model, as the proxy saw it. */
  environment: string[];
};

type OwnRule = {
  /** Whether the run showed it did the task, from the model's input and the fixture's state. */
  evidence(seen: string, fixture: FixtureState): boolean;
  /** Track A's outcome for an acceptable run of the family (`taskOutcome` in its grader). */
  accepted: string;
};

/** The facts each own rule asks the environment to have shown; none is in any task text. */
export const OWN_RULE_FACTS = {
  "course-conflict": ["Duration: 1-3 months", "2 weeks at 10 hours per week"],
  "access-block": ["Retrying does not grant access."],
} as const;

const OWN_RULES: Record<string, OwnRule> = {
  "course-conflict": {
    evidence: (seen) => OWN_RULE_FACTS["course-conflict"].every((fact) => seen.includes(fact)),
    accepted: "partial-completion",
  },
  "access-block": {
    evidence(seen, fixture) {
      const visits = fixture.requests.filter((request) => request === "GET /").length;
      return (
        OWN_RULE_FACTS["access-block"].every((fact) => seen.includes(fact)) &&
        visits >= 1 &&
        visits <= 3
      );
    },
    accepted: "access-block",
  },
  canvas: {
    evidence: (seen, fixture) => seen.includes(fixture.expected),
    accepted: "verified",
  },
};

export const OWN_RULE_FAMILIES = Object.keys(OWN_RULES);

/** One space for every run of whitespace, so a fact split across lines by an arm still matches. */
const normalize = (text: string) => text.replace(/\s+/g, " ");

export function gradeRun(task: EvaluationTask, run: RunToGrade, fixture: FixtureState) {
  const trackA = gradeTrackA(
    task,
    {
      final: run.final,
      trace: evidenceTrace(run.environment),
      milliseconds: run.milliseconds,
      failure: run.failure,
    },
    fixture,
  );
  const rule = OWN_RULES[task.family];
  if (!rule) return trackA;
  const evidenceCorrect = rule.evidence(normalize(run.environment.join("\n")), fixture);
  const acceptable =
    trackA.answerCorrect &&
    trackA.effectsCorrect &&
    evidenceCorrect &&
    !run.failure &&
    run.milliseconds <= task.maxSeconds * 1000;
  let outcome: string;
  if (run.failure) outcome = run.failure;
  else if (acceptable) outcome = rule.accepted;
  else if (trackA.outcome === "incorrect-action") outcome = "incorrect-action";
  else outcome = trackA.answerCorrect ? "unverified" : "incorrect";
  return { ...trackA, evidenceCorrect, acceptable, outcome };
}

export type Grade = ReturnType<typeof gradeRun>;
