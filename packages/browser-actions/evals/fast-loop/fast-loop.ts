import type { ActResult, BrowserAction, BrowserSession, Snapshot } from "../../src/actions";
import { browserAction } from "../../src/actions";
import { elementTable, type JevPick } from "./jev-steps";

type Tokens = { input: number; output: number };
type Context = { goal: string; page: Snapshot; history: string[]; signal: AbortSignal };

export type FastBrowserTrace = {
  operation: JevPick["operation"];
  page: { url: string; text: string };
  pick?: JevPick;
  action?: BrowserAction;
  outcome: "proposed" | "executed" | "uncertain" | "rejected" | "verified";
  message?: string;
  writerUsage?: Tokens;
  verificationUsage?: Tokens;
};

export type FastBrowserResult = {
  status: "done" | "handoff" | "budget" | "cancelled" | "failed";
  reason?: string;
  answer?: string;
  page?: Snapshot;
  trace: FastBrowserTrace[];
  usage: Record<"decision" | "text" | "verification", Tokens & { calls: number }>;
  elapsedMs: number;
};

export type FastBrowserOptions = {
  goal: string;
  /** The host validates target freshness and authorizes every action here. It must honor cancellation. */
  session: Pick<BrowserSession, "snapshot"> & {
    act(action: BrowserAction, signal: AbortSignal): Promise<ActResult>;
  };
  decide(context: Context): Promise<JevPick>;
  writeText(context: Context & { pick: JevPick }): Promise<{ text: string; usage?: Tokens }>;
  /** Independent outcome verification, never the deciding model's DONE assertion. */
  verify(context: Context): Promise<{ ok: boolean; answer?: string; usage?: Tokens }>;
  signal?: AbortSignal;
  maxSteps?: number;
  maxDecisions?: number;
  maxMs?: number;
  onStep?(step: FastBrowserTrace): void;
};

const signature = (page: Snapshot) =>
  `${page.url}\n${page.text.replaceAll(/\[ref=[^\]]+\]/g, "[ref]")}`;

