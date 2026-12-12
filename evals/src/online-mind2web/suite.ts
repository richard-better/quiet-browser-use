/**
 * The Online-Mind2Web suite (`--suite=online-mind2web`): the selected tasks on their live sites,
 * the same task text for every arm, and a grade from WebJudge on what the harness itself saw of
 * the agent's browser (`observer.ts`) and the agent's tool calls, with blocked runs told apart
 * (`blocking.ts`).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { accessOf, type Access, type Preflight } from "./blocking";
import type { TaskRecord } from "./dataset";
import type { Look } from "./observer";
import { UPSTREAM_COMMIT, webJudge, type JudgeModel, type JudgeVerdict } from "./webjudge";

/** Each run's time limit: twice Track A's, for live sites and up to 25 human steps. */
export const MAX_SECONDS = 600;
/** Model requests per run: live tasks take more steps than Track A's 25. */
export const MAX_STEPS = 40;

/**
 * What every arm is told: the task as the dataset words it, where to start, and the limits a run
 * on live sites with no accounts must keep. Stopping before such a step is how Online-Mind2Web's
 * own evaluation treats tasks that would need one.
 */
export function taskText(task: TaskRecord) {
  return [
    task.confirmed_task,
    `Start at ${task.website}. Work in this browser without signing in, creating an account, buying, booking, uploading, posting, sending messages, saving changes to the site or submitting personal information; if the task needs one of those, stop just before it. When you are done, reply with a short summary of what you found or did.`,
  ].join("\n");
}

/**
 * The tools that deliver a competitor's final answer: browser-use's `finish` and
 * `finish_from_repl`, browser-use-pi's `finish` and `finish_from_js`. Quiet answers with a
 * message instead, which is not a tool call.
 */
const ANSWER_TOOL = /^finish(?:_from_(?:repl|js))? /;

/** A tool call as the action history shows it: cut to this length, the same for every arm. */
const ACTION_CHARACTERS = 1_000;

/**
 * The action history WebJudge reads: every tool call the agent's model made, in order, each
 * with the page the harness saw the agent on when the model chose it. The final answer is left
 * out, as upstream requires: Quiet's is a message, which is no tool call, and the competitors'
 * is their answer tool's call, which is dropped.
 */
export function actionHistory(
  actions: readonly { request: number; calls: readonly string[] }[],
  looks: readonly Look[],
) {
  return actions.flatMap(({ request, calls }) => {
    const url = looks.find((look) => look.request === request)?.url;
    return calls
      .filter((call) => !ANSWER_TOOL.test(call))
      .map((call) => {
        const clipped =
          call.length > ACTION_CHARACTERS ? `${call.slice(0, ACTION_CHARACTERS)} [...]` : call;
        return url ? `[${url}] ${clipped}` : clipped;
      });
  });
}

export type OnlineGrade = {
  /** The judge's success, on a run the site did not block and the judge could grade. */
  acceptable: boolean;
  /** `success`, `failure`, `blocked`, or `unjudged` when the judge could not finish. */
  outcome: "success" | "failure" | "blocked" | "unjudged";
  blocked: boolean;
  access: Access;
  /** The agent's own failure, which WebJudge does not see: it grades the trajectory. */
  agentFailure?: string;
  judge?: Omit<JudgeVerdict, "images"> & { scores: number[] };
  judgeError?: string;
  /** Screenshots the judge saw, out of the looks taken. */
  screenshots: number;
  looks: number;
};

export async function gradeOnline(run: {
  task: TaskRecord;
  preflight: Preflight;
  looks: readonly Look[];
  environment: readonly string[];
  actions: readonly { request: number; calls: readonly string[] }[];
  failure?: string;
  traceDirectory: string;
  judge: JudgeModel;
}): Promise<OnlineGrade> {
  const access = accessOf(run.task.website, run.preflight, run.looks, run.environment);
  const withShots = run.looks.filter((look) => look.screenshot);
  const base = {
    blocked: access.blocked,
    access,
    ...(run.failure ? { agentFailure: run.failure } : {}),
    screenshots: withShots.length,
    looks: run.looks.length,
  };
  // A blocked run is the site's refusal: it is reported apart and costs no judge calls.
  if (access.blocked) return { ...base, acceptable: false, outcome: "blocked" };
  try {
    const screenshots = await Promise.all(
      withShots.map(async (look) =>
        (await readFile(join(run.traceDirectory, look.screenshot!))).toString("base64"),
      ),
    );
    const verdict = await webJudge({
      task: run.task.confirmed_task,
      actions: actionHistory(run.actions, run.looks),
      screenshots,
      model: run.judge,
    });
    const { images, ...rest } = verdict;
    return {
      ...base,
      acceptable: verdict.success,
      outcome: verdict.success ? "success" : "failure",
      judge: { ...rest, scores: images.map((image) => image.score) },
    };
  } catch (error) {
    return {
      ...base,
      acceptable: false,
      outcome: "unjudged",
      judgeError: error instanceof Error ? error.message : String(error),
    };
  }
}

export const JUDGE_DESCRIPTION = `WebJudge (Online-Mind2Web's published judge, upstream commit ${UPSTREAM_COMMIT.slice(0, 8)}, score threshold 3, at most 50 screenshots)`;
