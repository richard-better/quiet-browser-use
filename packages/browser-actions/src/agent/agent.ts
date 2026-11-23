/**
 * The browser agent: Quiet's browser helper as a package. One agent does one task in a tab of its
 * own, with the page tools, and finishes with a report that passes the finish check; every step a
 * site might keep is checked first, and refused or approved by the rules in `page-session.ts`. It
 * keeps its history and its page between runs, so a caller resumes it after a stop or after
 * answering what it asked (`run({ message })`).
 */
import { generateText, stepCountIs, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type { BrowserCapability } from "@quietlabs/browser-contract";
import { modelPageChecks, type PageChecks } from "../page-checks";
import { requestHistory } from "./history";
import {
  PageSession,
  type Approved,
  type BrowserAgentAccess,
  type BrowserAgentTracer,
  type KeptStep,
  type PageOpen,
  type Report,
} from "./page-session";
import { REPORT_TOOL, systemPrompt } from "./prompt";
import { agentTools, TurnGuard, type BrowserAgentEvent } from "./tools";

/** The research role's turns: what Quiet gives a browsing helper. */
export const DEFAULT_MAX_STEPS = 40;

export type BrowserAgentOptions = {
  /** The model that acts. A prompt cache key, if the provider takes one, is the caller's to set. */
  model: LanguageModel;
  browser: BrowserCapability;
  task: string;
  /**
   * `public` holds nothing of the owner's: a step the site would keep is refused. `owner` acts for
   * the owner: such a step runs only when `approveStep` approves it.
   */
  access: BrowserAgentAccess;
  /** A tab to carry on in, or a page to open first; without it the agent opens one itself. */
  start?: { tab: string } | { url: string };
  /** The task as delegated and the owner's own request, which the finish check holds it to. */
  assigned?: string;
  ownerRequest?: string;
  /** Model turns a run may take. */
  maxSteps?: number;
  /** Retries per model call. */
  maxRetries?: number;
  /** Answers the step and finish checks; by default `checkModel` (else `model`) does. */
  checks?: PageChecks;
  checkModel?: LanguageModel;
  /** Owner access only, and required there: approves a kept step, or throws to refuse it. */
  approveStep?(step: KeptStep, signal: AbortSignal): Promise<Approved>;
  /** The owner's rules before a page opens by URL; throws when one stops it. */
  checkOpen?(open: PageOpen, signal: AbortSignal): Promise<Approved>;
  tracer?: BrowserAgentTracer;
  /** A caller's own instructions, such as a role's, after the agent's. */
  instructions?: string;
  /** More tools, such as web search; they run alongside the page tools, not in their turn order. */
  tools?: ToolSet;
  onEvent?(event: BrowserAgentEvent): void;
};

export type BrowserAgentStatus = Report["status"] | "stopped";

export type BrowserAgentResult = {
  /**
   * `done` only when the report passed the finish check. A report the checks could not confirm is
   * `blocked`, its answer labelled as Quiet labels it for the thread that started the helper.
   */
  status: BrowserAgentStatus;
  /** The answer as checked, with its label when unverified or partial. */
  answer: string;
  /** The answer as the model reported it, without a label. */
  findings: string;
  /** Each line of evidence a page showed, as `quote (url)`. */
  evidence: string[];
  /** The tab and page the agent left off in, to carry on in. */
  tab?: string;
  url?: string;
  /** Model turns this run took. */
  steps: number;
  usage: { input: number; cached: number; output: number; total: number };
  /** Why the run ended without a report of its own. */
  failure?: "step-limit" | "no-report" | "model-error" | "stopped";
  error?: string;
};

export type BrowserAgentRun = {
  result: Promise<BrowserAgentResult>;
  /** Stops the model call and the browser call in flight; the result is `stopped`. */
  stop(reason?: string): void;
};

export type BrowserAgent = {
  /**
   * Works on the task until it reports, uses its turns or is stopped. A later run continues the
   * same history in the same tab; `message` is what it is told first, such as the answer to its
   * question or that the owner gave the tab back.
   */
  run(input?: { message?: string; signal?: AbortSignal }): BrowserAgentRun;
  /** A page read outside the browser, such as by a web_extract tool, which evidence may quote. */
  extracted(url: string, content: string): void;
  /** The conversation so far, for a caller that persists it. */
  history(): ModelMessage[];
};

/** Said once when a run's model stops without reporting while turns remain. */
const REPORT_REMINDER = `You stopped without calling ${REPORT_TOOL}, and a plain answer is never seen. If the task is finished, call ${REPORT_TOOL} now with your answer and the refs that support it; otherwise carry on and report when you are done or cannot go on.`;

const CONTINUE = "Carry on with the task.";

/** The `provider/model` name a model gives, for traces. */
function modelName(model: LanguageModel) {
  return typeof model === "string" ? model : `${model.provider}/${model.modelId}`;
}

/** Page checks answered by a tool-less call of `model`. */
export function languageModelChecks(model: LanguageModel): PageChecks {
  return modelPageChecks(modelName(model), async (prompt, signal) => {
    const { text } = await generateText({
      model,
      system: prompt.system,
      ...(prompt.image
        ? {
            messages: [
              {
                role: "user" as const,
                content: [
                  { type: "text" as const, text: prompt.user },
                  {
                    type: "file" as const,
                    mediaType: prompt.image.mediaType,
                    data: prompt.image.data,
                  },
                ],
              },
            ],
          }
        : { prompt: prompt.user }),
      abortSignal: signal,
    });
    return text;
  });
}

export function createBrowserAgent(options: BrowserAgentOptions): BrowserAgent {
  if (options.access === "owner" && !options.approveStep)
    throw new Error("An agent with owner access needs approveStep to approve kept steps.");
  if (options.access === "public" && options.approveStep)
    throw new Error("A public agent takes no kept steps, so it has nothing to approve.");
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const checks = options.checks ?? languageModelChecks(options.checkModel ?? options.model);
  const page = new PageSession(
    options.browser,
    {
      task: options.task,
      access: options.access,
      ...(options.assigned === undefined ? {} : { assigned: options.assigned }),
      ...(options.ownerRequest === undefined ? {} : { ownerRequest: options.ownerRequest }),
      ...(options.start ? { start: options.start } : {}),
    },
    {
      checks: () => checks,
      ...(options.tracer ? { tracer: options.tracer } : {}),
      ...(options.approveStep ? { approveStep: options.approveStep } : {}),
      ...(options.checkOpen ? { checkOpen: options.checkOpen } : {}),
    },
  );
  const system = systemPrompt({
    access: options.access,
    maxSteps,
    ...(options.instructions ? { instructions: options.instructions } : {}),
  });
  const messages: ModelMessage[] = [];
  let running = false;

  const work = async (signal: AbortSignal, message?: string): Promise<BrowserAgentResult> => {
    const usage = { input: 0, cached: 0, output: 0, total: 0 };
    let steps = 0;
    let delivered: Report | undefined;
    let attempted: Report | undefined;
    let lastText = "";
    let refused: { key: string; tool: string; count: number } | undefined;
    const guard = new TurnGuard();
    const tools: ToolSet = {
      ...options.tools,
      ...agentTools({
        page,
        guard,
        finalTurn: () => maxSteps - steps <= 3,
        turnNotice: () =>
          steps + 1 >= Math.ceil(maxSteps * 0.75) ? `Turn ${steps + 1} of ${maxSteps}` : undefined,
        deliver: (report) => {
          delivered = report;
        },
        attempted: (report) => {
          attempted = report;
        },
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      }),
    };
    const ended = async (
      status: BrowserAgentStatus,
      failure?: BrowserAgentResult["failure"],
      error?: string,
    ): Promise<BrowserAgentResult> => {
      const where = await page.binding();
      const findings = attempted?.answer ?? lastText;
      return {
        status,
        answer:
          status === "stopped" || !findings
            ? findings
            : `Completion could not be verified: the agent did not report. Treat the following as partial, unverified findings, not a completed answer:\n\n${findings}`,
        findings,
        evidence: [],
        ...(where ? { tab: where.tab, ...(where.url ? { url: where.url } : {}) } : {}),
        steps,
        usage,
        ...(failure ? { failure } : {}),
        ...(error ? { error } : {}),
      };
    };
    try {
      if (!messages.length) {
        const opening = await page.opening(signal);
        messages.push({
          role: "user",
          content: opening ? `${options.task}\n\n${opening}` : options.task,
        });
        if (message) messages.push({ role: "user", content: message });
      } else messages.push({ role: "user", content: message ?? CONTINUE });
      let reminded = false;
      while (steps < maxSteps && !delivered) {
        // Each finished step's messages, so a stop mid-run keeps the steps it finished.
        let generated: ModelMessage[] = [];
        const response = await generateText({
          model: options.model,
          system,
          messages,
          tools,
          stopWhen: [stepCountIs(maxSteps - steps), () => delivered !== undefined],
          prepareStep: ({ messages: sent }) => {
            guard.begin();
            const history = requestHistory(sent);
            const cooling = refused && refused.count >= 2 ? refused.tool : undefined;
            if (cooling) refused = undefined;
            const activeTools = Object.keys(tools).filter(
              (name) => name !== cooling || name === REPORT_TOOL,
            );
            return steps >= maxSteps - 1
              ? {
                  messages: [
                    ...history,
                    {
                      role: "user" as const,
                      content: `This is your final turn. Call report now with what you found so far, including partial findings and anything that stopped you.`,
                    },
                  ],
                  toolChoice: { type: "tool" as const, toolName: REPORT_TOOL },
                }
              : { messages: history, activeTools };
          },
          onStepFinish: (step) => {
            generated = step.response.messages;
            for (const result of step.toolResults) {
              const output = result.output;
              if (
                typeof output === "object" &&
                output !== null &&
                "ok" in output &&
                output.ok === false
              ) {
                const key = JSON.stringify([result.toolName, result.input]);
                refused = {
                  key,
                  tool: result.toolName,
                  count: refused?.key === key ? refused.count + 1 : 1,
                };
              } else refused = undefined;
            }
            steps++;
            usage.input += step.usage.inputTokens ?? 0;
            usage.cached += step.usage.inputTokenDetails?.cacheReadTokens ?? 0;
            usage.output += step.usage.outputTokens ?? 0;
            usage.total += step.usage.totalTokens ?? 0;
          },
          maxRetries: options.maxRetries ?? 2,
          abortSignal: signal,
        }).finally(() => messages.push(...generated));
        if (response.text.trim()) lastText = response.text;
        if (delivered || reminded || steps >= maxSteps) break;
        // The model ended its turn with text and no report: its work would be lost.
        reminded = true;
        messages.push({ role: "user", content: REPORT_REMINDER });
      }
    } catch (error) {
      if (signal.aborted) return ended("stopped", "stopped");
      return ended(
        "blocked",
        "model-error",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!delivered) return ended("blocked", steps >= maxSteps ? "step-limit" : "no-report");
    const report: Report = delivered;
    return {
      status: report.status,
      answer: report.answer,
      findings: attempted?.answer ?? report.answer,
      evidence: report.evidence ?? [],
      ...(report.tab ? { tab: report.tab } : {}),
      ...(report.url ? { url: report.url } : {}),
      steps,
      usage,
    };
  };

  return {
    run(input = {}) {
      if (running) throw new Error("The agent is already running; stop it before running again.");
      running = true;
      const controller = new AbortController();
      const signal = input.signal
        ? AbortSignal.any([controller.signal, input.signal])
        : controller.signal;
      const result = work(signal, input.message).finally(() => {
        running = false;
      });
      return {
        result,
        stop: (reason) => controller.abort(new Error(reason ?? "The agent was stopped.")),
      };
    },
    extracted: (url, content) => page.extracted(url, content),
    history: () => structuredClone(messages),
  };
}
