/**
 * `mise run bench -- [--suite=track-a|online-mind2web|causes] --scenarios=... --arms=... --reps=N [--max-spend-usd=X]`
 *
 * Without a cap it prints the planned runs and their estimated cost and exits. With one it runs
 * them, interleaved, every arm's model traffic through the metering proxy, and writes the batch
 * (traces, ledger, results, report) under `.quiet/evaluations/benchmark/<timestamp>/`.
 * The agents' model is GLM-5.3-Flash on OpenCode Go by default, over Chat Completions; an OpenAI
 * model runs on the Codex backend, as WebJudge does. `--upstream=fake` serves both from the
 * scripted fake backend instead: no credential, no paid call, the same proxy, cap and grading.
 *
 * `--suite=track-a` (the default) runs Track A's synthetic families. `--suite=online-mind2web`
 * runs the selected Online-Mind2Web tasks on their live sites (`online-mind2web/`): the harness
 * looks at each arm's browser at every model request, WebJudge grades the trajectory through the
 * same proxy and cap, and runs a site blocked are reported apart. `--suite=causes` runs the
 * local failure-cause fixtures (`causes/`), each graded from what its site recorded.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "patchright";
import { z } from "zod";
import {
  meteredModel,
  SERVICE_TIERS,
  SpendMeter,
  spendCapOption,
  startPaidRun,
} from "./spend-guard";
import { openLive, LIVE_MODEL } from "./gemini-live";
import { ARMS, DEFAULT_ARMS, type Arm, type ArmName, type ArmResult } from "./arms/arm";
import { stopLeftovers } from "./arms/child";
import { writeChromiumWrapper } from "./chromium";
import { parseCodexOAuth, readOwnerCodexOAuth } from "./owner-codex";
import { browserUseArm, browserUsePiArm, browserUseUltrafastArm } from "./arms/competitors";
import { browseArm } from "./arms/browse";
import { quietArm } from "./arms/quiet";
import { baseAgentArm, commitOf } from "./arms/base";
import { quietAgentArm, agentArm } from "./arms/quiet-agent";
import { connectRealtime } from "./codex/realtime-socket";
import { CODEX_BASE_URL, type CodexCredential } from "./codex/protocol";
import { CHAT_EFFORTS, dialectOf, OPENCODE_GO_BASE_URL, RESPONSES_EFFORTS } from "./chat/protocol";
import { readOpenCodeKey } from "./opencode-key";
import { scriptedBrowserAgent } from "./fake-codex/policy";
import { startFakeCodex } from "./fake-codex/server";
import { loadBaseline, taskSourceOf, type Measurement } from "./batches";
import { checkoutGrading } from "./grading";
import { parsePart, schedule, spendPlan, type PlannedRun } from "./plan";
import { limiter, runPool, waitForLoad } from "./pool";
import { controls, failedAndPassed, parseTasksFrom } from "./tasks";
import { startProxy } from "./proxy/proxy";
import type { RunRecord } from "./record";
import { batchReport } from "./report";
import { CAUSE_NAMES, causeNamed, startCause } from "./causes";
import { datasetBytes, DEFAULT_SCENARIOS, SCENARIOS, startScenario, taskFor } from "./scenarios";
import type { Preflight } from "./online-mind2web/blocking";
import {
  DEFAULT_DATASET_PATH,
  assertLiveTasks,
  defaultTaskIds,
  readSelection,
  SELECTION_PATH,
  selectedTasks,
  type TaskRecord,
} from "./online-mind2web/dataset";
import { BrowserObserver, type Look } from "./online-mind2web/observer";
import { preflight } from "./online-mind2web/preflight";
import {
  gradeOnline,
  JUDGE_DESCRIPTION,
  MAX_SECONDS as ONLINE_MAX_SECONDS,
  MAX_STEPS as ONLINE_MAX_STEPS,
  taskText as onlineTaskText,
} from "./online-mind2web/suite";
import { proxiedJudgeModel, UPSTREAM_COMMIT } from "./online-mind2web/webjudge";

const ROOT = new URL("../../", import.meta.url).pathname;
const list = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .transform((text) =>
      text
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1))
    .transform((items) => [...new Set(items)]);
/** The agents' model unless `--model` names another. */
const DEFAULT_MODEL = "glm-5.3-flash";
/** A model's effort unless `--effort` names another: GLM has no `medium`. */
const defaultEffort = (model: string) => (dialectOf(model) === "chat" ? "high" : "medium");
/** The arms a Chat Completions model can run: the competitors speak only Responses so far. */
const CHAT_ARMS: readonly ArmName[] = ["quiet-agent", "quiet"];
/** The arms a Chat Completions model can run: the default ones and the base of a comparison. */
const CHAT_CAPABLE: readonly ArmName[] = [
  ...CHAT_ARMS,
  "quiet-agent-json",
  "quiet-agent-js",
  "quiet-agent-workflow",
  "quiet-agent-adaptive",
  "quiet-agent-lean",
  "quiet-agent-path",
  "quiet-agent-forms",
  "quiet-agent-recovery",
  "quiet-agent-base",
  "browse-execute",
  "browse-plain",
];
const effortsOf = (model: string) =>
  z.enum(dialectOf(model) === "chat" ? CHAT_EFFORTS : RESPONSES_EFFORTS);

