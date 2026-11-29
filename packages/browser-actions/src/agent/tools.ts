/**
 * The agent's tools as AI SDK tools: Quiet's page tools (`pageTools` in the runtime's
 * `features/browser/page-tools.ts`), the screenshot, point and dialog tools the benchmark showed
 * missing, and `report`, Quiet's `thread_report` for a browsing agent.
 *
 * Calls run one at a time in the order the model made them. Once a call fails, opens another page
 * or a dialog, or switches tab, the turn's later page calls and its report are refused: they were
 * chosen against a page that is gone, and the model sees the new one first. The benchmark's tool
 * loop measured this guard; Quiet's engine ran a turn's calls together.
 */
import type { ToolResultPart, ToolSet } from "ai";
import { z } from "zod";
import { browserWaitFields, type BrowserDetails } from "@quietlabs/browser-contract";
import { browserAction, type ActResult, type BrowserAction } from "../actions";
import { snapshotRef } from "../page";
import type { PageSession, Report } from "./page-session";
import { REPORT_TOOL } from "./prompt";

/** Something the agent did, as a caller's trace records it. */
export type BrowserAgentEvent =
  | { type: "tool"; tool: string; input: unknown; output: string; ok: boolean; url?: string }
  | { type: "report"; input: Report; outcome: "delivered" | "sent-back"; message?: string };

/** The page tools' order within one turn, and whether the turn's later calls may still run. */
export class TurnGuard {
  private queue: Promise<unknown> = Promise.resolve();
  private changed = false;

  /** A new model turn: its calls are chosen against the page the previous turn left. */
  begin() {
    this.changed = false;
  }

  /** Runs `work` after every call the turn made before it. */
  serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  get stopped() {
    return this.changed;
  }

  stop() {
    this.changed = true;
  }
}

const REFUSED_AFTER_CHANGE =
  "Not run: an earlier call in this turn failed or changed the page, so this call was chosen against a page that is gone. Look at the result above, then act on the page as it is now.";

/** An action's type in a batch, or the name of its own tool, which models often reach for. */
const batchType = <Type extends string>(type: Type) => z.enum([type, `page_${type}`]);

/** Several actions in one call; the loop's measured batch: no navigation, 12 at most. */
const batchAction = z.discriminatedUnion("type", [
  z.object({ type: batchType("click"), ref: snapshotRef }),
  z.object({
    type: batchType("type"),
    ref: snapshotRef,
    text: z.string(),
    submit: z.boolean().optional(),
  }),
  z.object({ type: batchType("select"), ref: snapshotRef, values: z.array(z.string()).min(1) }),
  z.object({ type: batchType("check"), ref: snapshotRef, checked: z.boolean() }),
  z.object({ type: batchType("press"), key: z.string() }),
]);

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

/** What a page tool's step or the report hands back: the model's text and whether it worked. */
type Outcome = {
  text: string;
  ok: boolean;
  url?: string;
  image?: { mediaType: string; data: string };
};

