import patchrightPackage from "patchright/package.json" with { type: "json" };
import { readFile, mkdir, writeFile, appendFile, mkdtemp, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import { startTestBrowserService } from "../../src/testing/service";
import { runGeminiJourney, type JourneyTrace } from "../shared/gemini";
import {
  JEV_MODEL,
  jevEvaluator,
  gatewayTextWriter,
  languageModelTextWriter,
  LOOP_VOTING,
  runJevJourney,
} from "../browser-loop/index";
import { keyName, languageModel } from "@quietlabs/browser-actions/evals/models";
import { generatingEvaluator } from "../shared/generating-evaluator";
import { runToolJourney } from "../shared/tool-journey";
import { createGateway } from "@ai-sdk/gateway";
import { trackAFixture, taskSchema } from "./track-a-fixture";
import { gradeTrackA } from "./track-a-grade";
import { startPaidRun } from "@quietlabs/development-support/spend-guard";
import {
  GEMINI_JOURNEY_MODEL,
  GEMINI_JOURNEY_TURNS,
  jevCalls,
  journeyCalls,
} from "../shared/spend";
const selected = process.argv[2];
if (!selected)
  throw new Error("Usage: run-track-a.ts <task-id|development|held-out> [model] [repetitions]");
/**
 * `gemini` is the original journey, spoken to Google's API directly. `journey` is the same loop
 * for any gateway model. `jev` is the enumerated loop with Jev deciding, `enumerated` the same
 * loop with a generating model deciding, which is what separates the action space from the model.
 */
const backend = z
  .enum(["gemini", "journey", "jev", "enumerated"])
  .parse(process.env.QUIET_BROWSER_EVAL_BACKEND ?? "gemini");
const model = process.argv[3] ?? GEMINI_JOURNEY_MODEL;
/** Under `jev` and `enumerated`, the gateway model that writes field values and the answer. */
const textModel = process.env.QUIET_BROWSER_EVAL_TEXT_MODEL ?? `google/${GEMINI_JOURNEY_MODEL}`;
/**
 * Under `jev`: `gateway` reaches the text model through Vercel AI Gateway, `direct` through the
 * provider's own API with its own key (`google/<id>` takes `GEMINI_API_KEY`).
 */
const textRoute = z
  .enum(["gateway", "direct"])
  .parse(process.env.QUIET_BROWSER_EVAL_TEXT_ROUTE ?? "gateway");
/** Under `journey` and `enumerated`, the gateway model that drives the loop. */
const gatewayModel = process.env.QUIET_BROWSER_EVAL_MODEL ?? `google/${GEMINI_JOURNEY_MODEL}`;
/**
 * Under `jev` and `enumerated`: `narrow`, `margin` or both, comma-separated, switch on only the
 * loop's knockout narrowing and margin re-asks (`packages/browser/evals/browser-loop/voting.ts`), and `none`
 * neither; unset is the loop's own default, `LOOP_VOTING`.
 */
const votingSetting = process.env.QUIET_BROWSER_EVAL_VOTING;
const voting = z
  .array(z.enum(["narrow", "margin"]))
  .parse(votingSetting === "none" ? [] : (votingSetting ?? "").split(",").filter(Boolean));
const loopVoting =
  votingSetting === undefined
    ? LOOP_VOTING
    : { narrow: voting.includes("narrow"), margin: voting.includes("margin") };
const batching = z
  .enum(["guarded", "single"])
  .parse(process.env.QUIET_BROWSER_EVAL_BATCHING ?? "guarded");
const repetitions = z.coerce
  .number()
  .int()
  .min(1)
  .max(3)
  .parse(process.argv[4] ?? 1);
const datasetBytes = await readFile("packages/browser/evals/datasets/track-a.json");
const dataset = z.object({ tasks: z.array(taskSchema) }).parse(JSON.parse(datasetBytes.toString()));
const tasks = dataset.tasks.filter((task) => task.id === selected || task.split === selected);
if (!tasks.length) throw new Error("Unknown task selection");
const journeys = tasks.length * repetitions;
// The enumerated loop runs up to 30 steps; Jev's voting can ask up to three times a step, and
// the text model writes a few values and the answer.
function plannedCalls() {
  if (backend === "gemini") return [journeyCalls(model, journeys, GEMINI_JOURNEY_TURNS)];
  if (backend === "journey") return [journeyCalls(gatewayModel, journeys, GEMINI_JOURNEY_TURNS)];
  return [
    backend === "jev" ? jevCalls(journeys * 30 * 3) : journeyCalls(gatewayModel, journeys, 30),
    journeyCalls(textModel, journeys, 10),
  ];
}
startPaidRun({
  name: `Track A (${backend}, ${tasks.length} tasks x ${repetitions})`,
  plan: plannedCalls(),
});
const envFile = process.env.QUIET_BROWSER_EVAL_ENV ?? ".env.local";
let fileEnvironment: Record<string, string> | undefined;
/** Read lazily: a run whose keys are already exported must not need the file to exist. */
const configured = async (name: string) =>
  process.env[name] ?? (fileEnvironment ??= parse(await readFile(envFile)))[name];
const directText = backend === "jev" && textRoute === "direct";
// Only the Gemini journey and a direct text route reach a provider without the gateway.
let key: string | undefined;
if (backend === "gemini") key = await configured("GEMINI_API_KEY");
else if (directText) key = await configured(keyName(textModel));
if (backend === "gemini" && !key) throw new Error("GEMINI_API_KEY is required");
if (directText && !key) throw new Error(`${keyName(textModel)} is required for ${textModel}.`);
const gatewayKey =
  backend !== "gemini" && !directText
    ? ((await configured("AI_GATEWAY_API_KEY")) ?? (await configured("VERCEL_AI_GATEWAY")))
    : undefined;
/** Jev comes straight from TypeSafe, so only the arms that ask Jev need its key. */
const typesafeKey =
  backend === "jev"
    ? ((await configured("TYPESAFE_API_KEY")) ?? (await configured("TYPESAFE_AI_API_KEY")))
    : undefined;
if (backend === "jev" && !typesafeKey)
  throw new Error("The jev backend needs TYPESAFE_API_KEY for TypeSafe.");
if (backend !== "gemini" && !directText && !gatewayKey)
  throw new Error(`The ${backend} backend needs AI_GATEWAY_API_KEY for Vercel AI Gateway.`);
const secrets = [key, gatewayKey, typesafeKey].filter((secret): secret is string =>
  Boolean(secret),
);
const redact = (text: string) =>
  secrets.reduce((value, secret) => value.split(secret).join("[redacted]"), text);
const batch = join(
  ".quiet/evaluations/track-a",
  `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}`,
);
await mkdir(batch, { recursive: true, mode: 0o700 });
function egressDescription() {
  if (backend === "gemini") return "local fixture only; model via the Gemini provider";
  if (directText) return "local fixture only; Jev via TypeSafe, text model via its provider";
  return "local fixture only; models via Vercel AI Gateway";
}
const datasetSha256 = createHash("sha256").update(datasetBytes).digest("hex");
await writeFile(
  join(batch, "manifest.json"),
  JSON.stringify(
    {
      datasetSha256,

      backend,
      model: {
        gemini: model,
        journey: gatewayModel,
        jev: { loop: JEV_MODEL, text: textModel, textRoute },
        enumerated: { loop: gatewayModel, text: textModel },
      }[backend],
      batching,
      voting: loopVoting,
      repetitions,
      tasks: tasks.map((task) => task.id),
      headed: process.env.QUIET_TEST_HEADED !== "0",
      identity: "temporary",
      driver: `patchright ${patchrightPackage.version}`,
      egress: egressDescription(),
      cost: null,
    },
    null,
    2,
  ),
  { flag: "wx", mode: 0o600 },
);
let failed = 0;
for (let repetition = 1; repetition <= repetitions; repetition++)
  for (const task of tasks) {
    const started = Date.now();
    const directory = await mkdtemp(join(tmpdir(), "quiet-track-a-"));
    const fixture = await trackAFixture(task);
    let service: Awaited<ReturnType<typeof startTestBrowserService>> | undefined;
    const trace: JourneyTrace[] = [];
    const tracePath = join(batch, `${task.id}-${repetition}.jsonl`);
    await writeFile(tracePath, "", { flag: "wx", mode: 0o600 });
    try {
      service = await startTestBrowserService({
        stateDirectory: directory,
        identities: ["temporary"],
        headless: process.env.QUIET_TEST_HEADED === "0",
        executablePath: process.env.QUIET_TEST_CHROME,
      });
      const browser = service.capability("track-a");
      const startupMilliseconds = Date.now() - started;
      const signal = AbortSignal.timeout(
        Math.max(1, task.maxSeconds * 1000 - (Date.now() - started)),
      );
      const onStep = async (step: JourneyTrace) => {
        trace.push(step);
        await appendFile(tracePath, JSON.stringify(step) + "\n");
      };
      const jevGoal = `${task.prompt}\n${fixture.context}\nLocal fixture form submissions are authorized.`;
      const journeyPrompt = `${task.prompt}\n${fixture.context}\nStart at ${fixture.origin}. Use a temporary identity. Local fixture form submissions are authorized. Return only the requested JSON, with no Markdown.`;
      const runJourney = async () => {
        if (backend === "jev" || backend === "enumerated")
          return await runJevJourney({
            evaluator:
              backend === "jev"
                ? jevEvaluator(typesafeKey!)
                : generatingEvaluator({
                    model: createGateway({ apiKey: gatewayKey! })(gatewayModel),
                    modelId: gatewayModel,
                  }),
            writer: directText
              ? languageModelTextWriter({
                  model: languageModel(textModel, key!),
                  modelId: textModel,
                })
              : gatewayTextWriter({ apiKey: gatewayKey!, model: textModel }),
            browser,
            // The Jev loop is given the start URL rather than prose about it: it never composes
            // a URL, and the identity is the runner's choice, not the model's.
            startUrl: fixture.origin,
            goal: jevGoal,
            signal,
            onStep,
            redact,
            voting: loopVoting,
          });
        if (backend === "journey")
          return await runToolJourney({
            model: createGateway({ apiKey: gatewayKey! })(gatewayModel),
            modelId: gatewayModel,
            browser,
            prompt: journeyPrompt,
            signal,
            onStep,
            redact,
          });
        return await runGeminiJourney({
          // Checked above: the Gemini journey is the only backend needing Google's key.
          key: key!,
          model,
          batching,
          browser,
          prompt: journeyPrompt,
          signal,
          onStep,
        });
      };
      const run = await runJourney();
      const grade = gradeTrackA(task, { ...run, milliseconds: Date.now() - started }, fixture);
      const result = {
        task,

        backend,
        datasetSha256,
        repetition,
        startupMilliseconds,
        endToEndMilliseconds: Date.now() - started,
        ...run,
        // Recomputed from the trace for both backends, so model time and browser time are
        // separable in the same way on either side of the comparison.
        browserMilliseconds: trace.reduce(
          (total, step) => total + (step.result.timing?.durationMilliseconds ?? 0),
          0,
        ),
        grade,
        fixture: {
          expected: fixture.expected,
          effects: fixture.effects,
          requests: fixture.requests,
        },
      };
      await writeFile(
        join(batch, `${task.id}-${repetition}.json`),
        JSON.stringify(result, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      console.log(
        JSON.stringify({
          task: task.id,
          backend,
          repetition,
          ...grade,
          milliseconds: run.milliseconds,
          model: run.modelVersion,
          output: batch,
        }),
      );
      if (!grade.acceptable) failed++;
      await browser.finish();
    } catch (error) {
      failed++;
      const result = {
        task,

        datasetSha256,
        repetition,
        trace,
        failure: "setup-or-runner-failure",
        error: redact(String(error)),
        milliseconds: Date.now() - started,
        effects: fixture.effects,
      };
      await writeFile(
        join(batch, `${task.id}-${repetition}-failure.json`),
        JSON.stringify(result, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      console.log(JSON.stringify({ task: task.id, failure: result.failure, output: batch }));
    } finally {
      await service?.close();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
console.log(JSON.stringify({ batch, attempts: tasks.length * repetitions, failed }));
if (failed) process.exitCode = 1;
