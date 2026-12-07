/**
 * The browser agent: Quiet's browser helper as a package, on pi's agent loop. One agent does one
 * task in a tab of its own, with the page tools (`browserToolkit`), and finishes with a report
 * that passes the finish check; every step a site might keep is checked first, and refused or
 * approved by the rules in `page-session.ts`. It keeps its history and its page between runs, so a
 * caller resumes it after a stop or after answering what it asked (`run({ message })`).
 */
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import { modelPageChecks, type PageChecks } from "../page-checks";
import { browserToolkit, type BrowserToolkitOptions } from "./toolkit";
import type { Report } from "./page-session";

/** A model and how to reach it: the stream function carries the caller's key, headers and retries. */
export type BrowserAgentModel = {
  model: Model<Api>;
  streamFn: StreamFn;
  thinkingLevel?: ThinkingLevel;
  /** Forwarded to the provider for prompt caching, the same on each of a conversation's requests. */
  sessionId?: string;
};

export type BrowserAgentOptions = Omit<BrowserToolkitOptions, "checks"> & {
  /** The model that acts. */
  model: BrowserAgentModel;
  /** Answers the step and finish checks; by default `checkModel` (else `model`) does. */
  checks?: PageChecks;
  checkModel?: BrowserAgentModel;
  /** More tools, such as web search; they run alongside the page tools, not in their turn order. */
  tools?: AgentTool[];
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
  history(): AgentMessage[];
};

const CONTINUE = "Carry on with the task.";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() });

const textOf = (message: AssistantMessage) =>
  message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** Page checks answered by a tool-less call of `model`. */
export function modelChecks(access: BrowserAgentModel): PageChecks {
  const { model, streamFn } = access;
  return modelPageChecks(`${model.provider}/${model.id}`, async (prompt, signal) => {
    const stream = await streamFn(
      model,
      normalizeContext({
        systemPrompt: prompt.system,
        messages: [
          {
            role: "user",
            content: prompt.image
              ? [
                  { type: "text", text: prompt.user },
                  { type: "image", mimeType: prompt.image.mediaType, data: prompt.image.data },
                ]
              : prompt.user,
            timestamp: Date.now(),
          },
        ],
      }),
      {
        signal,
        ...(access.thinkingLevel && access.thinkingLevel !== "off"
          ? { reasoning: access.thinkingLevel }
          : {}),
        ...(access.sessionId ? { sessionId: access.sessionId } : {}),
      },
    );
    const reply = await stream.result();
    if (reply.stopReason === "error" || reply.stopReason === "aborted")
      throw new Error(reply.errorMessage ?? `The check's model call ended: ${reply.stopReason}.`);
    return textOf(reply);
  });
}

export function createBrowserAgent(options: BrowserAgentOptions): BrowserAgent {
  const { model, checkModel, checks, tools: extra, ...rest } = options;
  const toolkit = browserToolkit({
    ...rest,
    checks: checks ?? modelChecks(checkModel ?? model),
  });
  const usage = { input: 0, cached: 0, output: 0, total: 0 };
  const agent: Agent = new Agent({
    initialState: {
      systemPrompt: toolkit.systemPrompt,
      model: model.model,
      thinkingLevel: model.thinkingLevel ?? "off",
      tools: [...(extra ?? []), ...toolkit.tools],
    },
    streamFn: model.streamFn,
    ...(model.sessionId ? { sessionId: model.sessionId } : {}),
    transformContext: (messages) => toolkit.transformContext(messages),
    beforeToolCall: (context) => toolkit.beforeToolCall(context),
    finishTurn: (turn) => {
      const decision = toolkit.finishTurn(turn);
      const reminder = decision ? undefined : toolkit.reminder(turn);
      if (reminder) agent.followUp(user(reminder));
      return decision;
    },
  });
  // A model call starts after the last message before it: the prompt or the turn's tool results.
  let requested = performance.now();
  agent.subscribe((event) => {
    if (event.type === "turn_start") requested = performance.now();
    if (event.type !== "message_end") return;
    if (event.message.role !== "assistant") {
      requested = performance.now();
      return;
    }
    const { usage: spent } = event.message;
    usage.input += spent.input + spent.cacheRead;
    usage.cached += spent.cacheRead;
    usage.output += spent.output;
    usage.total += spent.totalTokens;
    rest.onEvent?.({
      type: "model",
      ms: Math.round(performance.now() - requested),
      usage: {
        input: spent.input + spent.cacheRead,
        cached: spent.cacheRead,
        output: spent.output,
      },
      stopReason: event.message.stopReason,
    });
  });
  let running = false;
  let opened = false;

  const work = async (signal: AbortSignal, message?: string): Promise<BrowserAgentResult> => {
    toolkit.startRun();
    usage.input = usage.cached = usage.output = usage.total = 0;
    const ended = async (
      status: BrowserAgentStatus,
      failure?: BrowserAgentResult["failure"],
      error?: string,
    ): Promise<BrowserAgentResult> => {
      const where = await toolkit.binding();
      const findings = toolkit.attempted?.answer ?? toolkit.lastText;
      return {
        status,
        answer:
          status === "stopped" || !findings
            ? findings
            : `Completion could not be verified: the agent did not report. Treat the following as partial, unverified findings, not a completed answer:\n\n${findings}`,
        findings,
        evidence: [],
        ...(where ? { tab: where.tab, ...(where.url ? { url: where.url } : {}) } : {}),
        steps: toolkit.steps,
        usage: { ...usage },
        ...(failure ? { failure } : {}),
        ...(error ? { error } : {}),
      };
    };
    const abort = () => agent.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const prompts = opened
        ? [user(message ?? CONTINUE)]
        : [user(await toolkit.opening(signal)), ...(message ? [user(message)] : [])];
      opened = true;
      if (signal.aborted) return ended("stopped", "stopped");
      await agent.prompt(prompts);
      const last = agent.state.messages.findLast(
        (entry): entry is AssistantMessage => entry.role === "assistant",
      );
      if (signal.aborted || last?.stopReason === "aborted") return ended("stopped", "stopped");
      if (last?.stopReason === "error")
        return ended("blocked", "model-error", last.errorMessage ?? "The model call failed.");
    } catch (error) {
      if (signal.aborted) return ended("stopped", "stopped");
      return ended(
        "blocked",
        "model-error",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      signal.removeEventListener("abort", abort);
      agent.clearFollowUpQueue();
    }
    const report = toolkit.delivered;
    if (!report)
      return ended("blocked", toolkit.steps >= toolkit.maxSteps ? "step-limit" : "no-report");
    return {
      status: report.status,
      answer: report.answer,
      findings: toolkit.attempted?.answer ?? report.answer,
      evidence: report.evidence ?? [],
      ...(report.tab ? { tab: report.tab } : {}),
      ...(report.url ? { url: report.url } : {}),
      steps: toolkit.steps,
      usage: { ...usage },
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
    extracted: (url, content) => toolkit.extracted(url, content),
    history: () => structuredClone(agent.state.messages),
  };
}
