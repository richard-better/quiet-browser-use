/**
 * The agent's tools as pi tools: Quiet's page tools (`pageTools` in the runtime's
 * `features/browser/page-tools.ts`), the screenshot, point and dialog tools the benchmark showed
 * missing, and `report`, Quiet's `thread_report` for a browsing agent.
 *
 * Every one is `sequential`, so pi runs a turn's calls one at a time in the order the model made
 * them. Once a call fails, opens another page or a dialog, or switches tab, the turn's later page
 * calls and its report are refused: they were chosen against a page that is gone, and the model
 * sees the new one first. The benchmark's tool loop measured this guard; Quiet's engine ran a
 * turn's calls together.
 */
import { isDeepStrictEqual } from "node:util";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { validateToolCall, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import { browserWaitFields, SNAPSHOT_REF, type BrowserDetails } from "@quietlabs/browser-contract";
import { browserAction, type ActResult, type BatchStep, type BrowserAction } from "../actions";
import { snapshotRef } from "../page";
import type { PageSession, Report } from "./page-session";
import { program, queries, runPage } from "./page-run";
import {
  executeProgram,
  firstProgramAction,
  jsProgram,
  jsonProgram,
  type ToolMode,
} from "./program";
import { REPORT_TOOL } from "./prompt";
import { FirstAction, StreamedCall } from "./streamed-call";

/**
 * Something the agent did, as a caller's trace records it. `ms` is wall time: a tool's from its
 * call to its result, checks included; a model call's from the message before it (the prompt or
 * the turn's tool results) to its last token.
 */
export type BrowserAgentEvent =
  | {
      type: "tool";
      tool: string;
      input: unknown;
      output: string;
      ok: boolean;
      url?: string;
      ms: number;
    }
  | { type: "stream"; tool: string; leadMs: number }
  | { type: "report"; input: Report; outcome: "delivered" | "sent-back"; message?: string }
  | {
      type: "model";
      ms: number;
      usage: { input: number; cached: number; output: number };
      stopReason: string;
    };

/** Whether a turn's later page calls may still run. */
export class TurnGuard {
  private changed = false;

  /** A new model turn: its calls are chosen against the page the previous turn left. */
  begin() {
    this.changed = false;
  }

  get stopped() {
    return this.changed;
  }

  stop() {
    this.changed = true;
  }
}

/** What a page tool's result records beside the text the model reads. */
export type PageToolDetails = {
  ok: boolean;
  url?: string;
  observation?: "find" | "read" | { x: number; y: number };
};

/**
 * The longest one page_wait waits. A wait that runs out is the agent's to try again or give up on;
 * one asked for 20 s held a SmartAsset run that long for a disabled button that never went away
 * (batch 2026-12-09T19-25-22.542Z).
 */
const MAX_WAIT_MILLISECONDS = 10_000;

const REFUSED_AFTER_CHANGE =
  "Not run: an earlier call in this turn failed or changed the page, so this call was chosen against a page that is gone. Look at the result above, then act on the page as it is now.";

/**
 * An address without its query and fragment. A page that rewrites only these, as Google Flights
 * does on each change to its search form, is the same page and keeps its refs; a batch went on
 * stopping there and took another turn (batch 2026-12-08T22-03-20.130Z).
 */
function withoutQuery(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/** An action's type in page_act, or the name of a tool for it, which models often reach for. */
const batchType = <Type extends string>(type: Type) => z.enum([type, `page_${type}`]);

/**
 * An element a page_act action works on: by its ref, or by its name (and role) when an earlier
 * action of the same call reveals it, which `resolveNamed` finds when the action runs.
 */
const element = {
  ref: snapshotRef.optional(),
  name: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  /** A named action whose element is not on the page is skipped rather than failing the call. */
  optional: z.boolean().optional(),
};

/** The actions of one page_act call: no navigation, 12 at most. */
const batchAction = z.discriminatedUnion("type", [
  z.object({
    type: batchType("click"),
    ...element,
    holdMs: z.number().int().min(1).max(15_000).optional(),
  }),
  z.object({
    type: batchType("type"),
    ...element,
    text: z.string(),
    submit: z.boolean().optional(),
  }),
  z.object({ type: batchType("select"), ...element, values: z.array(z.string()).min(1) }),
  z.object({ type: batchType("check"), ...element, checked: z.boolean() }),
  z.object({ type: batchType("hover"), ...element }),
  z.object({ type: batchType("drag"), ...element, to: snapshotRef }),
  z.object({ type: batchType("press"), key: z.string() }),
]);
type BatchAction = z.infer<typeof batchAction>;

const reportInput = z.object({
  status: z.enum(["done", "blocked", "needs_decision", "needs_owner"]),
  answer: z.string().min(1).max(20_000),
  evidenceRefs: z
    .array(snapshotRef)
    .max(20)
    .describe(
      "Up to 20 bare observed element refs, such as k3:e12. Cite focused rows, headings or fields supporting every requested constraint and numerical claim. Use [] when there is no observed evidence. Their observed text and source URL are copied for you. No prose, quotes or brackets; do not repeat evidence in the answer.",
    ),
  evidence: z
    .array(z.string().min(1).max(2_000))
    .max(20)
    .optional()
    .describe(
      "Lines copied exactly from pages you read outside the browser, at most 20. Cite browser page lines with evidenceRefs instead.",
    ),
});

const finishInput = z
  .object({
    whenShown: z.string().trim().min(1).max(300),
    answer: reportInput.shape.answer,
    evidenceRefs: z.array(snapshotRef).max(19).optional(),
  })
  .optional();

/** What a page tool's step or the report hands back: the model's text and whether it worked. */
export type Outcome = PageToolDetails & {
  canFinish?: boolean;
  explicitRead?: boolean;
  text: string;
  image?: { mediaType: string; data: string };
};

function toolResult({
  text,
  ok,
  url,
  image,
  observation,
}: Outcome): AgentToolResult<PageToolDetails> {
  return {
    content: [
      { type: "text", text },
      ...(image ? [{ type: "image" as const, mimeType: image.mediaType, data: image.data }] : []),
    ],
    details: { ok, ...(url ? { url } : {}), ...(observation ? { observation } : {}) },
  };
}

/** The JSON Schema a provider is given for a tool's input, from the schema that validates it. */
function parameters(schema: z.ZodType) {
  const { $schema: _schema, ...json } = z.toJSONSchema(schema, { io: "input" });
  return json;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The envelope of a batch so far: each slot takes the latest step's value, so a failed step's
 * evidence is kept and an earlier step's milestone is kept when a later step has none.
 */
function laterBrowser(earlier: BrowserDetails | undefined, later: BrowserDetails | undefined) {
  if (!later) return earlier;
  if (!earlier) return later;
  return { ...earlier, ...later };
}

export function agentTools(options: {
  page: PageSession;
  toolMode?: ToolMode;
  batchForms?: boolean;
  guard: TurnGuard;
  /** Whether the run has used its turns, so a report now is its last and is never sent back. */
  finalTurn(): boolean;
  turnNotice?(): string | undefined;
  /** A report that passed its checks; the run ends after the turn that delivered it. */
  deliver(report: Report): void;
  /** The last report the agent tried to send, delivered as blocked if the run ends without one. */
  attempted(report: Report): void;
  onEvent?(event: BrowserAgentEvent): void;
}) {
  let delivered = false;
  let pending: StreamedCall<Outcome> | undefined;
  let prefix: FirstAction | undefined;
  let preview:
    | {
        id: string;
        first: BatchAction;
        controller: AbortController;
        started: number;
        check: NonNullable<ReturnType<PageSession["startActionCheck"]>>;
      }
    | undefined;

  function checkFirst(first: BatchAction, signal: AbortSignal) {
    if (!("ref" in first) || !first.ref) return;
    const action = browserAction.safeParse({ ...first, type: first.type.replace(/^page_/, "") });
    if (action.success) return page.startActionCheck(action.data, signal);
  }
  function clearPrefix() {
    prefix = undefined;
    preview?.controller.abort();
    preview = undefined;
  }
  function cancel() {
    clearPrefix();
    pending?.cancel();
    pending = undefined;
  }
  const mode = options.toolMode ?? "json";
  function previewAction(name: string, raw: unknown) {
    return batchAction.safeParse(name === "page_run" ? firstProgramAction(raw) : raw);
  }
  function streaming(available: AgentTool<object, PageToolDetails>[]) {
    return {
      tools: available,
      cancel,
      end(message: AssistantMessage) {
        if (!pending || !pending.matches(message)) cancel();
      },
      delta(call: ToolCall, chunk: string, signal: AbortSignal) {
        if (
          pending ||
          preview ||
          guard.stopped ||
          signal.aborted ||
          (call.name !== "page_act" && !(call.name === "page_run" && mode === "json")) ||
          !available.some((tool) => tool.name === call.name)
        )
          return;
        prefix ??= new FirstAction(call.name === "page_run" ? "steps" : "actions");
        const raw = prefix.append(chunk);
        if (!raw) return;
        const first = previewAction(call.name, raw);
        if (!first.success) return;
        const controller = new AbortController();
        const started = performance.now();
        const check = checkFirst(first.data, AbortSignal.any([signal, controller.signal]));
        if (check) preview = { id: call.id, first: first.data, controller, started, check };
      },
      start(call: ToolCall, signal: AbortSignal) {
        if (preview?.id !== call.id) clearPrefix();
        if (pending || guard.stopped || signal.aborted || !page.latestSnapshot()) return;
        if (
          !(call.name === "page_run" && mode === "json") &&
          !["page_read", "page_find", "page_screenshot", "page_act", REPORT_TOOL].includes(
            call.name,
          )
        )
          return;
        const handle = handlers.get(call.name);
        if (!handle) return;
        try {
          const args = validateToolCall(available, call);
          if (preview) {
            const field = call.name === "page_run" ? "steps" : "actions";
            const first = previewAction(call.name, (args as Record<string, unknown[]>)[field]?.[0]);
            if (!first.success || !isDeepStrictEqual(first.data, preview.first)) clearPrefix();
          }
          pending = new StreamedCall(structuredClone(call), args, signal, (current, confirmed) =>
            page.tool.run({ signal: current, confirmed, firstCheck: preview?.check }, async () =>
              handle(args, call.id, current),
            ),
          );
        } catch {
          clearPrefix();
          // Pi will return its usual validation error on dispatch.
        }
      },
    };
  }
  const { page, guard } = options;

  /**
   * A tool whose input `schema` validates, run in turn order and refused after a change; what the
   * model got is recorded.
   */
  const handlers = new Map<
    string,
    (input: unknown, id: string, signal: AbortSignal) => Promise<Outcome>
  >();
  const tool = <Input extends z.ZodType>(
    name: string,
    description: string,
    schema: Input,
    work: (input: z.infer<Input>, toolCallId: string, signal: AbortSignal) => Promise<Outcome>,
  ): AgentTool<object, PageToolDetails> => {
    const handle = (input: unknown, id: string, signal: AbortSignal) =>
      work(schema.parse(input), id, signal);
    handlers.set(name, handle);
    return {
      name,
      label: name.replaceAll("_", " "),
      description,
      parameters: parameters(schema),
      executionMode: "sequential",
      async execute(toolCallId, raw, signal) {
        const early = pending;
        pending = undefined;
        if (guard.stopped) early?.cancel();
        const result = guard.stopped ? undefined : early?.take(name, toolCallId, raw);
        const started = result && early ? (preview?.started ?? early.started) : performance.now();
        if (result) preview = undefined;
        else clearPrefix();
        if (result)
          options.onEvent?.({ type: "stream", tool: name, leadMs: performance.now() - started });
        let outcome: Outcome;
        if (guard.stopped) outcome = { text: REFUSED_AFTER_CHANGE, ok: false };
        else
          try {
            const current = signal ?? new AbortController().signal;
            outcome = await (result ??
              page.tool.run({ signal: current }, handle, raw, toolCallId, current));
          } catch (error) {
            if (signal?.aborted) throw error;
            outcome = { text: `Failed: ${message(error)}`, ok: false };
          }
        const notice = options.turnNotice?.();
        if (notice) outcome = { ...outcome, text: `${outcome.text}\n\n${notice}` };
        options.onEvent?.({
          type: "tool",
          tool: name,
          input: raw,
          output: outcome.text,
          ok: outcome.ok,
          ...(outcome.url ? { url: outcome.url } : {}),
          ms: Math.round(performance.now() - started),
        });
        return toolResult(outcome);
      },
    };
  };

  /** The outcome of an action, and the guard stopped when it left the page it was chosen on. */
  const acted = (result: ActResult, before: string | undefined, switched = false): Outcome => {
    if (
      switched ||
      !result.ok ||
      result.ended ||
      result.snapshot.url !== before ||
      result.snapshot.dialog
    )
      guard.stop();
    const text = page.render(result);
    return {
      text: result.ended ? `${text}\n\n${result.ended}` : text,
      ok: result.ok,
      url: result.snapshot.url,
    };
  };

  const act = <Input extends z.ZodType>(
    name: string,
    description: string,
    schema: Input,
    toAction: (input: z.infer<Input>) => z.input<typeof browserAction>,
    /**
     * Whether the result also shows the page as an image, for work on what only a screenshot
     * shows: each click or scroll there would otherwise take a page_screenshot call of its own
     * (benchmark batch 2026-11-21T20-05-59.929Z, run 020, where those took half of 40 steps).
     */
    sees: (input: z.infer<Input>) => boolean = () => false,
  ) =>
    tool(name, description, schema, async (input, toolCallId, signal) => {
      const action: BrowserAction = browserAction.parse(toAction(input));
      const before = (await page.binding())?.url;
      const outcome = acted(
        await page.perform(toolCallId, action, signal),
        before,
        action.type === "tab",
      );
      if (!sees(input)) return outcome;
      // The page is still shown as text; an image the page cannot give leaves just that.
      const seen = await page.screenshot(signal).catch(() => undefined);
      return seen
        ? {
            ...outcome,
            text: `${outcome.text}\n\n${seen.page}`,
            image: { mediaType: seen.image.mimeType, data: seen.image.data },
          }
        : outcome;
    });

  async function submit(
    input: z.infer<typeof reportInput>,
    signal: AbortSignal,
    suggested = false,
  ): Promise<Outcome> {
    const report: Report = {
      status: input.status,
      answer: input.answer,
      evidence: [...input.evidenceRefs.map((ref) => `[ref=${ref}]`), ...(input.evidence ?? [])],
    };
    const confirmed = page.tool.getStore()?.confirmed;
    const attempted = async () => {
      if (confirmed) await confirmed();
      if (!suggested) options.attempted(report);
    };
    const [, checked] = await Promise.all([
      attempted(),
      page.checkReport(report, signal, options.finalTurn()),
    ]);
    if (suggested && "report" in checked && checked.report.status !== "done")
      return { text: checked.report.answer, ok: false };
    if ("retry" in checked) {
      options.onEvent?.({
        type: "report",
        input: report,
        outcome: "sent-back",
        message: checked.retry,
      });
      return { text: checked.retry, ok: false };
    }
    options.deliver(checked.report);
    delivered = true;
    options.onEvent?.({ type: "report", input: report, outcome: "delivered" });
    return { text: "Delivered.", ok: true };
  }

  async function finishAction(
    outcome: Outcome,
    finish: z.infer<typeof finishInput>,
    signal: AbortSignal,
    suggested = false,
  ): Promise<Outcome> {
    if (!finish || !outcome.ok || !outcome.canFinish || !page.shows(finish.whenShown))
      return outcome;
    guard.stop();
    const checked = await submit(
      {
        status: "done",
        answer: finish.answer,
        evidenceRefs: finish.evidenceRefs ?? [],
        evidence: [finish.whenShown],
      },
      signal,
      suggested,
    );
    return checked.ok
      ? checked
      : { ...outcome, ok: false, text: outcome.text + "\n" + checked.text };
  }

  const tools = [
    tool(
      "page_read",
      "Read the current page again, such as after waiting or when you lost track. A long page comes in parts, counted from 0; part reads that one. full:true reads it with every link's address, which the page leaves out where a link has a name, such as to learn the query parameters the site's links use.",
      z.object({ part: z.number().int().min(0).optional(), full: z.boolean().optional() }),
      async (input, _id, signal) => {
        const read = await page.readPage(signal, input.part, input.full);
        if (!read.ok) guard.stop();
        return read;
      },
    ),
    act(
      "page_navigate",
      "Open a URL in the current tab; the first call opens your tab when none is open yet.",
      z.object({ url: z.url() }),
      (input) => ({ type: "navigate", ...input }),
    ),
    act("page_back", "Go back to the previous page.", z.object({}), () => ({ type: "back" })),
    act(
      "page_scroll",
      "Scroll the page to load more results; with ref, scroll inside that element, such as a list marked [scrollable] that scrolls within the page. pixels sets how far (800 by default). screenshot:true also returns a screenshot of where it scrolled to, for what only a screenshot shows, which page_click_at can then click.",
      z.object({
        direction: z.enum(["down", "up"]),
        ref: snapshotRef.optional(),
        pixels: z.number().int().min(1).max(5000).optional(),
        screenshot: z.boolean().optional(),
      }),
      ({ direction, ref, pixels }) => ({ type: "scroll", direction, ref, pixels }),
      (input) => input.screenshot === true,
    ),
    act(
      "page_upload",
      "Upload a task artifact through a file input or a button that opens a file chooser; without ref, into the file chooser the page shows open.",
      z.object({ ref: snapshotRef.optional(), artifact: z.string().min(1) }),
      (input) => ({ type: "upload", ...input }),
    ),
    act(
      "page_wait",
      `Wait for text, or up to 5 texts as an array where the first shown ends the wait, such as a result and an error message (gone:true waits for all to disappear); every frame is searched. Or wait for a URL glob (urlRegex:true for regex), ref and state, or settle:true. timeoutMs bounds the wait to at most ${MAX_WAIT_MILLISECONDS} ms; wait again if the page is still working. seconds pauses briefly.`,
      z.object({
        ...browserWaitFields,
        ref: snapshotRef.optional(),
        seconds: z.number().min(0).max(10).optional(),
      }),
      ({ timeoutMs, ...input }) => ({
        type: "wait",
        ...input,
        ...(timeoutMs === undefined
          ? {}
          : { timeoutMs: Math.min(timeoutMs, MAX_WAIT_MILLISECONDS) }),
      }),
    ),
    act(
      "page_switch_tab",
      "Switch to another of your tabs by its index, such as a pop-up the page opened.",
      z.object({ index: z.number().int() }),
      (input) => ({ type: "tab", ...input }),
    ),
    act(
      "page_handoff",
      "Hand your tab to the owner when the page needs them and you cannot go on: a captcha you could not solve after a few attempts, a sign-in, a verification code. reason is shown to the owner and must describe what the page in your latest snapshot shows, such as the checkbox or form they must complete; never describe a page you have not read. The owner works in this same tab, and the call returns once they give it back: then read the page and carry on from where it stands.",
      z.object({ reason: z.string().min(1).max(1000) }),
      (input) => ({ type: "handoff", ...input }),
    ),
    act(
      "page_click_at",
      "Click a point of your newest screenshot, in its CSS pixels, for what has no ref: a canvas, an image map, a control the snapshot does not show. holdMs presses and holds up to 15000 ms, for a press-and-hold check. It returns a new screenshot of the page after the click, which the next page_click_at points into.",
      z.object({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
        holdMs: z.number().int().min(1).max(15_000).optional(),
      }),
      (input) => ({ type: "click_at", ...input }),
      () => true,
    ),
    act(
      "page_dialog",
      "Answer the native dialog (confirm or prompt) the page shows: accept or dismiss it; text answers a prompt.",
      z.object({ accept: z.boolean(), text: z.string().max(1000).optional() }),
      (input) => ({ type: "dialog", ...input }),
    ),
    tool(
      "page_screenshot",
      "See the page as an image, for what the snapshot cannot show: a canvas, a chart, an image, a layout. page_click_at clicks a point of it. labels:true numbers each control in view on the image and lists its ref.",
      z.object({ labels: z.boolean().optional() }),
      async (input, _id, signal) => {
        const { image, page: described } = await page.screenshot(signal, {
          labels: input.labels === true,
        });
        return {
          text: described,
          ok: true,
          image: { mediaType: image.mimeType, data: image.data },
        };
      },
    ),
    tool(
      "page_find",
      "Search the whole current page for text, an array of literal alternatives in one pass, or /regex/i, including parts not shown; each match comes with the element around it, such as a listing's card, under its ancestors and a table row's header row.",
      z.object({
        text: z.union([z.string().min(1), queries]),
      }),
      async (input, _id, signal) => ({ text: await page.find(input.text, signal), ok: true }),
    ),
    tool(
      "page_run",
      'Run a short program on one site using a ref or name in the first step and live names thereafter, including across same-origin navigation. Steps: {click:"Products",role?}, {drag:"Card",to:"Done",role?}, {fill:"Search",text:"tea",submit:true}, {check:"In stock",checked:true}, {select:"Sort",values:["Newest"]} for a native select, {waitFor:"Results"} or {waitFor:["Results","No matches"]} for the first visible alternative, {scrollUntil:"Reviews"}. Add ifShown:"literal text" to skip a step unless present in the current snapshot. Stops on failure or after 12 actions. extract:["Price","Rating"] returns matching evidence from the whole final page instead of the snapshot.',
      program,
      async (input, id, signal) => {
        guard.stop();
        page.resetView();
        return runPage(page, input, id, signal);
      },
    ),
    tool(
      "page_act",
      'Act on the current page: the actions run in order and one snapshot comes back at the end. Each action is one of {type:"click", ref, holdMs?} (holdMs presses and holds up to 15000 ms, for a press-and-hold check), {type:"type", ref, text, submit?} (replaces the field\'s text; submit presses Enter, which in a field that suggests as you type takes the first suggestion), {type:"select", ref, values} for a native select, {type:"check", ref, checked}, {type:"hover", ref} for a menu that opens on hover, {type:"drag", ref, to} to drag an element onto the element of to (a ref or a name), {type:"press", key} (Enter, Escape, ArrowDown) on the focused element. In place of ref, an action can name its element as {name, role?}, such as {type:"click", role:"option", name:"Newest"} or {type:"type", name:"Category", text:"Books", submit:true}: it is found when the action runs, so it can be an option, suggestion or day an earlier action of the call opens. A name must match one element, exactly or as the start of its name; optional:true skips a named action whose element is not there. A search form is one call, such as [{type:"type", name:"Start date", text:"May 3, 2028", submit:true}, {type:"click", role:"button", name:"Done", optional:true}, {type:"click", role:"button", name:"Search"}]: a date picker may need its Done button, and may not have one. Each call costs seconds: put every action you can foresee into one call, such as opening a menu and choosing from it, or a whole form\'s fields and its submit button. Stops at the first failure or when the page navigates. If only a final action remains, include finish to report after success when the resulting page shows the given literal text. Use only a known answer and observed refs.',
      z.object({
        actions: z.array(batchAction).min(1).max(12),
        finish: finishInput,
      }),
      async (input, toolCallId, signal) => {
        const confirmed = page.tool.getStore()?.confirmed;
        if (confirmed) {
          const scope = page.tool.getStore()!;
          scope.firstCheck ??= checkFirst(input.actions[0]!, signal);
          await confirmed();
        }
        const complete = async (result: ActResult): Promise<Outcome> => {
          const outcome = acted(result, before);
          if (!result.ok || result.ended || result.snapshot.dialog) return outcome;
          return finishAction(
            { ...outcome, canFinish: true },
            input.finish ?? page.suggestedFinish(result),
            signal,
            !input.finish,
          );
        };
        /** The action to run, with a named element found in the page as it is now. */
        const actionOf = async (entry: BatchAction) => {
          const { name, role, optional, ...rest } = entry as BatchAction & {
            name?: string;
            role?: string;
            optional?: boolean;
          };
          const type = entry.type.replace(/^page_/, "");
          // A drag ends on an element given by its ref or found by its name, as its start is.
          if ("to" in rest && !SNAPSHOT_REF.test(rest.to)) {
            const drop = await page.named({ name: rest.to }, false, signal);
            if ("error" in drop) return drop;
            rest.to = drop.ref;
          }
          if (type === "press" || ("ref" in rest && rest.ref))
            return browserAction.parse({ ...rest, type });
          if (!name) return { error: "Give the action a ref, or a name to find its element by." };
          const found = await page.named(
            { name, ...(role ? { role } : {}) },
            type === "type",
            signal,
          );
          if ("ref" in found) return browserAction.parse({ ...rest, type, ref: found.ref });
          return optional && found.error.startsWith("No element")
            ? { skipped: found.error }
            : found;
        };
        /** A named element that is not on the page, as a failed step on the page as it is. */
        const unfound = (error: string, status: string): Outcome => {
          guard.stop();
          const snapshot = page.latestSnapshot();
          return snapshot
            ? { text: page.render({ ok: false, snapshot }, status), ok: false, url: snapshot.url }
            : { text: `Failed: ${error}`, ok: false };
        };
        const before = (await page.binding())?.url;
        // One action reads as an action of its own: a failure on an unchanged page stays concise.
        if (input.actions.length === 1) {
          const action = await actionOf(input.actions[0]!);
          if ("error" in action) return unfound(action.error, `Failed: ${action.error}`);
          if ("skipped" in action) {
            const snapshot = page.latestSnapshot()!;
            return {
              text: `Skipped: ${action.skipped}\n\n${page.render({ ok: true, snapshot })}`,
              ok: true,
              url: snapshot.url,
            };
          }
          return complete(await page.perform(toolCallId, action, signal));
        }
        // A list a public agent may take without checks goes to the browser as one batch, which
        // finds named elements and waits for the page once, at the end: each step's own wait and
        // reading of the page took about 0.45 s (Google Flights' form, 7 steps).
        const steps: BatchStep[] | undefined = (() => {
          try {
            return input.actions.map(batchStep);
          } catch {
            return undefined;
          }
        })();
        if (steps && page.batchable(steps)) return complete(await page.performBatch(steps, signal));
        function batchStep(entry: BatchAction): BatchStep {
          const { name, role, optional, ...rest } = entry as BatchAction & {
            name?: string;
            role?: string;
            optional?: boolean;
          };
          const type = entry.type.replace(/^page_/, "");
          const action = { ...rest, type, ...(name ? { ref: "" } : {}) } as BrowserAction;
          return name
            ? {
                action,
                named: { name, ...(role ? { role } : {}), ...(optional ? { optional } : {}) },
              }
            : { action: browserAction.parse({ ...rest, type }) };
        }
        const beforeState = page.state();
        let result: ActResult | undefined;
        let startUrl: string | undefined;
        let browser: BrowserDetails | undefined;
        for (const [index, entry] of input.actions.entries()) {
          const action = await actionOf(entry);
          if ("error" in action)
            return unfound(
              action.error,
              `Failed at action ${index + 1} of ${input.actions.length}: ${action.error}`,
            );
          if ("skipped" in action) continue;
          result = await page.perform(`${toolCallId}:${index}`, action, signal);
          browser = laterBrowser(browser, result.browser);
          startUrl ??= result.snapshot.url;
          let status: string | undefined;
          if (!result.ok)
            status = `Failed at action ${index + 1} of ${input.actions.length}: ${result.message}`;
          else if (
            index < input.actions.length - 1 &&
            (result.snapshot.effect?.kind === "navigated" ||
              withoutQuery(result.snapshot.url) !== withoutQuery(startUrl))
          )
            status = `Stopped after action ${index + 1} of ${input.actions.length}: the page navigated.`;
          if (status) {
            guard.stop();
            return {
              text: page.render(result, status, beforeState),
              ok: false,
              url: result.snapshot.url,
            };
          }
        }
        if (!result) {
          const snapshot = page.latestSnapshot()!;
          return {
            text: `Skipped every action.\n\n${page.render({ ok: true, snapshot })}`,
            ok: true,
            url: snapshot.url,
          };
        }
        return complete({ ...result, browser });
      },
    ),
    tool(
      REPORT_TOOL,
      "Report your work; this is the only way it reaches whoever started you, and a plain final answer is never seen. Status: `done` with the answer, `blocked` when you cannot go on (say why), `needs_decision` when the task does not settle something (ask the question), or `needs_owner` for a step only the owner can take (sign-in, payment, or a captcha you could not solve after a few attempts). Cite observed element refs in evidenceRefs; their source text is copied for you.",
      reportInput,
      (input, _id, signal) => submit(input, signal),
    ),
  ];

  if (mode === "mixed") return streaming(tools);
  const js = mode !== "json";
  const run = tool(
    "page_run",
    mode === "path"
      ? 'Execute async JavaScript. For known menu or navigation labels, use await page.path("k3:e12","Newest") in one turn. Await operations sequentially. Return selected text or omit return for the last result.'
      : js
        ? "Execute an async JavaScript body using page. Await operations sequentially. Return selected text or omit return for the last result."
        : "Run browser steps in order. Only the last result comes back. An ifShown condition skips a step when the current snapshot lacks that text.",
    (js ? jsProgram : jsonProgram).extend({ finish: finishInput }),
    async (input, id, signal) => {
      const scope = page.tool.getStore();
      const first = "steps" in input ? input.steps[0] : undefined;
      // The capability holds observation results until dispatch. Writes and the
      // turn guard must also wait for confirmation, even for a complete program.
      const reading =
        first && !first.ifShown && ["read", "find", "extract", "screenshot"].includes(first.op);
      if (scope?.confirmed && !reading) {
        const action = previewAction("page_run", first);
        if (action.success) scope.firstCheck ??= checkFirst(action.data, signal);
        await scope.confirmed();
      }
      if (!reading) guard.stop();
      const outcome = await executeProgram(
        page,
        id,
        signal,
        (name, args, stepId) => {
          if (delivered) throw new Error("The program already delivered its report.");
          const handle = handlers.get(name);
          if (!handle || name === "page_run" || name === REPORT_TOOL)
            throw new Error("Unknown page operation.");
          return handle(args, stepId, signal);
        },
        input,
        mode,
        options.batchForms,
      );
      if (reading) {
        await scope?.confirmed?.();
        guard.stop();
      }
      if (
        outcome.ok &&
        !outcome.explicitRead &&
        !outcome.image &&
        !outcome.text.startsWith("Program output")
      )
        outcome.text = page.compact(outcome.text);
      return delivered ? outcome : finishAction(outcome, input.finish, signal);
    },
  );
  return streaming([run, tools.find((t) => t.name === REPORT_TOOL)!]);
}
