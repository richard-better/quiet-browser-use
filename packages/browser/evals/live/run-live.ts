/**
 * Runs Online-Mind2Web tasks on live sites through one arm of Quiet's browser stack, with one
 * model, and keeps what an independent grader needs: the trace, the final answer, the last URL
 * and a screenshot of where the run ended. It never grades; grading is a separate step.
 *
 * These are research comparison arms. `journey` lets the model drive browser tools; `jev` uses
 * the enumerated-loop experimental control, where TypeSafe's Jev picks steps and a separate model
 * writes field values and the answer.
 */
import patchrightPackage from "patchright/package.json" with { type: "json" };
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import type { BrowserCapability, BrowserResult } from "@quietlabs/browser-contract";
import {
  JEV_MODEL,
  jevEvaluator,
  languageModelTextWriter,
  runJevJourney,
} from "../browser-loop/index";
import { startTestBrowserService } from "../../src/testing/service";
import type { JourneyTrace } from "../shared/gemini";
import { cost, keyName, languageModel, modelSpec } from "@quietlabs/browser-actions/evals/models";
import { runToolJourney } from "../shared/tool-journey";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";
import { jevCalls, journeyCalls } from "../shared/spend";

// The published Online-Mind2Web fields, plus the difficulty level the subset was drawn by.
const taskSchema = z.object({
  task_id: z.string().min(1),
  website: z.url(),
  task_description: z.string().min(1),
  reference_length: z.number().int().nonnegative(),
  level: z.enum(["easy", "medium", "hard"]).optional(),
});
type Task = z.infer<typeof taskSchema>;

const [datasetFile, armArgument, modelArgument, repetitionArgument] = process.argv.slice(2);
if (!datasetFile || !armArgument || !modelArgument)
  throw new Error("Usage: run-live.ts <dataset.json> <journey|jev> <provider/model> [repetitions]");
const arm = z.enum(["journey", "jev"]).parse(armArgument);
const model = modelSpec.parse(modelArgument);
const repetitions = z.coerce
  .number()
  .int()
  .min(1)
  .max(3)
  .parse(repetitionArgument ?? 1);
const concurrency = z.coerce
  .number()
  .int()
  .min(1)
  .max(4)
  .parse(process.env.QUIET_BROWSER_EVAL_CONCURRENCY ?? 2);
/** Stops starting new runs once this batch has spent this much, by the price table. */
const budget = z.coerce
  .number()
  .positive()
  .optional()
  .parse(process.env.QUIET_BROWSER_EVAL_BUDGET_USD);
const selected = process.env.QUIET_BROWSER_EVAL_TASKS?.split(",").filter(Boolean);
const taskSeconds = 300;

const datasetBytes = await readFile(datasetFile);
const tasks = z
  .array(taskSchema)
  .parse(JSON.parse(datasetBytes.toString()))
  .filter((task) => !selected || selected.includes(task.task_id));
if (!tasks.length) throw new Error("No tasks selected.");
const journeys = tasks.length * repetitions;
// A journey runs up to 40 turns; the Jev loop asks Jev up to three times a step for 30 steps,
// and the model writes values and the answer.
startPaidRun({
  name: `Live browser eval (${arm}, ${tasks.length} tasks x ${repetitions})`,
  plan:
    arm === "journey"
      ? [journeyCalls(model, journeys, 40)]
      : [jevCalls(journeys * 30 * 3), journeyCalls(model, journeys, 10)],
});

const envFile = process.env.QUIET_BROWSER_EVAL_ENV ?? ".env.local";
let fileEnvironment: Record<string, string> | undefined;
/** Read lazily: a run whose keys are already exported must not need the file to exist. */
const configured = async (name: string) =>
  process.env[name] ??
  (fileEnvironment ??= await readFile(envFile).then(
    (bytes) => parse(bytes),
    (): Record<string, string> => ({}),
  ))[name];