const { values } = parseArgs({
  options: {
    suite: { type: "string", default: "track-a" },
    scenarios: { type: "string" },
    tasks: { type: "string" },
    "tasks-from": { type: "string", multiple: true },
    controls: { type: "string" },
    baseline: { type: "string", multiple: true },
    arms: { type: "string" },
    reps: { type: "string", default: "10" },
    split: { type: "string", default: "development" },
    model: { type: "string", default: DEFAULT_MODEL },
    effort: { type: "string" },
    "service-tier": { type: "string", default: "default" },
    "max-steps": { type: "string" },
    "agent-continuation": { type: "boolean", default: false },
    "agent-gemini-live": { type: "boolean", default: false },
    "agent-socket": { type: "boolean", default: false },
    headed: { type: "boolean", default: false },
    upstream: { type: "string", default: "live" },
    dataset: { type: "string", default: DEFAULT_DATASET_PATH },
    selection: { type: "string", default: SELECTION_PATH },
    "judge-model": { type: "string", default: "gpt-6-luna" },
    "judge-effort": { type: "string", default: "medium" },
    part: { type: "string" },
    concurrency: { type: "string", default: "2" },
    "judge-concurrency": { type: "string", default: "8" },
    "max-load": { type: "string", default: "30" },
    base: { type: "string", default: "HEAD" },
    ...spendCapOption,
  },
  strict: true,
});
const suite = z.enum(["track-a", "online-mind2web", "causes"]).parse(values.suite);
const selection = suite === "online-mind2web" ? await readSelection(values.selection) : undefined;
/** The Online-Mind2Web tasks, from the committed selection and a verified copy of the dataset. */
const onlineTasks = selection ? await selectedTasks(selection, values.dataset) : [];
const onlineById = new Map(onlineTasks.map((task) => [task.task_id, task]));
const scenarioNames: readonly string[] =
  suite === "track-a"
    ? SCENARIOS
    : suite === "causes"
      ? CAUSE_NAMES
      : onlineTasks.map((task) => task.task_id);

/**
 * The tasks to run: `--tasks` (or its older name `--scenarios`) names them; `--tasks-from` adds
 * the tasks an arm failed in earlier batches, and `--controls` of those it passed there.
 */
if (values.tasks !== undefined && values.scenarios !== undefined)
  throw new Error("--tasks and --scenarios name the same thing: give one.");
const namedTasks = values.tasks ?? values.scenarios;
const tasksFrom = (values["tasks-from"] ?? []).map(parseTasksFrom);
if (values.controls !== undefined && !tasksFrom.length)
  throw new Error("--controls picks among the tasks --tasks-from passed: give --tasks-from too.");
const fromBatches = tasksFrom.length ? await failedAndPassed(tasksFrom, suite) : undefined;
const controlTasks = fromBatches
  ? controls(
      fromBatches.passed,
      z.coerce
        .number()
        .int()
        .min(0)
        .parse(values.controls ?? "3"),
    )
  : [];
if (fromBatches && !fromBatches.failed.size && namedTasks === undefined)
  throw new Error(
    `${tasksFrom.map((source) => source.arm).join(", ")} failed no task in ${fromBatches.batches.join(", ")}: nothing to rerun.`,
  );
const requestedTasks = fromBatches
  ? [...(namedTasks?.split(",") ?? []), ...fromBatches.failed, ...controlTasks]
      .map((task) => task.trim())
      .filter(Boolean)
      .toSorted((a, b) => scenarioNames.indexOf(a) - scenarioNames.indexOf(b))
      .join(",")
  : namedTasks;

const options = z
  .object({
    scenarios: z
      .string()
      // The live suite leaves out the tasks set aside (`defaultTaskIds`) unless they are named.
      .default(
        (selection
          ? defaultTaskIds(selection)
          : suite === "causes"
            ? CAUSE_NAMES
            : DEFAULT_SCENARIOS
        ).join(","),
      )
      .pipe(list(scenarioNames as [string, ...string[]])),
    arms: list(ARMS),
    reps: z.coerce.number().int().min(1).max(100),
    split: z.enum(["development", "held-out"]),
    model: z.string().min(1),
    effort: effortsOf(values.model!),
    "service-tier": z.enum(["default", "priority", "ultrafast"]),
    "max-steps": z.coerce
      .number()
      .int()
      .min(2)
      .max(100)
      .default(suite === "online-mind2web" ? ONLINE_MAX_STEPS : 25),
    "agent-continuation": z.boolean(),
    "agent-gemini-live": z.boolean(),
    "agent-socket": z.boolean(),
    headed: z.boolean(),
    upstream: z.enum(["live", "fake"]),
    "judge-model": z.string().min(1),
    "judge-effort": effortsOf(values["judge-model"]!),
    concurrency: z.coerce.number().int().min(1).max(16),
    "judge-concurrency": z.coerce.number().int().min(1).max(16),
    "max-load": z.coerce.number().positive(),
    base: z.string().min(1),
  })
  .parse({
    ...values,
    scenarios: requestedTasks,
    arms: values.arms ?? (dialectOf(values.model!) === "chat" ? CHAT_ARMS : DEFAULT_ARMS).join(","),
    effort: values.effort ?? defaultEffort(values.model!),
  });