function modelOutput({ text, image }: Outcome): ToolResultPart["output"] {
  if (!image) return { type: "text", value: text };
  return {
    type: "content",
    value: [
      { type: "text", text },
      { type: "file", mediaType: image.mediaType, data: { type: "data", data: image.data } },
    ],
  };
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
  guard: TurnGuard;
  /** Whether the run has used its turns, so a report now is its last and is never sent back. */
  finalTurn(): boolean;
  turnNotice?(): string | undefined;
  /** A report that passed its checks; the run ends after the turn that delivered it. */
  deliver(report: Report): void;
  /** The last report the agent tried to send, delivered as blocked if the run ends without one. */
  attempted(report: Report): void;
  onEvent?(event: BrowserAgentEvent): void;
}): ToolSet {
  const { page, guard } = options;

  /** Runs a tool's work in turn, refusing it after a change, and records what the model got. */
  const step = (
    name: string,
    input: unknown,
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<Outcome>,
  ) =>
    guard.serialize(async (): Promise<Outcome> => {
      let outcome: Outcome;
      if (guard.stopped) outcome = { text: REFUSED_AFTER_CHANGE, ok: false };
      else
        try {
          outcome = await work(signal ?? new AbortController().signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          outcome = { text: `Failed: ${message(error)}`, ok: false };
        }
      const notice = options.turnNotice?.();
      if (notice) outcome = { ...outcome, text: `${outcome.text}\n\n${notice}` };
      options.onEvent?.({
        type: "tool",
        tool: name,
        input,
        output: outcome.text,
        ok: outcome.ok,
        ...(outcome.url ? { url: outcome.url } : {}),
      });
      return outcome;
    });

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
  ) => ({
    description,
    inputSchema: schema,
    toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
    execute: (
      input: z.infer<Input>,
      { toolCallId, abortSignal }: { toolCallId: string; abortSignal?: AbortSignal },
    ) =>
      step(name, input, abortSignal, async (signal) => {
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
      }),
  });

  const tools: ToolSet = {
    page_read: {
      description:
        "Read the current page again, such as after waiting or when you lost track. A long page comes in parts, counted from 0; part reads that one.",
      inputSchema: z.object({ part: z.number().int().min(0).optional() }),
      toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
      execute: (input: { part?: number }, { abortSignal }: { abortSignal?: AbortSignal }) =>
        step("page_read", input, abortSignal, async (signal) => {
          const text = await page.readPage(signal, input.part);
          return { text, ok: true };
        }),
    },
    page_navigate: act(
      "page_navigate",
      "Open a URL in the current tab; the first call opens your tab when none is open yet.",
      z.object({ url: z.url() }),
      (input) => ({ type: "navigate", ...input }),
    ),
    page_back: act("page_back", "Go back to the previous page.", z.object({}), () => ({
      type: "back",
    })),
    page_click: act(
      "page_click",
      "Click an element by its ref.",
      z.object({ ref: snapshotRef }),
      (input) => ({ type: "click", ...input }),
    ),
    page_type: act(
      "page_type",
      "Replace the text in an input by its ref. Set submit to press Enter afterwards.",
      z.object({ ref: snapshotRef, text: z.string(), submit: z.boolean().optional() }),
      (input) => ({ type: "type", submit: false, ...input }),
    ),
    page_select: act(
      "page_select",
      "Choose options in a native select element by label or value.",
      z.object({ ref: snapshotRef, values: z.array(z.string()).min(1) }),
      (input) => ({ type: "select", ...input }),
    ),
    page_check: act(
      "page_check",
      "Check or uncheck a checkbox or radio button by its ref.",
      z.object({ ref: snapshotRef, checked: z.boolean() }),
      (input) => ({ type: "check", ...input }),
    ),
    page_hover: act(
      "page_hover",
      "Hover over an element, for menus that open on hover.",
      z.object({ ref: snapshotRef }),
      (input) => ({ type: "hover", ...input }),
    ),
    page_press: act(
      "page_press",
      "Press a key, such as Enter, Escape or ArrowDown, on the focused element.",
      z.object({ key: z.string() }),
      (input) => ({ type: "press", ...input }),
    ),
    page_scroll: act(
      "page_scroll",
      "Scroll the page to load more results; with ref, scroll inside that element, such as a list that scrolls within the page. pixels sets how far (800 by default). screenshot:true also returns a screenshot of where it scrolled to, for what only a screenshot shows, which page_click_at can then click.",
      z.object({
        direction: z.enum(["down", "up"]),
        ref: snapshotRef.optional(),
        pixels: z.number().int().min(1).max(5000).optional(),
        screenshot: z.boolean().optional(),
      }),
      ({ direction, ref, pixels }) => ({ type: "scroll", direction, ref, pixels }),
      (input) => input.screenshot === true,
    ),
    page_upload: act(
      "page_upload",
      "Upload a task artifact through a file input or a button that opens a file chooser.",
      z.object({ ref: snapshotRef, artifact: z.string().min(1) }),
      (input) => ({ type: "upload", ...input }),
    ),
    page_wait: act(
      "page_wait",
      "Wait for text (gone:true for disappearance), a URL glob (urlRegex:true for regex), ref and state, or settle:true. timeoutMs bounds the wait to at most 30000 ms. seconds pauses briefly.",
      z.object({
        ...browserWaitFields,
        ref: snapshotRef.optional(),
        seconds: z.number().min(0).max(10).optional(),
      }),
      (input) => ({ type: "wait", ...input }),
    ),
    page_switch_tab: act(
      "page_switch_tab",
      "Switch to another of your tabs by its index, such as a pop-up the page opened.",
      z.object({ index: z.number().int() }),
      (input) => ({ type: "tab", ...input }),
    ),
    page_handoff: act(
      "page_handoff",
      "Hand your tab to the owner when the page needs them and you cannot go on: a captcha you could not solve after a few attempts, a sign-in, a verification code. reason is shown to the owner and must describe what the page in your latest snapshot shows, such as the checkbox or form they must complete; never describe a page you have not read. The owner works in this same tab, and the call returns once they give it back: then read the page and carry on from where it stands.",
      z.object({ reason: z.string().min(1).max(1000) }),
      (input) => ({ type: "handoff", ...input }),
    ),
    page_click_at: act(
      "page_click_at",
      "Click a point of your newest screenshot, in its CSS pixels, for what has no ref: a canvas, an image map, a control the snapshot does not show. It returns a new screenshot of the page after the click, which the next page_click_at points into.",
      z.object({ x: z.number().nonnegative(), y: z.number().nonnegative() }),
      (input) => ({ type: "click_at", ...input }),
      () => true,
    ),
    page_dialog: act(
      "page_dialog",
      "Answer the native dialog (alert, confirm or prompt) the page shows: accept or dismiss it; text answers a prompt.",
      z.object({ accept: z.boolean(), text: z.string().max(1000).optional() }),
      (input) => ({ type: "dialog", ...input }),
    ),
    page_screenshot: {
      description:
        "See the page as an image, for what the snapshot cannot show: a canvas, a chart, an image, a layout. page_click_at clicks a point of it. labels:true numbers each control in view on the image and lists its ref.",
      inputSchema: z.object({ labels: z.boolean().optional() }),
      toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
      execute: (input: { labels?: boolean }, { abortSignal }: { abortSignal?: AbortSignal }) =>
        step("page_screenshot", input, abortSignal, async (signal) => {
          const { image, page: described } = await page.screenshot(signal, {
            labels: input.labels === true,
          });
          return {
            text: described,
            ok: true,
            image: { mediaType: image.mimeType, data: image.data },
          };
        }),
    },
    page_find: {
      description:
        "Search the whole current page for text, or /regex/i, including parts not shown; each match comes with the element around it, such as a listing's card, under its ancestors and a table row's header row.",
      inputSchema: z.object({ text: z.string().min(1) }),
      toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
      execute: (input: { text: string }, { abortSignal }: { abortSignal?: AbortSignal }) =>
        step("page_find", input, abortSignal, async (signal) => ({
          text: await page.find(input.text, signal),
          ok: true,
        })),
    },
    page_batch: {
      description:
        "Run several actions on the current page in order, such as filling a form's fields and clicking its submit button, and get one snapshot at the end. Stops at the first failure or when the page navigates.",
      inputSchema: z.object({ actions: z.array(batchAction).min(1).max(12) }),
      toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
      execute: (
        input: { actions: z.infer<typeof batchAction>[] },
        { toolCallId, abortSignal }: { toolCallId: string; abortSignal?: AbortSignal },
      ) =>
        step("page_batch", input, abortSignal, async (signal) => {
          const beforeState = page.state();
          const before = (await page.binding())?.url;
          let result: ActResult | undefined;
          let startUrl: string | undefined;
          let browser: BrowserDetails | undefined;
          for (const [index, entry] of input.actions.entries()) {
            result = await page.perform(
              `${toolCallId}:${index}`,
              browserAction.parse({ ...entry, type: entry.type.replace(/^page_/, "") }),
              signal,
            );
            browser = laterBrowser(browser, result.browser);
            startUrl ??= result.snapshot.url;
            let status: string | undefined;
            if (!result.ok)
              status = `Failed at action ${index + 1} of ${input.actions.length}: ${result.message}`;
            else if (result.snapshot.url !== startUrl && index < input.actions.length - 1)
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
          return acted({ ...result!, browser }, before);
        }),
    },
    [REPORT_TOOL]: {
      description:
        "Report your work; this is the only way it reaches whoever started you, and a plain final answer is never seen. Status: `done` with the answer, `blocked` when you cannot go on (say why), `needs_decision` when the task does not settle something (ask the question), or `needs_owner` for a step only the owner can take (sign-in, payment, or a captcha you could not solve after a few attempts). Cite observed element refs in evidenceRefs; their source text is copied for you.",
      inputSchema: reportInput,
      toModelOutput: ({ output }: { output: Outcome }) => modelOutput(output),
      execute: (
        input: z.infer<typeof reportInput>,
        { abortSignal }: { abortSignal?: AbortSignal },
      ) =>
        step(REPORT_TOOL, input, abortSignal, async (signal) => {
          const report: Report = {
            status: input.status,
            answer: input.answer,
            evidence: [
              ...input.evidenceRefs.map((ref) => `[ref=${ref}]`),
              ...(input.evidence ?? []),
            ],
          };
          options.attempted(report);
          const checked = await page.checkReport(report, signal, options.finalTurn());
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
          options.onEvent?.({ type: "report", input: report, outcome: "delivered" });
          return { text: "Delivered.", ok: true };
        }),
    },
  };
  return tools;
}