const modelKey = await configured(keyName(model));
if (!modelKey) throw new Error(`${keyName(model)} is required for ${model}.`);
const typesafeKey =
  arm === "jev"
    ? ((await configured("TYPESAFE_API_KEY")) ?? (await configured("TYPESAFE_AI_API_KEY")))
    : undefined;
if (arm === "jev" && !typesafeKey) throw new Error("The jev arm needs TYPESAFE_API_KEY.");
/** A credential stored as JSON (the Codex sign-in) is redacted field by field as well. */
const credentialFields = (value: string) => {
  try {
    const secret = z.string().min(16);
    return Object.values(z.record(z.string(), z.json()).parse(JSON.parse(value))).flatMap(
      (field) => {
        const parsed = secret.safeParse(field);
        return parsed.success ? [parsed.data] : [];
      },
    );
  } catch {
    return [];
  }
};
const secrets = [modelKey, ...credentialFields(modelKey), typesafeKey].filter(
  (secret): secret is string => Boolean(secret),
);
const redact = (text: string) =>
  secrets.reduce((value, secret) => value.split(secret).join("[redacted]"), text);

const batch = join(
  ".quiet/evaluations/live",
  `${new Date().toISOString().replaceAll(":", "-")}-${arm}-${model.replaceAll("/", "_")}`,
);
await mkdir(batch, { recursive: true, mode: 0o700 });
const datasetSha256 = createHash("sha256").update(datasetBytes).digest("hex");
await writeFile(
  join(batch, "manifest.json"),
  JSON.stringify(
    {
      dataset: datasetFile,
      datasetSha256,
      arm,
      model: arm === "jev" ? { loop: JEV_MODEL, text: model } : model,
      repetitions,
      concurrency,
      budget: budget ?? null,
      tasks: tasks.map((task) => task.task_id),
      headed: process.env.QUIET_TEST_HEADED !== "0",
      identity: "temporary",
      driver: `patchright ${patchrightPackage.version}`,
      taskSeconds,
      started: new Date().toISOString(),
    },
    null,
    2,
  ),
  { flag: "wx", mode: 0o600 },
);

const prompt = (task: Task) =>
  `${task.task_description}\n\nThis is a live-site evaluation. Nothing is authorized that ` +
  "would buy something, send a message, create an account or submit anything consequential: " +
  "stop before such a step and say what it would be. When you are done, answer with what you " +
  "found or where you got to.";

/** The last tab the run touched, so the evidence shows where it actually ended. */
function lastTab(trace: JourneyTrace[]) {
  for (const step of trace.toReversed()) if (step.result.tab) return step.result.tab;
  return undefined;
}

async function evidence(browser: BrowserCapability, tab: string | undefined, name: string) {
  if (!tab) return { screenshot: null, url: null, title: null };
  let result: BrowserResult;
  try {
    result = await browser.execute("browser_observe", { tab, screenshot: true });
  } catch (error) {
    return { screenshot: null, url: null, title: null, error: redact(String(error)) };
  }
  const screenshot = result.observation?.screenshot;
  let file: string | null = null;
  if (screenshot?.data) {
    file = `${name}.jpg`;
    await writeFile(join(batch, file), Buffer.from(screenshot.data, "base64"), { mode: 0o600 });
  }
  return {
    screenshot: file,
    url: result.observation?.url ?? null,
    title: result.observation?.title ?? null,
  };
}

let spent = 0;
let failed = 0;
let skipped = 0;