// Both explicit task IDs and tasks imported from previous batches must pass this gate.
if (selection)
  assertLiveTasks(
    selection.source.gitBlob,
    options.scenarios.map((id) => onlineById.get(id)!),
    options.upstream === "fake",
  );

/** How the agents' model is reached: Chat Completions on OpenCode Go, or Responses on Codex. */
const dialect = dialectOf(options.model);
if (
  options["agent-gemini-live"] &&
  (!options["agent-socket"] || options["agent-continuation"] || options.arms.length !== 1)
)
  throw Error(
    "--agent-gemini-live requires --agent-socket with quiet-agent alone, without continuation",
  );
if (options["agent-continuation"] && !options["agent-socket"])
  throw Error("--agent-continuation requires --agent-socket");
if (
  options["agent-socket"] &&
  (dialect !== "responses" || options.upstream !== "live" || !options.arms.includes("quiet-agent"))
)
  throw Error("--agent-socket requires quiet-agent on the live Responses backend");
if (dialect === "chat") {
  const unsupported = options.arms.filter((arm) => !CHAT_CAPABLE.includes(arm));
  if (unsupported.length)
    throw new Error(
      `${unsupported.join(", ")} speak only the Responses API so far; ${options.model} is served over Chat Completions. Run --arms=${CHAT_ARMS.join(",")}.`,
    );
}
/** The live backend the agents' model is on, as the manifest and a baseline name it. */
const agentUpstream = dialect === "chat" ? OPENCODE_GO_BASE_URL : CODEX_BASE_URL;
const concurrency = options.concurrency;
/**
 * Gradings going on at once. A run's grading starts once its arm is done and holds no run slot,
 * so the next run starts while WebJudge reads the last one's screenshots.
 */
const judging = limiter(options["judge-concurrency"]);
/** The gradings started, awaited before the report. */
const gradings: Promise<void>[] = [];
/** How long each run waited to start for the load average, by run. */
const loadWaits = new Map<string, number>();
const maxLoad = options["max-load"];
const judgeModel = options["judge-model"];
/** A run's time limit: Track A's task's own, a fixture's own, or the live suite's. */
const maxSecondsOf = (scenario: string, repetition: number) =>
  suite === "track-a"
    ? taskFor(scenario as (typeof SCENARIOS)[number], options.split, repetition).maxSeconds
    : suite === "causes"
      ? causeNamed(scenario).maxSeconds
      : ONLINE_MAX_SECONDS;
const maxSteps = options["max-steps"];
const arms: Record<ArmName, Arm> = {
  quiet: quietArm,
  "browse-execute": browseArm("execute"),
  "browse-plain": browseArm("plain"),
  "browser-use": browserUseArm,
  "browser-use-ultrafast": browserUseUltrafastArm,
  "browser-use-pi": browserUsePiArm,
  "quiet-agent": quietAgentArm,
  "quiet-agent-json": agentArm("json"),
  "quiet-agent-js": agentArm("javascript"),
  "quiet-agent-workflow": agentArm("workflow"),
  "quiet-agent-adaptive": agentArm("adaptive"),
  "quiet-agent-lean": agentArm("lean"),
  "quiet-agent-path": agentArm("path"),
  "quiet-agent-forms": agentArm("forms"),
  "quiet-agent-recovery": agentArm("recovery"),
  "quiet-agent-base": baseAgentArm(ROOT, options.base),
};

/** `--part=k/n`: this sitting runs the k-th of n parts of the schedule (`plan.ts`). */
const part = values.part === undefined ? undefined : parsePart(values.part);
const runs = schedule({
  arms: options.arms,
  scenarios: options.scenarios,
  repetitions: options.reps,
  ...(part ? { part } : {}),
});
if (!runs.length)
  throw new Error(`Part ${values.part} has no runs: it has more parts than blocks.`);
/** A run's time limit as the plan and the report print it: the first scenario's. */
const maxSeconds = maxSecondsOf(options.scenarios[0]!, 1);

const trackADatasetSha256 =
  suite === "track-a"
    ? new Bun.CryptoHasher("sha256").update(datasetBytes).digest("hex")
    : undefined;
const judge =
  suite === "online-mind2web"
    ? {
        method: JUDGE_DESCRIPTION,
        upstreamCommit: UPSTREAM_COMMIT,
        model: judgeModel,
        effort: options["judge-effort"],
      }
    : undefined;
/** Priority processing, Codex's fast mode, when asked for: it costs twice the list price. */
const serviceTier =
  options["service-tier"] === "default" ? {} : { serviceTier: options["service-tier"] };
