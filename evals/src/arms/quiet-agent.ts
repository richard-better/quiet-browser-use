/**
 * Quiet's agent as the package ships it: `createBrowserAgent` from `@quietlabs/browser-actions`
 * over the same test browser service the `quiet` arm drives, with its model and its checks'
 * model reached through the benchmark proxy. Beside the `quiet` arm, which runs the eval-only
 * tool loop, so the two can be compared.
 *
 * Approval is what Quiet gives an unattended run on the owner's word in the task. A Track-A task
 * says "Local fixture form submissions are authorized": the agent runs with owner access, and a
 * step the check judges kept is approved on that task's own fixture origin only. Any other task,
 * Online-Mind2Web's included, authorizes nothing: the agent runs as Quiet's public research
 * helper, and every kept step (a purchase, a sign-up, a post) is refused.
 */
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBrowserAgent, modelChecks, type KeptStep } from "@quietlabs/browser-actions/agent";
import type { Tracer } from "@quietlabs/browser";
import { startTestBrowserService } from "@quietlabs/browser/testing/service";
import actionsPackage from "../../../packages/browser-actions/package.json" with { type: "json" };
import patchrightPackage from "patchright/package.json" with { type: "json" };
import type { Arm, ArmResult } from "./arm";
import { quietAgentModel } from "./agent-model";

/** The owner's authorization a Track-A task carries; nothing else in a task authorizes a step. */
export const FIXTURE_AUTHORIZATION = "Local fixture form submissions are authorized.";

/**
 * The checks' efforts. A check before a step runs at low effort, as Quiet answers its page checks
 * (`clampThinkingLevel`): at high effort one took a median 4.6 s on gpt-6.1-terra across 24
 * Online-Mind2Web tasks (batch 2026-12-09T18-09-12.146Z). The finish check stays at high effort,
 * as the last guard on a wrong answer: it runs once a run and took a median 1.4 s there.
 */
const STEP_CHECK_EFFORT = "low";
const FINISH_CHECK_EFFORT = "high";

/**
 * The origin whose kept steps the task authorizes: the fixture it starts at, when the task says
 * its submissions are authorized; otherwise none.
 */
export function authorizedOrigin(task: string) {
  if (!task.includes(FIXTURE_AUTHORIZATION)) return undefined;
  const start = /Start at (http:\/\/(?:127\.0\.0\.1|localhost):\d+)/u.exec(task)?.[1];
  return start ? new URL(start).origin : undefined;
}

/**
 * The page the task says to start at, which the agent opens before its first model call, as
 * Quiet hands a helper the page to work on: deciding to open it cost a model turn of its own.
 */
export function startPage(task: string) {
  const url = /Start at (\S+?)\.(?:\s|$)/u.exec(task)?.[1];
  if (!url || !URL.canParse(url)) return undefined;
  return { url };
}

/** Approves a kept step on `origin` and refuses one anywhere else, as the owner's word allows. */
export function approveOn(origin: string) {
  return async (step: KeptStep) => {
    let at: string | undefined;
    try {
      at = new URL(step.url).origin;
    } catch {
      at = undefined;
    }
    if (at !== origin)
      throw new Error(
        `Not approved: "${step.action}" on ${step.url}. The owner authorized form submissions on ${origin} only.`,
      );
  };
}