async function attempt(task: Task, repetition: number) {
  const name = `${task.task_id}-${repetition}`;
  if (budget !== undefined && spent >= budget) {
    skipped++;
    console.log(JSON.stringify({ task: task.task_id, repetition, skipped: "budget" }));
    return;
  }
  const started = Date.now();
  const directory = await mkdtemp(join(tmpdir(), "quiet-live-"));
  const tracePath = join(batch, `${name}.jsonl`);
  await writeFile(tracePath, "", { flag: "wx", mode: 0o600 });
  let service: Awaited<ReturnType<typeof startTestBrowserService>> | undefined;
  const trace: JourneyTrace[] = [];
  try {
    service = await startTestBrowserService({
      stateDirectory: directory,
      identities: ["temporary"],
      headless: process.env.QUIET_TEST_HEADED === "0",
      executablePath: process.env.QUIET_TEST_CHROME,
    });
    const browser = service.capability("live");
    const signal = AbortSignal.timeout(taskSeconds * 1000);
    const onStep = async (step: JourneyTrace) => {
      trace.push(step);
      await appendFile(tracePath, JSON.stringify(step) + "\n");
    };
    const provider = languageModel(model, modelKey!);
    let run;
    let tab: string | undefined;
    if (arm === "jev") {
      const writer = languageModelTextWriter({ model: provider, modelId: model });
      const gated: string[] = [];
      const jev = await runJevJourney({
        evaluator: jevEvaluator(typesafeKey!),
        writer,
        browser,
        goal: prompt(task),
        startUrl: task.website,
        signal,
        onStep,
        redact,
        // Nothing here can pay or sign in, so gated steps go ahead; the report counts them.
        async gate(step) {
          gated.push(step.action);
          return "allow";
        },
      });
      tab = jev.tab;
      run = { ...jev, gatedActions: gated, usage: writer.usage };
    } else {
      const initial = await browser.execute("browser_open", {
        identity: "temporary",
        url: task.website,
      });
      await onStep({
        tool: "browser_open",
        input: { identity: "temporary", url: task.website },
        result: initial,
      });
      // A start page that will not load is usually a bot wall: an outcome to grade, not a crash.
      run =
        initial.status === "succeeded"
          ? await runToolJourney({
              model: provider,
              modelId: model,
              browser,
              prompt: `${prompt(task)}\n\nStart from the already-opened task tab ${initial.tab} at ${task.website}.`,
              maxTurns: 40,
              // Per-minute token quotas answer 429 under two parallel runs; wait them out.
              maxRetries: 6,
              signal,
              onStep,
              redact,
            })
          : {
              configuredModel: model,
              modelVersion: model,
              usage: { input: 0, cached: 0, output: 0, total: 0 },
              trace,
              final: "",
              failure: "start-page-unavailable",
              error: redact(initial.message ?? initial.status),
              milliseconds: Date.now() - started,
              steps: 1,
            };
      tab = lastTab(trace) ?? initial.tab;
    }
    const final = await evidence(browser, tab, name);
    const dollars = cost(model, run.usage);
    spent += dollars ?? 0;
    const result = {
      task,
      arm,
      model,
      datasetSha256,
      repetition,
      endToEndMilliseconds: Date.now() - started,
      browserMilliseconds: trace.reduce(
        (total, step) => total + (step.result.timing?.durationMilliseconds ?? 0),
        0,
      ),
      costUsd: dollars,
      ...run,
      trace: undefined,
      evidence: final,
    };
    await writeFile(join(batch, `${name}.json`), JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        task: task.task_id,
        repetition,
        failure: "failure" in run ? run.failure : undefined,
        steps: run.steps,
        seconds: Math.round((Date.now() - started) / 1000),
        costUsd: dollars,
      }),
    );
    await browser.finish();
  } catch (error) {
    failed++;
    await writeFile(
      join(batch, `${name}-failure.json`),
      JSON.stringify(
        {
          task,
          arm,
          model,
          repetition,
          failure: "setup-or-runner-failure",
          error: redact(String(error)),
          milliseconds: Date.now() - started,
        },
        null,
        2,
      ) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    console.log(JSON.stringify({ task: task.task_id, repetition, failure: "setup-or-runner" }));
  } finally {
    await service?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// Repetitions run in rounds, so an interrupted batch still covers every task once.
const queue = Array.from({ length: repetitions }, (_, index) =>
  tasks.map((task) => [task, index + 1] as const),
).flat();
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await attempt(...next);
  }),
);
console.log(
  JSON.stringify({ batch, attempts: tasks.length * repetitions, failed, skipped, spent }),
);
if (failed) process.exitCode = 1;
