/**
 * The browser agent's part of a pi agent: its tools, its instructions, and the hooks that keep a
 * pi loop to the agent's rules. `createBrowserAgent` runs it alone; a host such as Quiet mounts it
 * in its own pi agent beside its other tools and instructions, and calls the hooks from the same
 * pi hooks, so the browser part behaves the same in both.
 *
 * The rules: a turn's page calls run in order and stop at the first that leaves the page; history
 * drops superseded snapshots and old screenshots from each request; the run ends once a report
 * passes the finish check or its turns or time are used; the last turn may only report; a tool refused
 * twice in a row for the same input is not run in the next turn; and a model that stops without
 * reporting is reminded once. The tools stay declared throughout: pi announces a change of tools
 * in the transcript, which would also break the provider's prompt cache, so what a turn may not
 * run is said in that request alone and refused in `beforeToolCall`.
 */
import type {
  AgentMessage,
  AgentTool,
  AgentTurnContext,
  AgentTurnDecision,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import {
  BROWSER_VARIABLE_NAME,
  type BrowserCapability,
  type BrowserVariables,
} from "@quietlabs/browser-contract";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { PageChecks } from "../page-checks";
import { newestPageHistory, requestHistory } from "./history";
import {
  PageSession,
  type Approved,
  type BrowserAgentAccess,
  type BrowserAgentTracer,
  type KeptStep,
  type PageOpen,
  type Report,
} from "./page-session";
import type { ToolMode } from "./program";
import { PageProgress } from "./progress";
import { REPORT_TOOL, systemPrompt } from "./prompt";
import { agentTools, TurnGuard, type BrowserAgentEvent, type PageToolDetails } from "./tools";

/** The research role's turns: what Quiet gives a browsing helper. */
export const DEFAULT_MAX_STEPS = 40;

/**
 * An owner's value the agent types by name, such as a phone number. The model reads the name and
 * `description` only; the value goes to the browser through the capability's trusted
 * `setVariables`, which types it in place of `%name%`. `origins` are the only sites it may be
 * typed into.
 */
export type BrowserAgentVariable = { value: string; description: string; origins?: string[] };

export type BrowserToolkitOptions = {
  browser: BrowserCapability;
  /** Structured page_run and report by default. Use mixed for individual tools. */
  toolMode?: ToolMode;
  /** Remove empty layout wrappers in model-facing snapshots. */
  leanObservations?: boolean;
  /** Coalesce standalone form edits whose intermediate results are unused. */
  batchForms?: boolean;
  /** Bound retries of ineffective visual actions in a new public session. */
  visualRecovery?: boolean;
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
  /** Answers the step and finish checks. */
  checks: PageChecks;
  /** Owner access only, and required there: approves a kept step, or throws to refuse it. */
  approveStep?(step: KeptStep, signal: AbortSignal): Promise<Approved>;
  /** The owner's rules before a page opens by URL; throws when one stops it. */
  checkOpen?(open: PageOpen, signal: AbortSignal): Promise<Approved>;
  tracer?: BrowserAgentTracer;
  /** A caller's own instructions, such as a role's, after the agent's. */
  instructions?: string;
  /** The owner's values the agent types by name, never seeing them; keyed by name. */
  variables?: Record<string, BrowserAgentVariable>;
  onEvent?(event: BrowserAgentEvent): void;
};

export type BrowserToolkit = {
  /** A host may start the first complete call while the response is still streaming. */
  stream: {
    delta(call: ToolCall, chunk: string, signal: AbortSignal): void;
    start(call: ToolCall, signal: AbortSignal): void;
    end(message: AssistantMessage): void;
    cancel(): void;
  };
  /** The page tools and `report`. */
  tools: AgentTool<object, PageToolDetails>[];
  /** The agent's instructions, the caller's own after them. */
  systemPrompt: string;
  maxSteps: number;
  /** The first message of a new conversation: the task, and the page it starts on if any. */
  opening(signal: AbortSignal): Promise<string>;
  /** A page read outside the browser, such as by a web_extract tool, which evidence may quote. */
  extracted(url: string, content: string): void;
  /** The tab and page the agent is in. */
  binding(): Promise<{ tab: string; url?: string } | undefined>;
  /**
   * Begins a run: its turns are counted from 0 and it has delivered nothing yet. `finalAt` is the
   * time (as `Date.now()`) from which a request is the final turn, whatever turns remain.
   */
  startRun(options?: { finalAt?: number }): void;
  /**
   * After a request overflowed the model's context window: every later request carries only the
   * newest page. False when they already did, so there is nothing left to cut.
   */
  compact(): boolean;
  /** For pi's `transformContext`: the request's history, and the final turn's notice. */
  transformContext(messages: AgentMessage[]): Promise<AgentMessage[]>;
  /** For pi's `beforeToolCall`: refuses what the final turn or a cooling tool may not run. */
  beforeToolCall(context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined>;
  /** For pi's `finishTurn`: counts the turn, and ends the run on a delivered report or the limit. */
  finishTurn(turn: AgentTurnContext): AgentTurnDecision | undefined;
  /**
   * After `finishTurn`, the reminder to send as a follow-up when the model stopped without
   * reporting while turns remain; once a run.
   */
  reminder(turn: AgentTurnContext): string | undefined;
  /** Whether the request being made is the run's final turn, which may only report. */
  readonly finalTurn: boolean;
  /** The run so far. */
  readonly steps: number;
  readonly delivered: Report | undefined;
  readonly attempted: Report | undefined;
  /** The model's latest text outside tool calls. */
  readonly lastText: string;
};

/** Said once when a run's model stops without reporting while turns remain. */
const REPORT_REMINDER = `You stopped without calling ${REPORT_TOOL}, and a plain answer is never seen. If the task is finished, call ${REPORT_TOOL} now with your answer and the refs that support it; otherwise carry on and report when you are done or cannot go on.`;

const FINAL_TURN = `This is your final turn. Call ${REPORT_TOOL} now with what you found so far, including partial findings and anything that stopped you.`;

const textOf = (message: AgentTurnContext["message"]) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();

export function browserToolkit(options: BrowserToolkitOptions): BrowserToolkit {
  if (options.access === "owner" && !options.approveStep)
    throw new Error("An agent with owner access needs approveStep to approve kept steps.");
  if (options.access === "public" && options.approveStep)
    throw new Error("A public agent takes no kept steps, so it has nothing to approve.");
  const variables = Object.entries(options.variables ?? {});
  for (const [name, { value, origins }] of variables) {
    if (!BROWSER_VARIABLE_NAME.test(name))
      throw new Error(
        `Variable name ${JSON.stringify(name)} must be a letter then letters, digits or _.`,
      );
    if (value.length < 4)
      throw new Error(`Variable ${name} needs a value of at least 4 characters.`);
    // A public agent works on sites the owner never chose, so a value goes only where they said.
    if (options.access === "public" && !origins?.length)
      throw new Error(`A public agent's variable ${name} needs the origins it may be typed on.`);
  }
  if (variables.length && !options.browser.setVariables)
    throw new Error("Variables need a browser capability with setVariables to receive them.");
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const page = new PageSession(
    options.browser,
    {
      task: options.task,
      leanObservations: options.leanObservations,
      visualRecovery: options.visualRecovery,
      workflow: options.toolMode === "workflow",
      access: options.access,
      ...(options.assigned === undefined ? {} : { assigned: options.assigned }),
      ...(options.ownerRequest === undefined ? {} : { ownerRequest: options.ownerRequest }),
      ...(options.start ? { start: options.start } : {}),
    },
    {
      checks: () => options.checks,
      ...(options.tracer ? { tracer: options.tracer } : {}),
      ...(options.approveStep ? { approveStep: options.approveStep } : {}),
      ...(options.checkOpen ? { checkOpen: options.checkOpen } : {}),
    },
  );
  const guard = new TurnGuard();
  let steps = 0;
  let delivered: Report | undefined;
  let attempted: Report | undefined;
  let lastText = "";
  let reminded = false;
  /** The last refused call and how many times in a row it was refused. */
  let refused: { key: string; tool: string; count: number } | undefined;
  // Keep alternative programs available when page_run is the only browser tool.
  let coolingNext: { tool: string; key?: string } | undefined;
  let progress = new PageProgress();
  let cooling: typeof coolingNext;
  let finalAt: number | undefined;
  /** Whether requests carry only the newest page, for the agent's life: its history only grows. */
  let compacted = false;
  const late = () => finalAt !== undefined && Date.now() >= finalAt;
  /** The final turn as turns decide it: the last one, or every one once recovery is exhausted. */
  const finalByTurns = () => steps >= maxSteps - 1 || page.recovery?.exhausted === true;
  const finalTurn = () => finalByTurns() || late();
  /** Whether the request being made is the final turn, as its notice said. */
  let final = false;

  const streamed = agentTools({
    toolMode: options.toolMode,
    batchForms: options.batchForms ?? options.toolMode === undefined,
    page,
    guard,
    finalTurn: () => maxSteps - steps <= 3 || finalTurn(),
    turnNotice: () =>
      steps + 1 >= Math.ceil(maxSteps * 0.75) ? `Turn ${steps + 1} of ${maxSteps}` : undefined,
    deliver: (report) => {
      delivered = report;
    },
    attempted: (report) => {
      attempted = report;
    },
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });

  function blocked(toolCall: ToolCall): BeforeToolCallResult | undefined {
    if (toolCall.name === REPORT_TOOL) return undefined;
    // Recovery can run out during a turn; the clock decides only at the turn's request.
    if (final || finalByTurns()) return { block: true, reason: `Not run: ${FINAL_TURN}` };
    if (
      toolCall.name === cooling?.tool &&
      (!cooling.key || cooling.key === JSON.stringify([toolCall.name, toolCall.arguments]))
    )
      return {
        block: true,
        reason: `Not run: ${toolCall.name} was refused twice in a row for the same input. Try another way.`,
      };
    return undefined;
  }

  return {
    tools: streamed.tools,
    stream: {
      delta(call, chunk, signal) {
        if (!blocked(call)) streamed.delta(call, chunk, signal);
      },
      start(call, signal) {
        if (!blocked(call)) streamed.start(call, signal);
      },
      end: streamed.end,
      cancel: streamed.cancel,
    },
    systemPrompt: systemPrompt({
      toolMode: options.toolMode,
      access: options.access,
      maxSteps,
      ...(options.instructions ? { instructions: options.instructions } : {}),
      ...(variables.length
        ? {
            variables: Object.fromEntries(
              variables.map(([name, { description }]) => [name, description]),
            ),
          }
        : {}),
    }),
    maxSteps,
    async opening(signal) {
      // The browser holds the values before any page is opened or read.
      if (variables.length) {
        const values: BrowserVariables = {};
        for (const [name, { value, origins }] of variables)
          values[name] = { value, ...(origins ? { origins } : {}) };
        await options.browser.setVariables!(values, signal);
      }
      const opening = await page.opening(signal);
      return opening ? `${options.task}\n\n${opening}` : options.task;
    },
    extracted(url, content) {
      streamed.cancel();
      page.extracted(url, content);
    },
    binding: () => page.binding(),
    startRun(options = {}) {
      steps = 0;
      page.resetRecovery();
      finalAt = options.finalAt;
      final = false;
      delivered = undefined;
      attempted = undefined;
      lastText = "";
      reminded = false;
      progress = new PageProgress();
      refused = undefined;
      coolingNext = undefined;
    },
    compact() {
      if (compacted) return false;
      compacted = true;
      return true;
    },
    async transformContext(messages) {
      // A request begins a turn: its calls are chosen against the page the last turn left.
      streamed.cancel();
      guard.begin();
      cooling = coolingNext;
      coolingNext = undefined;
      final = finalTurn();
      // Said for this request only, so the history and the declared tools stay as they were.
      const notice = final
        ? FINAL_TURN
        : cooling
          ? cooling.key
            ? "That page_run input was refused twice. Use a different program to inspect the page or try another approach."
            : `${cooling.tool} is not available this turn: it was refused twice in a row for the same input. Try another way.`
          : (page.recovery?.notice ?? progress.notice);
      const history = compacted ? newestPageHistory(messages) : requestHistory(messages);
      return notice
        ? [...history, { role: "user", content: notice, timestamp: Date.now() }]
        : history;
    },
    async beforeToolCall({ toolCall }) {
      const refusal = blocked(toolCall);
      if (refusal) streamed.cancel();
      return refusal;
    },
    finishTurn(turn) {
      streamed.cancel();
      if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted")
        return undefined;
      const calls = new Map(
        turn.message.content.flatMap((part) =>
          part.type === "toolCall" ? [[part.id, part.arguments] as const] : [],
        ),
      );
      for (const result of turn.toolResults) {
        const details = result.details as Partial<PageToolDetails> | undefined;
        progress.observe(result, calls.get(result.toolCallId));
        if (details?.ok === false) {
          const key = JSON.stringify([result.toolName, calls.get(result.toolCallId)]);
          refused = {
            key,
            tool: result.toolName,
            count: refused?.key === key ? refused.count + 1 : 1,
          };
        } else refused = undefined;
      }
      if (refused && refused.count >= 2) {
        coolingNext = {
          tool: refused.tool,
          ...(refused.tool === "page_run" ? { key: refused.key } : {}),
        };
        refused = undefined;
      }
      const text = textOf(turn.message);
      if (text) lastText = text;
      steps++;
      // A final turn the clock gave ends the run; one recovery gave repeats until the turns run out.
      return delivered || steps >= maxSteps || (final && late()) ? { action: "end" } : undefined;
    },
    reminder(turn) {
      if (
        delivered ||
        reminded ||
        steps >= maxSteps ||
        turn.message.stopReason !== "stop" ||
        turn.toolResults.length
      )
        return undefined;
      reminded = true;
      return REPORT_REMINDER;
    },
    get finalTurn() {
      return final;
    },
    get steps() {
      return steps;
    },
    get delivered() {
      return delivered;
    },
    get attempted() {
      return attempted;
    },
    get lastText() {
      return lastText;
    },
  };
}