/** What this batch measures: a baseline must have measured the same (`batches.ts`). */
const measurement: Measurement = {
  suite,
  upstream: options.upstream === "fake" ? "fake" : agentUpstream,
  model: options.model,
  reasoningEffort: options.effort,
  ...serviceTier,
  maxSteps,
  maxSeconds,
  split: options.split,
  ...(judge ? { judge } : {}),
  taskSource: taskSourceOf({
    suite,
    ...(selection ? { onlineMind2Web: selection.source } : {}),
    ...(trackADatasetSha256 ? { trackADatasetSha256 } : {}),
  }),
  grading: checkoutGrading(suite),
};
const baselineNames = (values.baseline ?? [])
  .flatMap((value) => value.split(","))
  .map((name) => name.trim())
  .filter(Boolean);
// Checked before anything is spent, and before the plan-only exit, so a mismatch costs nothing.
const baseline = baselineNames.length
  ? await loadBaseline(baselineNames, {
      measurement,
      arms: options.arms,
      scenarios: options.scenarios,
    })
  : undefined;
console.error(
  [
    suite === "track-a"
      ? `Planned: ${runs.length} runs (${options.scenarios.join(", ")} x ${options.arms.join(", ")} x ${options.reps} repetitions, ${options.split} variants${part ? `; part ${part.index} of ${part.count}` : ""}), interleaved:`
      : suite === "causes"
        ? `Planned: ${runs.length} runs (failure-cause fixtures ${options.scenarios.join(", ")} x ${options.arms.join(", ")} x ${options.reps} repetitions${part ? `; part ${part.index} of ${part.count}` : ""}), interleaved:`
        : `Planned: ${runs.length} runs (${options.scenarios.length} Online-Mind2Web tasks x ${options.arms.join(", ")} x ${options.reps} repetitions${part ? `; part ${part.index} of ${part.count}` : ""}), interleaved:`,
    ...runs.map(
      (run) =>
        `  ${String(run.index).padStart(3)}. repetition ${run.repetition}: ${run.scenario} / ${run.arm}`,
    ),
    `${concurrency === 1 ? "One run at a time" : `Up to ${concurrency} runs at a time, started in this order`}; each waits to start while the 1-minute load average is above ${maxLoad}.`,
    ...(fromBatches
      ? [
          `Tasks: ${fromBatches.failed.size} that ${[...new Set(tasksFrom.map((source) => source.arm))].join(", ")} failed in ${fromBatches.batches.join(", ")}, and ${controlTasks.length} ${controlTasks.length === 1 ? "control" : "controls"} it passed there${controlTasks.length ? ` (${controlTasks.join(", ")})` : ""}.`,
        ]
      : []),
    ...(baseline
      ? [
          `Compared against a baseline of ${baseline.arms.map((arm) => `${arm.arm} (${arm.runs} runs from ${arm.batches.length} ${arm.batches.length === 1 ? "batch" : "batches"})`).join(" and ")} on these tasks.`,
        ]
      : []),
    `Each run: ${options.model} at ${options.effort} effort${options["service-tier"] === "default" ? "" : ` at the ${options["service-tier"]} service tier (${SERVICE_TIERS[options["service-tier"]]}x the list price)`}, at most ${maxSteps} model requests and ${maxSeconds} s; model via ${options.upstream === "fake" ? "the fake backend (no paid calls)" : dialect === "chat" ? "OpenCode Go" : "the Codex backend"}.`,
    ...(suite === "online-mind2web"
      ? [
          `Each run is graded by ${JUDGE_DESCRIPTION} on ${judgeModel} at ${options["judge-effort"]} effort, through the same proxy and cap; its calls are counted apart from the arms'.`,
        ]
      : []),
  ].join("\n"),
);
const plan = spendPlan(
  runs,
  meteredModel(options.model, options["service-tier"]),
  maxSteps,
  suite === "online-mind2web" ? { inputTokens: 40_000, judgeModel } : {},
);
if (suite === "online-mind2web")
  console.error(
    `Estimate: agents ${plan[0]!.calls} calls at ${plan[0]!.inputTokens} input and ${plan[0]!.outputTokens} output tokens; judge ${plan
      .slice(1)
      .map((entry) => `${entry.calls} calls at ${entry.inputTokens}/${entry.outputTokens}`)
      .join(", ")} (input/output tokens).`,
  );
let spendSummary = () => "No model calls were made.";
const paidRun = startPaidRun({
  name: `Browser benchmark (${runs.length} runs${options.upstream === "fake" ? ", fake backend" : ""})`,
  plan: options["agent-gemini-live"]
    ? [
        ...plan,
        {
          model: LIVE_MODEL,
          calls: runs.length * maxSteps,
          inputTokens: plan[0]!.inputTokens,
          outputTokens: 1024,
        },
      ]
    : plan,
  // The proxy meters every arm's calls, including those of processes this one starts.
  managed: {
    install: () => () => {},
    summary: () => spendSummary(),
  },
});
const meter = new SpendMeter(paidRun.cap);
spendSummary = () => meter.summary();

for (const name of options.arms) await arms[name].check();
const chromiumPath = chromium.executablePath();
if (!existsSync(chromiumPath))
  throw new Error(
    `No Chromium at ${chromiumPath}. Run \`mise exec -- bunx patchright install chromium\`.`,
  );

