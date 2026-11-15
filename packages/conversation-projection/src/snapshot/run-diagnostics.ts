import type { QuietClientRun } from "@quietlabs/contract";

/**
 * One model call's tokens. `input` counts every prompt token, so it is the context the call
 * sent; `cached` is the part of it the provider read from its cache.
 */
export type ModelCallTokens = {
  input: number;
  cached: number;
  output: number;
  /**
   * Set when the call did not answer the run: it summarized earlier turns to fit the context
   * window, or checked a browser step or report.
   */
  purpose?: NonNullable<ModelCall["purpose"]>;
};

/** What Developer options show about a thread's latest run. */
export type RunDiagnostics = Pick<
  QuietClientRun,
  "id" | "status" | "stopReason" | "counts" | "context" | "modelFallback" | "delivery"
> & {
  /** Each model call of the run's latest launch, in order; null when its provider reported no usage. */
  modelCalls?: (ModelCallTokens | null)[];
  /** The model and reasoning level the run's latest launch actually used. */
  configuration?: { model: string; reasoning: string };
};

type ModelCall = NonNullable<QuietClientRun["modelCalls"]>[number];

const STOP_REASONS = {
  final: "Answered",
  "denial-streak": "Too many denied turns in a row",
  "denied-message": "A message was not approved",
  "waiting-input": "Waiting for your answer",
  "approval-expired": "An approval expired",
  "provider-failure": "The model provider failed",
  "usage-limit": "Model usage limit reached",
  "empty-turn": "The model gave no reply",
  "tool-loop": "Repeated tool calls made no progress",
  "inactivity-timeout": "The run stopped responding",
  cancelled: "Cancelled",
  "recovery-exhausted": "Quiet restarted too often",
  error: "Failed",
  unknown: "Stopped",
} satisfies Record<NonNullable<RunDiagnostics["stopReason"]>, string>;

export function modelCallTokens({ usage, purpose }: ModelCall): ModelCallTokens | null {
  if (!usage) return null;
  return {
    input: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    cached: usage.cacheReadTokens,
    output: usage.outputTokens,
    ...(purpose && { purpose }),
  };
}

/** The run's token usage over the calls whose provider reported it. */
export function runTokenTotals(calls: readonly (ModelCallTokens | null)[]) {
  const totals = { input: 0, cached: 0, output: 0, unreported: 0 };
  for (const call of calls) {
    if (!call) {
      totals.unreported += 1;
      continue;
    }
    totals.input += call.input;
    totals.cached += call.cached;
    totals.output += call.output;
  }
  return totals;
}

export function runDiagnostics(run: QuietClientRun): RunDiagnostics {
  const diagnostics: RunDiagnostics = { id: run.id, status: run.status };
  if (run.stopReason) diagnostics.stopReason = run.stopReason;
  if (run.counts) diagnostics.counts = run.counts;
  if (run.context) diagnostics.context = run.context;
  if (run.modelFallback) diagnostics.modelFallback = run.modelFallback;
  if (run.delivery) diagnostics.delivery = run.delivery;
  if (run.modelCalls?.length) diagnostics.modelCalls = run.modelCalls.map(modelCallTokens);
  if (run.configuration)
    diagnostics.configuration = {
      model: run.configuration.model,
      reasoning: run.configuration.reasoning,
    };
  return diagnostics;
}

/** One line per fact about the run, for Developer options; counts that are zero are left out. */
export function runDiagnosticsLines(run: RunDiagnostics): string[] {
  const lines = [
    `Stopped: ${run.stopReason ? `${STOP_REASONS[run.stopReason]} (${run.stopReason})` : run.status}`,
  ];
  if (run.configuration)
    lines.push(
      `Ran on: ${run.configuration.model}, reasoning ${run.configuration.reasoning === "off" ? "none" : run.configuration.reasoning}`,
    );
  if (run.delivery === "delivered") lines.push("Delivery: sent you a message");
  if (run.delivery === "silent") lines.push("Delivery: nothing sent");
  if (run.modelFallback)
    lines.push(`Model fallback: ${run.modelFallback.from} to ${run.modelFallback.to}`);
  const counts = run.counts;
  if (counts) {
    if (counts.reviewerDenials) lines.push(`Reviewer denials: ${counts.reviewerDenials}`);
    const fallbacks = Object.entries(counts.reviewerFallbacks);
    if (fallbacks.length)
      lines.push(
        `Reviewer failures: ${fallbacks.map(([cause, count]) => `${cause} ${count}`).join(", ")}`,
      );
    if (counts.continuationNudges) lines.push(`Continue nudges: ${counts.continuationNudges}`);
    if (counts.modelRetries) lines.push(`Model retries: ${counts.modelRetries}`);
  }
  return [...lines, ...runUsageLines(run)];
}

/** How many tokens the run used and how full its context got, for Developer options. */
function runUsageLines({ modelCalls = [], context }: RunDiagnostics): string[] {
  const lines: string[] = [];
  if (modelCalls.length) {
    const totals = runTokenTotals(modelCalls);
    const unreported = totals.unreported ? `, ${totals.unreported} without usage` : "";
    lines.push(
      `Tokens: ${tokens(totals)} over ${plural(modelCalls.length, "model call")}${unreported}`,
    );
  }
  // A summary call reads the turns it replaces and a page check sends only the page, so the
  // context is what the latest answer sent.
  const last = [...modelCalls].reverse().find((call) => call !== null && !call.purpose);
  if (last)
    lines.push(
      context?.contextWindow
        ? `Context: ${count(last.input)} of ${count(context.contextWindow)} tokens (${percent(last.input, context.contextWindow)})`
        : `Context: ${count(last.input)} tokens`,
    );
  if (context?.compactions !== undefined)
    lines.push(`Compactions: ${context.compactions || "none"}`);
  if (context?.droppedToolHistoryCharacters !== undefined)
    lines.push(
      `Past tool results dropped: ${context.droppedToolHistoryCharacters ? `${count(context.droppedToolHistoryCharacters)} characters` : "none"}`,
    );
  modelCalls.forEach((call, index) =>
    lines.push(
      `Call ${index + 1}${call?.purpose ? ` (${PURPOSES[call.purpose]})` : ""}: ${call ? tokens(call) : "usage not reported"}`,
    ),
  );
  return lines;
}

const PURPOSES = {
  compaction: "compaction",
  "page-check": "page check",
  unknown: "not an answer",
} satisfies Record<NonNullable<ModelCallTokens["purpose"]>, string>;

function tokens({ input, cached, output }: ModelCallTokens) {
  return `${count(input)} in (${count(cached)} cached), ${count(output)} out`;
}

/** An integer with thousands separators, without relying on Intl in every client runtime. */
function count(value: number) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

function percent(part: number, whole: number) {
  const value = (part / whole) * 100;
  return value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
}

function plural(value: number, noun: string) {
  return `${count(value)} ${noun}${value === 1 ? "" : "s"}`;
}