/** A bounded chooser loop over a host-owned browser, with no credentials or browser lifecycle. */
export async function runFastBrowserTask(options: FastBrowserOptions): Promise<FastBrowserResult> {
  const maxSteps = options.maxSteps ?? 40;
  const maxDecisions = options.maxDecisions ?? maxSteps * 2;
  const maxMs = options.maxMs ?? 120_000;
  for (const value of [maxSteps, maxDecisions, maxMs])
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error("Budgets must be positive integers.");
  const started = Date.now();
  const deadline = AbortSignal.timeout(maxMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const usage: FastBrowserResult["usage"] = {
    decision: { calls: 0, input: 0, output: 0 },
    text: { calls: 0, input: 0, output: 0 },
    verification: { calls: 0, input: 0, output: 0 },
  };
  const trace: FastBrowserTrace[] = [];
  const history: string[] = [];
  const performed = new Set<string>();
  let page: Snapshot | undefined;
  let steps = 0;
  let waits = 0;
  let unchanged = 0;
  let staleRecoveries = 0;
  const finish = (status: FastBrowserResult["status"], reason?: string, answer?: string) => ({
    status,
    reason,
    answer,
    page,
    trace,
    usage,
    elapsedMs: Date.now() - started,
  });
  const account = (kind: keyof typeof usage, tokens?: Tokens) => {
    if (tokens) {
      usage[kind].input += tokens.input;
      usage[kind].output += tokens.output;
    }
  };
  const bounded = <T>(run: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return run();
        })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  };
  const publish = (entry: FastBrowserTrace) => options.onStep?.({ ...entry });
  const context = (): Context => ({
    goal: options.goal,
    page: page!,
    history: [...history],
    signal,
  });
  try {
    page = await bounded(() => options.session.snapshot());
    while (usage.decision.calls < maxDecisions && steps < maxSteps) {
      signal.throwIfAborted();
      usage.decision.calls++;
      const pick = await bounded(() => options.decide(context()));
      account("decision", pick.usage);
      const entry: FastBrowserTrace = {
        operation: pick.operation,
        page: { url: page.url, text: page.text },
        pick,
        outcome: "proposed",
      };
      trace.push(entry);
      const reject = (reason: string) => {
        entry.outcome = "rejected";
        entry.message = reason;
        publish(entry);
        return finish("handoff", reason);
      };
      let action: BrowserAction;
      if (pick.operation === "DONE" || pick.operation === "HANDOFF") {
        // Give initial or recently changing pages a bounded chance to finish loading.
        if (waits < 2) {
          action = { type: "wait", seconds: 0.5 };
          waits++;
        } else if (pick.operation === "HANDOFF") {
          entry.outcome = "rejected";
          publish(entry);
          return finish("handoff", "The chooser could not safely advance the goal.");
        } else {
          page = await bounded(() => options.session.snapshot());
          usage.verification.calls++;
          const verified = await bounded(() => options.verify(context()));
          account("verification", verified.usage);
          entry.verificationUsage = verified.usage;
          entry.outcome = verified.ok ? "verified" : "rejected";
          publish(entry);
          if (verified.ok) return finish("done", undefined, verified.answer);
          return finish("handoff", "Independent verification rejected completion.");
        }
      } else if (pick.operation === "WAIT") {
        if (waits >= 2) return reject("The page did not progress after waiting.");
        action = { type: "wait", seconds: 0.5 };
        waits++;
      } else if (pick.operation === "SCROLL_DOWN" || pick.operation === "SCROLL_UP") {
        action = { type: "scroll", direction: pick.operation === "SCROLL_DOWN" ? "down" : "up" };
      } else if (pick.operation === "BACK") {
        action = { type: "back" };
      } else {
        const elements = elementTable(page.text, options.goal);
        const target = elements.find((element) => element.ref === pick.ref);
        if (!target || !target.operations.includes(pick.operation))
          return reject("The proposed target is not an observed compatible control.");
        if (pick.operation === "TYPE_TEXT") {
          usage.text.calls++;
          const written = await bounded(() => options.writeText({ ...context(), pick }));
          account("text", written.usage);
          entry.writerUsage = written.usage;
          // Generation may take seconds. Re-read and discard stale text decisions, preserving fresh refs.
          const fresh = await bounded(() => options.session.snapshot());
          const same = signature(page) === signature(fresh);
          page = fresh;
          if (!same) {
            entry.outcome = "rejected";
            entry.message = "The page changed while text was generated; choose again.";
            history.push(entry.message);
            publish(entry);
            continue;
          }
          const current = elementTable(page.text, options.goal)[elements.indexOf(target)];
          if (!current) return reject("The field is no longer available.");
          if (current.value === written.text)
            return reject("The chooser proposed filling a field with its existing value.");
          action = { type: "type", ref: current.ref, text: written.text, submit: false };
        } else if (pick.operation === "SELECT") {
          if (!pick.option || !target.options.includes(pick.option))
            return reject("The proposed option is not available.");
          action = { type: "select", ref: target.ref, values: [pick.option] };
        } else {
          action = { type: pick.operation === "HOVER" ? "hover" : "click", ref: target.ref };
        }
      }
      action = browserAction.parse(action);
      const before = signature(page);
      const targetPosition =
        "ref" in action
          ? elementTable(page.text, options.goal).findIndex((element) => element.ref === action.ref)
          : undefined;
      const actionKey = `${before}\n${JSON.stringify("ref" in action ? { ...action, ref: targetPosition } : action)}`;
      if (action.type !== "wait" && performed.has(actionKey))
        return reject("The same action was already attempted on this page.");
      entry.action = action;
      signal.throwIfAborted();
      steps++;
      performed.add(actionKey);
      // Record before dispatch: a thrown response can mean the mutation happened but observation failed.
      entry.outcome = "uncertain";
      let result: ActResult;
      try {
        result = await bounded(() => options.session.act(action, signal));
      } catch (error) {
        entry.message = error instanceof Error ? error.message : String(error);
        publish(entry);
        if (signal.aborted) throw error;
        return finish("handoff", "The action outcome is uncertain; it was not retried.");
      }
      const recoverable = !result.ok && result.recovery === "observe" && !result.ended;
      if (result.ok) entry.outcome = "executed";
      else entry.outcome = recoverable ? "rejected" : "uncertain";
      entry.message = result.message;
      page = result.snapshot;
      history.push(
        `${JSON.stringify(action)}: ${result.ok ? "executed" : (result.message ?? "uncertain")}`,
      );
      publish(entry);
      if (recoverable && staleRecoveries < 2) {
        staleRecoveries++;
        performed.delete(actionKey);
        history.push(
          "The host rejected a stale target before dispatch. Choose from the fresh page.",
        );
        continue;
      }
      if (result.ended || !result.ok)
        return finish("handoff", result.ended ?? result.message ?? "The action was not confirmed.");
      if (signature(page) !== before) {
        unchanged = 0;
        if (action.type !== "wait") waits = 0;
      } else if (action.type !== "wait" && ++unchanged >= 3) {
        return finish("handoff", "Actions are not changing the page.");
      }
    }
    return finish("budget", "The action or decision budget was reached.");
  } catch (error) {
    if (signal.aborted)
      return finish(
        options.signal?.aborted ? "cancelled" : "budget",
        "The task was cancelled or reached its time budget.",
      );
    return finish("failed", error instanceof Error ? error.message : String(error));
  }
}