/**
 * The owner's sign-in, read only after the guard: `CODEX_OAUTH` when set, otherwise the owner's
 * Quiet installation through a reader in a Quiet checkout (`owner-codex.ts`). Only the access
 * token and the account id are kept; the refresh token is never touched.
 */
async function ownerCredential(): Promise<CodexCredential> {
  const credential = parseCodexOAuth(process.env.CODEX_OAUTH || (await readOwnerCodexOAuth()));
  if (credential.expires !== undefined && credential.expires < Date.now() + 15 * 60_000)
    throw new Error(
      `The Codex access token expires at ${new Date(credential.expires).toISOString()}, too soon for a run. Sign in again where it came from; this harness never refreshes it.`,
    );
  return credential;
}

if (options["agent-gemini-live"] && process.stdin.isTTY)
  throw Error("Pipe the Gemini API key on stdin from a secret manager.");
const liveKey = options["agent-gemini-live"] ? readFileSync(0, "utf8").trim() : undefined;
if (options["agent-gemini-live"] && !liveKey) throw Error("Supply a Gemini API key on stdin");
const fakeCredential = { access: randomBytes(24).toString("base64url"), accountId: "fake-account" };
const fake =
  options.upstream === "fake"
    ? await startFakeCodex({ credential: fakeCredential, policy: scriptedBrowserAgent })
    : undefined;
/** The Codex sign-in, needed only when an agent or the judge runs on an OpenAI model. */
const needsCodex =
  dialect === "responses" || (judge !== undefined && dialectOf(judgeModel) === "responses");
const credential = fake ? fakeCredential : needsCodex ? await ownerCredential() : undefined;
/** The OpenCode Go key, needed only when an agent or the judge runs on an OpenCode model. */
const needsOpenCode =
  dialect === "chat" || (judge !== undefined && dialectOf(judgeModel) === "chat");
const chatUpstream = fake
  ? { upstream: fake.chatUrl, key: fakeCredential.access }
  : needsOpenCode
    ? { upstream: OPENCODE_GO_BASE_URL, key: await readOpenCodeKey(join(ROOT, ".env")) }
    : undefined;

const batch = join(
  ROOT,
  ".quiet/evaluations/benchmark",
  `${new Date().toISOString().replaceAll(":", "-")}${fake ? "-fake" : ""}`,
);
await mkdir(join(batch, "runs"), { recursive: true, mode: 0o700 });
console.error(`Writing the batch to ${batch.slice(ROOT.length)}.`);
/**
 * SIGTERM or SIGINT stops the batch the way a harness error does: every run in progress is
 * stopped at once and left out, no run starts after it, and the report is written for the runs
 * done so far. A second signal exits without it.
 */
const stopping = new AbortController();
let stopSignal: NodeJS.Signals | undefined;
for (const name of ["SIGTERM", "SIGINT"] as const)
  process.on(name, () => {
    if (stopSignal) process.exit(128 + os.constants.signals[name]);
    stopSignal = name;
    console.error(`${name}: stopping; the report keeps the runs done so far.`);
    stopping.abort(new Error(`Stopped by ${name}.`));
  });

const proxy = await startProxy({
  upstream: fake?.url ?? CODEX_BASE_URL,
  ...(credential ? { credential } : {}),
  ...(chatUpstream ? { chat: chatUpstream } : {}),
  model: options.model,
  meter,
  ledgerPath: join(batch, "ledger.jsonl"),
  onCapReached: (error) =>
    console.error(`${error.message} The proxy refused the call; no further runs start.`),
});