const agentNames = {
  default: "quiet-agent",
  json: "quiet-agent-json",
  javascript: "quiet-agent-js",
  workflow: "quiet-agent-workflow",
  adaptive: "quiet-agent-adaptive",
  lean: "quiet-agent-lean",
  path: "quiet-agent-path",
  forms: "quiet-agent-forms",
  recovery: "quiet-agent-recovery",
} as const;
export const quietAgentArm = agentArm("default");
export function agentArm(variant: keyof typeof agentNames): Arm {
  const name = agentNames[variant];
  const toolMode =
    variant === "default"
      ? undefined
      : variant === "path" || variant === "json" || variant === "workflow"
        ? variant
        : "javascript";
  return {
    name,
    async version() {
      return `@quietlabs/browser-actions ${actionsPackage.version} agent at this checkout's revision, patchright ${patchrightPackage.version}`;
    },
    async check() {},
    async run(run) {
      const tracePath = join(run.traceDirectory, "quiet-trace.jsonl");
      await writeFile(tracePath, "", { mode: 0o600 });
      // Appended in order, so the trace reads as the run went.
      let writes = Promise.resolve();
      const record = (entry: object) => {
        // Timestamp at emission, before asynchronous trace writes can queue up.
        const event = { ...entry, atMs: Date.now() };
        writes = writes.then(() => appendFile(tracePath, JSON.stringify(event) + "\n"));
      };
      // The agent's spans and the browser's own (each tool and its stages: settle, observation,
      // action) go to the trace alike, so a run shows where a step's time went.
      const tracer: Tracer = {
        start(name, attributes) {
          const started = Date.now();
          let values = attributes;
          return {
            with: (operation) => operation(),
            attributes(more) {
              values = { ...values, ...more };
            },
            end(status) {
              record({
                type: "span",
                name,
                status,
                startedAtMs: started,
                ms: Date.now() - started,
                ...values,
              });
            },
          };
        },
        withRemoteParent: (_traceparent, operation) => operation(),
      };
      record({ type: "service-start" });
      const service = await startTestBrowserService({
        tracer,
        stateDirectory: run.directory,
        adaptiveSettle: variant === "adaptive",
        identities: ["temporary"],
        headless: run.chromium.headless,
        executablePath: run.chromium.executablePath,
      });
      try {
        const browser = service.capability("benchmark");
        // One key for every run of the agent on a model, as the backend serves a cached prefix only
        // to requests with its key: each run's first call and first check then read the system
        // prompt and tools from the cache instead of paying for them anew.
        const promptCacheKey = `${name}:${run.model}`;
        const endpoint = {
          apiUrl: run.endpoint.apiUrl,
          token: run.endpoint.token,
          model: run.model,
          ...(run.serviceTier ? { serviceTier: run.serviceTier } : {}),
        };
        const origin = authorizedOrigin(run.task);
        const start = startPage(run.task);
        const checkModel = (reasoningEffort: string) =>
          quietAgentModel({
            ...endpoint,
            reasoningEffort,
            promptCacheKey: `${promptCacheKey}:checks:${reasoningEffort}`,
            purpose: "check",
          });
        const agent = createBrowserAgent({
          toolMode: variant === "recovery" ? "workflow" : toolMode,
          visualRecovery: variant === "recovery",
          batchForms: variant === "default" || variant === "forms",
          leanObservations: variant === "lean" || variant === "path",
          model: quietAgentModel({
            ...endpoint,
            reasoningEffort: run.reasoningEffort,
            promptCacheKey,
          }),
          checks: {
            ...modelChecks(checkModel(STEP_CHECK_EFFORT)),
            finish: modelChecks(checkModel(FINISH_CHECK_EFFORT)).finish,
          },
          browser,
          task: run.task,
          ...(start ? { start } : {}),
          maxSteps: run.maxSteps,
          // The agent keeps the end of the run's time for a report, so a run that would be cut
          // off delivers what it found.
          timeLimitMs: run.timeoutMs,
          ...(origin
            ? { access: "owner" as const, approveStep: approveOn(origin) }
            : { access: "public" as const }),
          onEvent: record,
          tracer,
        });
        record({ type: "agent-start" });
        const result = await agent.run({ signal: run.signal }).result;
        record({ type: "result", ...result });
        // The run's result is in; a browser that cannot finish, such as one a dialog still holds,
        // is a warning, not a lost run.
        const warnings: string[] = [];
        await browser.finish().catch((error: unknown) => {
          warnings.push(
            `The browser did not finish: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        // The answer the model reported, without the label a failed check adds for a parent thread:
        // the grade reads the answer itself, and the record keeps the status.
        const outcome: ArmResult = {
          final: result.findings,
          steps: result.steps,
          status: result.status,
        };
        if (result.failure === "stopped") {
          outcome.failure = "timeout";
          outcome.status = "interrupted";
        } else if (result.failure === "time-limit") {
          outcome.failure = "timeout";
          outcome.status = "max_time";
        } else if (result.failure === "step-limit") {
          outcome.failure = "step-limit";
          outcome.status = "max_steps";
        } else if (result.failure) {
          // A run that ends without a report delivers nothing in Quiet: its text is never seen.
          outcome.failure = "agent-error";
          outcome.status = result.failure;
        }
        if (result.error) outcome.error = result.error;
        if (warnings.length) outcome.warnings = warnings;
        return outcome;
      } finally {
        await writes;
        await service.close();
      }
    },
  };
}