const git = (...args: string[]) => {
  try {
    return execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};
const chromiumVersion = execFileSync(chromiumPath, ["--use-mock-keychain", "--version"], {
  encoding: "utf8",
}).trim();
const startedAt = new Date().toISOString();
await writeFile(
  join(batch, "manifest.json"),
  JSON.stringify(
    {
      startedAt,
      revision: git("rev-parse", "HEAD"),
      ...(liveKey ? { actingModel: LIVE_MODEL, fallbackModel: options.model } : {}),
      ...(options["agent-socket"] ? { agentSocket: "quiet-agent" } : {}),
      ...(options["agent-continuation"]
        ? { agentContinuation: true, baseSocket: options.arms.includes("quiet-agent-base") }
        : {}),
      dirty: Boolean(git("status", "--porcelain", "--", ".")),
      suite,
      upstream: fake ? "fake" : agentUpstream,
      model: options.model,
      reasoningEffort: options.effort,
      ...serviceTier,
      maxSteps,
      maxSeconds,
      split: options.split,
      repetitions: options.reps,
      ...(part ? { part } : {}),
      scenarios: options.scenarios,
      arms: Object.fromEntries(
        await Promise.all(options.arms.map(async (name) => [name, await arms[name].version()])),
      ),
      chromium: {
        path: chromiumPath,
        version: chromiumVersion,
        launchedThrough:
          "a wrapper in each run's own directory that adds --use-mock-keychain (chromium.ts)",
        headless: !options.headed,
      },
      ...(options.arms.includes("quiet-agent-base")
        ? { base: { ref: options.base, commit: commitOf(ROOT, options.base) } }
        : {}),
      concurrency,
      maxLoad,
      capUsd: paidRun.cap,
      ...(trackADatasetSha256 ? { trackADatasetSha256 } : {}),
      ...(selection ? { onlineMind2Web: selection.source } : {}),
      ...(judge ? { judge } : {}),
      gradingSources: measurement.grading,
      ...(fromBatches
        ? {
            taskSelection: {
              from: tasksFrom,
              failed: [...fromBatches.failed],
              controls: controlTasks,
              ...(namedTasks === undefined ? {} : { named: namedTasks }),
            },
          }
        : {}),
      ...(baseline
        ? {
            baseline: [
              ...new Set(baseline.arms.flatMap((arm) => arm.batches.map((batch) => batch.name))),
            ],
          }
        : {}),
      runs,
    },
    null,
    2,
  ) + "\n",
  { mode: 0o600 },
);
/**
 * A comparison against `--base` keeps the candidate's exact code: this checkout's uncommitted
 * changes as a patch on its revision, so the batch can be rerun and its flips read against it.
 */
if (options.arms.includes("quiet-agent-base")) {
  const patch = git("diff", "HEAD", "--", ".");
  await writeFile(join(batch, "candidate.patch"), patch ? patch + "\n" : "", { mode: 0o600 });
}

/**
 * Each Online-Mind2Web task's start page, loaded once per repetition before its first arm: the
 * arms of a task that start together share the one load.
 */
const preflights = new Map<string, Promise<Preflight>>();

const records: RunRecord[] = [];
let stoppedBecause: string | undefined;
/** Keeps the first reason the batch stopped; runs in progress finish, and none starts after it. */
const stop = (reason: string) => {
  stoppedBecause ??= reason;
};
const stopReason = () =>
  stopSignal ??
  (proxy.capReached
    ? "the spend cap"
    : proxy.upstreamAuthFailed
      ? "the Codex backend refusing the access token"
      : proxy.quotaSpent
        ? `the model provider's usage limit (${proxy.quotaSpent})`
        : stoppedBecause);
const runName = (planned: PlannedRun) =>
  `${String(planned.index).padStart(3, "0")}-${planned.scenario}-${planned.arm}-r${planned.repetition}`;

// Runs start in the schedule's order, at most `concurrency` at once, so arms stay interleaved
// and rotated as they are one at a time. A harness failure in one run stops new starts, but the
// runs so far are still reported.
await runPool(
  runs,
  concurrency,
  async (planned) => {
    try {
      await runOne(planned);
    } catch (error) {
      stop(`a harness error (${error instanceof Error ? error.message : String(error)})`);
      console.error(`${runName(planned)}:`, error);
    }
  },
  async (planned) => {
    if (stopReason()) return false;
    const waitStarted = Date.now();
    await waitForLoad({
      maxLoad,
      signal: stopping.signal,
      onWait: (load) =>
        console.error(
          `The 1-minute load average is ${load.toFixed(1)}, above ${maxLoad}: ${runName(planned)} waits to start.`,
        ),
    });
    const waited = Date.now() - waitStarted;
    if (waited >= 1_000) {
      loadWaits.set(runName(planned), waited);
      console.error(
        `${runName(planned)}: waited ${(waited / 1000).toFixed(1)} s for the load average.`,
      );
    }
    return !stopReason();
  },
);
await Promise.all(gradings);
const reason = stopReason();
if (reason) stop(reason);

/** One run: its arm, then its grade, in a directory, browser, observer and proxy scope of its own. */
async function runOne(planned: PlannedRun) {
  const run = runName(planned);
  const prepared = await prepare(planned.scenario, planned.repetition);
  if (stopSignal) {
    await prepared.close();
    stop(stopSignal);
    return;
  }
  // A run has a trace directory only once its arm starts, so each holds a result or a note.
  const traceDirectory = join(batch, "runs", run);
  await mkdir(traceDirectory, { recursive: true, mode: 0o700 });
  // Short, because browser-harness keeps a Unix socket under the agent's home (103 bytes at most).
  const directory = await realpath(await mkdtemp("/tmp/quiet-bench-"));
  // Every arm launches the same pinned Chromium through its run's own wrapper (`chromium.ts`); on
  // the live suite the wrapper logs the run's launches, so the observer looks at this run's
  // browser and never another's.
  await mkdir(join(directory, "bin"), { mode: 0o700 });
  const wrapper = await writeChromiumWrapper(
    join(directory, "bin"),
    chromiumPath,
    suite === "online-mind2web" ? { launchLog: join(traceDirectory, "chromium-launches.tsv") } : {},
  );
  const observer = wrapper.launchLog
    ? new BrowserObserver(wrapper.launchLog, traceDirectory)
    : undefined;
  await observer?.start();
  const incremental = options["agent-continuation"] && planned.arm === "quiet-agent";
  const useSocket =
    options["agent-socket"] &&
    (planned.arm === "quiet-agent" ||
      (options["agent-continuation"] && planned.arm === "quiet-agent-base"));
  const live = liveKey ? openLive(liveKey) : undefined;
  let socket: ReturnType<typeof connectRealtime> | undefined;
  const scope = proxy.open(
    { run, arm: planned.arm, scenario: planned.scenario, repetition: planned.repetition },
    traceDirectory,
    {
      live,
      ...(useSocket
        ? {
            agentSocket: async (body, signal, sent) => {
              const connection = await socket;
              return connection?.request(body, signal, sent);
            },
          }
        : {}),
      ...(observer ? { beforeForward: (request: number) => observer.look(request) } : {}),
      ...serviceTier,
    },
  );
  console.error(`${run}: started.`);
  const startedAt = new Date().toISOString();
  const started = Date.now();
  let result: ArmResult;
  try {
    if (useSocket && credential) {
      socket = connectRealtime(credential, crypto.randomUUID(), incremental);
      void socket.catch(() => {});
    }
    result = await arms[planned.arm].run({
      task: prepared.text,
      model: options.model,
      reasoningEffort: options.effort,
      ...serviceTier,
      maxSteps,
      timeoutMs: maxSecondsOf(planned.scenario, planned.repetition) * 1000,
      endpoint: {
        apiUrl: scope.responsesUrl,
        codexBaseUrl: scope.codexBaseUrl,
        token: scope.token,
      },
      chromium: { executablePath: wrapper.path, headless: !options.headed },
      directory,
      traceDirectory,
      signal: stopping.signal,
      ...(observer
        ? { onPage: (page: { url: string; targetId?: string }) => observer.selectPage(page) }
        : {}),
    });
  } catch (error) {
    result = {
      final: "",
      failure: "agent-crash",
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  }
  const milliseconds = Date.now() - started;
  live?.close();
  await socket?.then(
    (s) => s.close(),
    () => {},
  );
  const summary = scope.close();
  const looks = (await observer?.stop()) ?? [];
  const leftovers = stopLeftovers(directory);
  await rm(directory, { recursive: true, force: true });
  const failure = summary.refusedForCap ? "spend-cap" : result.failure;
  // A run the stop cut short, in the arm or in its grading, is no result: it is left out.
  const leaveOut = async (signal: NodeJS.Signals) => {
    stop(signal);
    await writeFile(
      join(traceDirectory, "interrupted.json"),
      JSON.stringify(
        { run, stoppedBy: signal, startedAt, milliseconds, directory, model: summary, leftovers },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    console.error(`${run}: interrupted by ${signal}, left out of the report.`);
  };
  if (stopSignal) {
    await prepared.close();
    await leaveOut(stopSignal);
    return;
  }
  // The run's slot frees here; its grading goes on beside the next runs.
  gradings.push(
    finish().catch((error) => {
      stop(`a harness error (${error instanceof Error ? error.message : String(error)})`);
      console.error(`${run}: grading:`, error);
    }),
  );

  async function finish() {
    const graded = await judging(() =>
      prepared.grade({
        run,
        repetition: planned.repetition,
        traceDirectory,
        final: result.final,
        milliseconds,
        failure,
        environment: summary.environment,
        actions: summary.actions,
        looks,
      }),
    );
    await prepared.close();
    if (stopSignal) {
      await leaveOut(stopSignal);
      return;
    }
    const grade = graded.grade;
    const record: RunRecord = {
      run,
      arm: planned.arm,
      scenario: planned.scenario,
      task: prepared.task,
      repetition: planned.repetition,
      startedAt,
      ...(loadWaits.has(run) ? { loadWaitMs: loadWaits.get(run) } : {}),
      milliseconds,
      final: result.final,
      ...(failure ? { failure } : {}),
      ...(result.status ? { status: result.status } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.steps !== undefined ? { steps: result.steps } : {}),
      ...(result.warnings ? { warnings: result.warnings } : {}),
      model: {
        calls: summary.calls,
        usd: summary.usd,
        unmeteredCalls: summary.unmeteredCalls,
        unmeteredUsd: summary.unmeteredUsd,
        inputTokens: summary.inputTokens,
        cachedInputTokens: summary.cachedInputTokens,
        outputTokens: summary.outputTokens,
        efforts: summary.efforts,
        upstreamErrors: summary.upstreamErrors,
      },
      grade,
      ...(graded.judge ? { judge: graded.judge } : {}),
      ...(prepared.fixture ? { fixture: prepared.fixture() } : {}),
    };
    records.push(record);
    await writeFile(
      join(traceDirectory, "run.json"),
      JSON.stringify({ ...record, directory, leftoverProcessesStopped: leftovers }, null, 2) + "\n",
      { mode: 0o600 },
    );
    console.error(
      JSON.stringify({
        run,
        outcome: grade.outcome,
        acceptable: grade.acceptable,
        ...("answer" in grade ? { answer: grade.answer } : {}),
        ...(record.judge ? { judgeUsd: Math.round(record.judge.usd * 10_000) / 10_000 } : {}),
        seconds: Math.round(milliseconds / 100) / 10,
        calls: summary.calls,
        ...(summary.unmeteredCalls ? { unmeteredCalls: summary.unmeteredCalls } : {}),
        usd: Math.round(summary.usd * 10_000) / 10_000,
        spentUsd: Math.round(meter.spent * 10_000) / 10_000,
        ...(result.warnings ? { warnings: result.warnings.length } : {}),
      }),
    );
  }
}

await proxy.stop();
await fake?.stop();
// Runs finish in any order when several go at once; the report lists them in the schedule's.
records.sort((a, b) => a.run.localeCompare(b.run));
const { json: report, markdown } = batchReport(records, {
  suite,
  model: options.model,
  effort: options.effort,
  fake: Boolean(fake),
  maxSteps,
  maxSeconds,
  split: options.split,
  arms: options.arms,
  scenarios: options.scenarios,
  ...(suite === "online-mind2web"
    ? { judge: { method: JUDGE_DESCRIPTION, model: judgeModel, effort: options["judge-effort"] } }
    : {}),
  planned: runs.length,
  stopped: stoppedBecause ? [stoppedBecause] : [],
  spentUsd: meter.spent,
  capUsd: paidRun.cap,
  batches: [batch.slice(ROOT.length)],
  ...(part ? { parts: `part ${part.index} of ${part.count}` } : {}),
  date: new Date().toISOString().slice(0, 10),
  ...(baseline ? { baseline: { ...baseline, measuredAt: startedAt } } : {}),
});
await writeFile(join(batch, "report.json"), JSON.stringify(report, null, 2) + "\n", {
  mode: 0o600,
});
await writeFile(join(batch, "report.md"), markdown, { mode: 0o600 });
console.log(markdown);
paidRun.close();
process.exit(
  stopSignal
    ? 128 + os.constants.signals[stopSignal]
    : stoppedBecause === "the spend cap"
      ? 3
      : stoppedBecause
        ? 1
        : 0,
);

type Prepared = {
  /** The task's id: a Track-A task, or an Online-Mind2Web task. */
  task: string;
  text: string;
  grade(run: {
    run: string;
    repetition: number;
    traceDirectory: string;
    final: string;
    milliseconds: number;
    failure?: string;
    environment: string[];
    actions: { request: number; calls: string[] }[];
    looks: Look[];
  }): Promise<{ grade: RunRecord["grade"]; judge?: RunRecord["judge"] }>;
  fixture?: () => NonNullable<RunRecord["fixture"]>;
  close(): Promise<void>;
};

function onlinePreflight(task: TaskRecord, repetition: number) {
  const key = `${task.task_id} r${repetition}`;
  let found = preflights.get(key);
  if (!found) {
    found = (async () => {
      const checked = await preflight(task.website);
      await appendFile(
        join(batch, "preflight.jsonl"),
        JSON.stringify({
          task: task.task_id,
          repetition,
          at: new Date().toISOString(),
          ...checked,
        }) + "\n",
        { mode: 0o600 },
      );
      return checked;
    })();
    preflights.set(key, found);
  }
  return found;
}

/** What a run of `scenario` needs before its arm starts, and how it is graded after. */
async function prepare(scenario: string, repetition: number): Promise<Prepared> {
  if (suite === "causes") {
    const started = await startCause(scenario);
    return {
      task: scenario,
      text: started.text,
      grade: async (run) => ({ grade: started.grade(run) }),
      fixture: started.fixture,
      close: started.close,
    };
  }
  if (suite === "track-a") {
    const task = taskFor(scenario as (typeof SCENARIOS)[number], options.split, repetition);
    const started = await startScenario(task);
    return {
      task: task.id,
      text: started.text,
      grade: async (run) => ({ grade: started.grade(run) }),
      fixture: () => ({
        expected: started.fixture.expected,
        effects: started.fixture.effects,
        requests: started.fixture.requests,
      }),
      close: () => started.fixture.close(),
    };
  }
  const task = onlineById.get(scenario)!;
  const checked = await onlinePreflight(task, repetition);
  return {
    task: task.task_id,
    text: onlineTaskText(task),
    async grade(run) {
      const scope = proxy.open(
        { run: `${run.run}-judge`, arm: "judge", scenario, repetition: run.repetition },
        join(run.traceDirectory, "judge"),
        { model: judgeModel },
      );
      const grade = await gradeOnline({
        task,
        preflight: checked,
        looks: run.looks,
        environment: run.environment,
        actions: run.actions,
        ...(run.failure ? { failure: run.failure } : {}),
        traceDirectory: run.traceDirectory,
        judge: proxiedJudgeModel({
          responsesUrl: scope.responsesUrl,
          token: scope.token,
          model: judgeModel,
          effort: options["judge-effort"],
          signal: stopping.signal,
        }),
      });
      const spent = scope.close();
      return {
        grade,
        judge: {
          model: judgeModel,
          calls: spent.calls,
          usd: spent.usd,
          unmeteredCalls: spent.unmeteredCalls,
          unmeteredUsd: spent.unmeteredUsd,
          inputTokens: spent.inputTokens,
          outputTokens: spent.outputTokens,
        },
      };
    },
    close: async () => {},
  };
}
