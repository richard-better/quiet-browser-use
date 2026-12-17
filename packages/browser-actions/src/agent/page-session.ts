/**
 * The agent's page: the tab it holds, opened on first use, the pages it has read, and the checks
 * its steps and its report go through. Moved from Quiet's runtime (`PageSession` in
 * `features/browser/page-tools.ts`) with its rules unchanged; what the runtime supplied (approval,
 * the owner's rules, the checks' model, tracing) comes in as `PageSessionHooks`.
 */
import { observedEvidence } from "./observed-evidence";
import {
  ariaElements,
  parseAriaLine,
  refOfMark,
  type AriaElement,
  type BrowserCapability,
} from "@quietlabs/browser-contract";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ActResult,
  BatchStep,
  BrowserAction,
  BrowserSession,
  Download,
  Screenshot,
  Snapshot,
} from "../actions";
import { openCapabilitySession } from "../capability-session";
import { searchRetry, searchReport, searchSubmission } from "./search-results";
import { VisualRecovery } from "./progress";
import { compactObservation, leanObservation } from "./compact";
import { resolveNamed, type NamedTarget } from "./named-target";
import { describeBrowserAction, keepsNothing, mayCommit, renderActResult, squeeze } from "../page";
import { answerValues, type FinishVerdict, type PageChecks } from "../page-checks";
import { appliesState, skipFinishCheck } from "./finish-skip";

/** At or above this, a check judges an action one the site keeps. */
export const CONSEQUENTIAL = 0.5;

/** Who the agent works for: `public` holds nothing of the owner's, `owner` may act for them. */
export type BrowserAgentAccess = "public" | "owner";

/** A step a check judged one the site would keep, as the owner is asked to approve it. */
export type KeptStep = {
  /** Unique within the agent: the tool call and the step's number. */
  id: string;
  url: string;
  title: string;
  /** The step in words, such as `click button "Place order"`. */
  action: string;
  /** The element it acts on, from the page the agent last read. */
  control?: AriaElement;
  /** The start of the page it acts on. */
  pageText: string;
};

/** A page about to open by URL: a navigate, a back, a followed link, or the start page. */
export type PageOpen = { url: string; action: string; start: boolean };

/** What a hook's approval returns: called once the approved step has run, if it needs to know. */
export type Approved = void | { finish(): void };

/** Attributes a span carries, as OpenTelemetry takes them. */
export type TraceAttributes = Record<string, string | number | boolean>;

/** The smallest tracer the agent needs; an OpenTelemetry tracer fits behind it. */
export type BrowserAgentTracer = {
  start(
    name: string,
    attributes: TraceAttributes,
  ): { attributes(values: TraceAttributes): void; end(status: "ok" | "error" | "cancelled"): void };
};

export type PageSessionHooks = {
  /** Read per check, so a caller can switch the checks' model between steps. */
  checks(): PageChecks;
  tracer?: BrowserAgentTracer;
  /**
   * Owner access: approves a step judged one the site keeps, or throws to refuse it; the error's
   * message is what the model reads.
   */
  approveStep?(step: KeptStep, signal: AbortSignal): Promise<Approved>;
  /**
   * The owner's rules before a page opens by URL; throws when a rule stops it. A page it refuses
   * stays refused for the agent's life. `start` marks the start page.
   */
  checkOpen?(open: PageOpen, signal: AbortSignal): Promise<Approved>;
};

/** The task the session's checks hold the agent to. */
export type PageSessionTask = {
  workflow?: boolean;
  leanObservations?: boolean;
  visualRecovery?: boolean;
  task: string;
  /** The task as it was delegated, when `task` narrows a request of the owner's. */
  assigned?: string;
  /** The owner's own request, which limits the answer and adds no work. */
  ownerRequest?: string;
  access: BrowserAgentAccess;
  /** Where to begin: a tab to carry on in, or a page to open. */
  start?: { tab: string } | { url: string };
};

/** A report on its way to the caller. */
export type Report = {
  status: "done" | "blocked" | "needs_decision" | "needs_owner";
  answer: string;
  /** Quotes, or `[ref=...]` marks the session resolves to the observed lines. */
  evidence?: string[];
  tab?: string;
  url?: string;
};

type Session = Awaited<ReturnType<typeof openCapabilitySession>>;

/** How many of an answer's values the finish check looks up elsewhere on the page. */
const ANSWER_MATCH_QUERIES = 6;
/** How long the finish check waits for the page to show the answer's values. */
const ANSWER_MATCH_DEADLINE_MS = 5_000;
/** The longest search the browser takes. */
const SEARCH_CHARACTERS = 1_000;
/** The page lines kept for each value looked up. */
const ANSWER_MATCH_CHARACTERS = 1_500;
/** How many lines of earlier pages the finish check gets for values the agent did not quote. */
const READ_LINE_LIMIT = 16;
/** The characters kept of each such line, with the line it sits under. */
const READ_LINE_CHARACTERS = 400;
/** How long a named element missing from an action's result is given to render. */
const NAMED_RETRY_MILLISECONDS = 300;

/**
 * The page a step opens, when it opens one: a navigate's URL, the page before for a back, or
 * the page a link sits on for a click on a link (its target is only known once it opens).
 */
/**
 * A control with no name says nothing of what it does; the lines around it in the snapshot do,
 * such as the link box an unnamed upload arrow sits beside. Without them the step check refused
 * imgur's editor's arrow as "click generic """ (live comparison 2026-11-22T12-30-30.278Z, run 001).
 */
function besideUnnamed(label: string, target: AriaElement | undefined, page: Snapshot) {
  if (!target || target.name.trim()) return label;
  const lines = page.full.split("\n");
  const at = lines.findIndex((line) => line.includes(`[ref=${target.ref}]`));
  if (at < 0) return label;
  const beside = [...lines.slice(Math.max(0, at - 3), at), ...lines.slice(at + 1, at + 4)]
    .map((line) => squeeze(line).slice(0, 200))
    .filter(Boolean);
  return beside.length ? `${label} (beside: ${beside.join(" | ")})` : label;
}

function openedUrl(
  action: BrowserAction,
  element: { role: string; name: string } | undefined,
  read: readonly { url: string }[],
): { url: string; action: string } | undefined {
  if (action.type === "navigate") return { url: action.url, action: `open ${action.url}` };
  if (action.type === "back") {
    const current = read.at(-1)?.url;
    const previous = read.findLast((page) => page.url !== current)?.url ?? "the previous page";
    return { url: previous, action: `go back to ${previous}` };
  }
  if (action.type === "click" && element?.role === "link") {
    const from = read.at(-1)?.url ?? "the current page";
    return {
      url: `${from}#link:${element.name}`,
      action: `follow the link "${element.name}" on ${from}`,
    };
  }
  return undefined;
}

/** The origin of a web page's address; none for any other address, such as about:blank. */
function webOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  // A blob or a file system entry belongs to the page that made it: its inner URL's origin.
  if (parsed.protocol === "blob:" || parsed.protocol === "filesystem:")
    return webOrigin(url.slice(parsed.protocol.length));
  return undefined;
}

/**
 * A page that shows nothing of any site: an empty page, or Chromium's own page for a load that
 * failed, which the model needs to read to know the site did not answer.
 */
const EMPTY_PAGES = new Set(["about:blank", "about:srcdoc", "chrome-error://chromewebdata/"]);

/**
 * A page the owner's rules refuse, as the model may see it: its address, never what it shows, in
 * its snapshot or in its tab's title.
 */
function withheld(page: Snapshot): Snapshot {
  const text = "[The page is not shown: the owner's rules refuse it.]";
  return {
    url: page.url,
    title: "",
    tabs: page.tabs.map((tab) => (tab.url === page.url ? { ...tab, title: "" } : tab)),
    text,
    full: text,
  };
}

/** Calls an approval hook, and keeps what it returns to call once the step has run. */
async function approved(approval: Promise<Approved>) {
  return (await approval) ?? undefined;
}

function pageState(page: Snapshot | undefined) {
  return JSON.stringify([
    page?.url,
    squeeze(page?.full ?? ""),
    page?.dialog,
    page?.tabs.find((tab) => tab.active)?.index,
  ]);
}

/**
 * The most characters of changes results list against one page snapshot before the page is sent
 * whole again, so the model never has to piece together a page from many lists.
 */
const MAX_LISTED_CHANGES = 6_000;

/** Which page a snapshot shows: its address, its part of a long page, and its document's ref tag. */
function viewOf(page: Snapshot) {
  return {
    url: page.url,
    part: /^\[Part (\d+) of the page\]/mu.exec(page.text)?.[1] ?? "0",
    document: /\[ref=([^:\]]+):/u.exec(page.text)?.[1] ?? "",
  };
}

/** Only a failed, undispatched action can move to a newly rendered copy of the same control. */
function replacement(
  before: Snapshot,
  after: Snapshot,
  action: BrowserAction,
): BrowserAction | undefined {
  if (
    !("ref" in action) ||
    !action.ref ||
    action.type === "upload" ||
    action.type === "scroll" ||
    action.type === "wait" ||
    (action.type === "type" && action.submit) ||
    after.dialog ||
    before.url !== after.url ||
    before.tabs.find((t) => t.active)?.index !== after.tabs.find((t) => t.active)?.index
  )
    return;
  const old = ariaElements(before.full);
  const target = old.find((e) => e.ref === action.ref);
  if (!target?.name.trim() || (mayCommit(action) && !keepsNothing(action, target))) return;
  const same = (e: AriaElement) => e.name === target.name && e.role === target.role;
  if (old.filter(same).length !== 1) return;
  const fresh = ariaElements(after.full);
  if (fresh.some((e) => e.ref === target.ref)) return;
  const matches = fresh.filter(same);
  const next = matches[0];
  if (
    matches.length !== 1 ||
    !next ||
    next.states.some((s) => ["disabled", "offscreen", "aria-hidden"].includes(s))
  )
    return;
  const frame = (ref: string) => /^([^:]+:(?:f\d+)?)e\d+$/u.exec(ref)?.[1];
  if (!frame(target.ref) || frame(target.ref) !== frame(next.ref)) return;
  return { ...action, ref: next.ref };
}

export class PageSession {
  private session?: Promise<Session>;
  /** Every page this agent read, newest last, to check quoted evidence against. */
  private readonly read: {
    url: string;
    text: string;
    raw: string;
    snapshot?: boolean;
    shown?: string;
  }[] = [];
  /**
   * Every control the browser has shown this agent in the page's current document, in snapshots
   * and searches, by ref: an action's result may show only what changed, and a search reaches
   * beyond the part a snapshot shows. A ref's prefix names its document, so a ref of an earlier
   * document never matches one of this. Text read any other way, such as an extracted copy, is the
   * site's and could name a control anything, so it never enters.
   */
  private known = new Map<string, AriaElement>();
  private knownDocument: string | undefined;
  /** What it did, one line a step, for the finish check. */
  private readonly steps: string[] = [];
  private finishChecks = 0;
  /** Whether any step may have set a filter, sort or choice, which only the finish check verifies. */
  private applied = false;
  private latest?: Snapshot;
  /** The address of the page the newest screenshot showed. */
  private screenshotted?: string;
  private screenshotGeneration = 0;
  recovery?: VisualRecovery;
  private pendingPoint?: Extract<BrowserAction, { type: "click_at" }>;
  /** The page it read last, in the browser or extracted, which the finish check reads. */
  private current?: Snapshot;
  private selections?: string;
  private form?: { page: Snapshot; names: string[] };
  private submitted?: { result: ActResult; names: string[] };
  private sentSelections?: string;
  /**
   * The page snapshot the model holds as its latest: its address, part and document, and how
   * many characters of changes later results listed against it instead of showing it again.
   */
  private shown?: { url: string; part: string; document: string; listed: number };
  private readonly unchangedFailures = new WeakSet<ActResult>();
  private failedCall?: { key: string; state: string; message: string };
  private readonly calls: { key: string; state: string; type: BrowserAction["type"] }[] = [];

  /** Files the browser downloaded that no result shown to the model has named yet. */
  private unnamedDownloads: Download[] = [];

  /**
   * The origins of the pages the owner's rules allowed, or the owner opened. A page an action
   * leaves on any other, by a redirect, a form, a script or a pop-up, is checked once it lands.
   */
  private readonly allowedOrigins = new Set<string>();

  /** Pages the owner's rules stopped this agent from opening, and why; they stay stopped. */
  private readonly refused = new Map<string, string>();

  constructor(
    private readonly browser: BrowserCapability,
    private readonly context: PageSessionTask,
    private readonly hooks: PageSessionHooks,
  ) {}

  // A tab survives stop/resume. Each tool's browser calls belong to that tool alone,
  // including any reads still settling after its deadline.
  readonly tool = new AsyncLocalStorage<{
    signal: AbortSignal;
    confirmed?: () => Promise<void>;
    firstCheck?: { page: Snapshot; label: string; likelihood: Promise<number> };
  }>();

  resetRecovery() {
    this.pendingPoint = undefined;
    this.recovery =
      this.context.visualRecovery && this.ownSession ? new VisualRecovery() : undefined;
  }

  private get public() {
    return this.context.access === "public";
  }

  /** Whether the owner has had the tab: a handoff may have left their sign-in in it. */
  private handedOff = false;

  /**
   * Whether the browser is provably the agent's own signed-out session: a public agent that
   * opened its tab itself and never handed it over. Only then may a step that stays in the
   * session, such as adding to a cart, go through; otherwise any step the site keeps is refused.
   */
  private get ownSession() {
    const start = this.context.start;
    return this.public && !(start && "tab" in start) && !this.handedOff;
  }

  private async check<T>(
    stage: "action" | "finish",
    checks: PageChecks,
    signal: AbortSignal,
    run: () => Promise<T>,
    reason?: string,
    outcome?: (result: T) => TraceAttributes,
  ) {
    const separator = checks.model.indexOf("/");
    const span = this.hooks.tracer?.start("browser.check", {
      stage,
      "browser.check.run_reason": reason ?? "",
      "gen_ai.provider.name": checks.model.slice(0, Math.max(separator, 0)),
      "gen_ai.request.model": checks.model.slice(separator + 1),
    });
    try {
      const result = await run();
      if (outcome) span?.attributes(outcome(result));
      span?.end(signal.aborted ? "cancelled" : "ok");
      return result;
    } catch (error) {
      span?.end(signal.aborted ? "cancelled" : "error");
      throw error;
    }
  }

  /** The tab it holds, or where it was asked to start; `url` opens a tab when neither. */
  open(signal: AbortSignal, url?: string) {
    if (!this.session) {
      const start = this.context.start;
      const tab = start && "tab" in start ? start.tab : undefined;
      const startUrl = url ?? (start && "url" in start ? start.url : undefined);
      if (!tab && !startUrl)
        throw new Error("No page is open yet: start with page_navigate and the URL to open.");
      this.session = (async () => {
        const checked = tab
          ? undefined
          : await this.checkOpen(
              { url: startUrl!, action: `open ${startUrl}`, start: url === undefined },
              signal,
            );
        try {
          const session = await openCapabilitySession({
            capability: {
              execute: async (name, input) => {
                const scope = this.tool.getStore();
                const current = scope?.signal ?? signal;
                // Let observations run early, but keep their refs and evidence out of the
                // session until dispatch. Nothing else may reach the browser early.
                if (scope?.confirmed && name !== "browser_observe") await scope.confirmed();
                current.throwIfAborted();
                const value = await this.browser.execute(name, input, current);
                if (scope?.confirmed) await scope.confirmed();
                return value;
              },
            },
            start: tab ? { tab } : { url: startUrl! },
            identity: "temporary",
          });
          const page = session.latest();
          if (page && tab) this.allow(page.url);
          // A start page the owner's rules refuse where it landed has nothing to go back to.
          if (page && !tab && !(await this.allowedLanding(page.url, signal))) {
            await session.closeTab().catch(() => {});
            throw new Error(this.refused.get(page.url));
          }
          if (page) this.saw(page);
          return session;
        } finally {
          checked?.finish();
        }
      })();
      this.session.catch(() => (this.session = undefined));
    }
    return this.session;
  }

  /**
   * The owner's rule check before a page opens by URL. A refusal or hand-off stays with the
   * agent: that page is never opened later, even through a page_read.
   */
  private async checkOpen(open: PageOpen, signal: AbortSignal) {
    const refused = this.refused.get(open.url);
    if (refused) throw new Error(refused);
    if (!this.hooks.checkOpen) return undefined;
    try {
      const approval = await approved(this.hooks.checkOpen(open, signal));
      this.allow(open.url);
      return approval;
    } catch (error) {
      if (!signal.aborted)
        this.refused.set(open.url, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  compact(text: string) {
    if (this.context.leanObservations) return leanObservation(text);
    return this.context.workflow ? compactObservation(text, this.context.task) : text;
  }

  private allow(url: string) {
    const origin = webOrigin(url);
    if (origin) this.allowedOrigins.add(origin);
  }

  /**
   * Whether the page at `url` is known to be allowed without asking: an empty page, or one on an
   * origin the owner's rules allowed, unless they refused this very page.
   */
  private knownAllowed(url: string) {
    if (this.refused.has(url)) return false;
    if (EMPTY_PAGES.has(url)) return true;
    const origin = webOrigin(url);
    return origin !== undefined && this.allowedOrigins.has(origin);
  }

  /**
   * Whether the owner's rules allow the page at `url`, where a step landed, which a redirect, a
   * form, a script or a pop-up can reach without opening it by URL. A page they refused stays
   * refused, on any origin; a page on an origin they have not allowed is checked. It fails
   * closed: a page of any other scheme is checked too, and refused when there are no rules to ask.
   */
  private async allowedLanding(url: string, signal: AbortSignal) {
    if (this.knownAllowed(url)) return true;
    if (this.refused.has(url)) return false;
    const web = webOrigin(url) !== undefined;
    if (!this.hooks.checkOpen) {
      if (web) return true;
      this.refused.set(
        url,
        `A page at ${URL.canParse(url) ? new URL(url).protocol : "this address"} is not a web page, and there are no rules of the owner's to allow it.`,
      );
      return false;
    }
    try {
      // The step that landed here has already run, so its approval is done with.
      (await this.checkOpen({ url, action: `stay on ${url}`, start: false }, signal))?.finish();
      return true;
    } catch (error) {
      signal.throwIfAborted();
      if (!this.refused.has(url))
        this.refused.set(url, error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * `result`, unless it landed on a page the owner's rules refuse: then that page is left (a
   * pop-up closed for the tab it came from, any other page gone back from), and the model reads
   * the refusal and the page it is on now, never the refused page's text. `from` is the tab the
   * step began in.
   */
  private async landed(
    session: Session,
    from: string,
    result: ActResult,
    signal: AbortSignal,
  ): Promise<ActResult> {
    const url = result.snapshot.url;
    if (await this.allowedLanding(url, signal)) return result;
    const left = await (
      session.tab() !== from
        ? session.closeTab(from)
        : session.act({ type: "back" }).then((back) => back.snapshot)
    ).catch(() => undefined);
    const back = left && this.knownAllowed(left.url) ? left : undefined;
    this.steps.push(`landed on ${url}: refused by the owner's rules`.slice(0, 240));
    return {
      ok: false,
      message:
        `Refused: the step landed on ${url}, which the owner's rules refuse, so the page is not shown: ` +
        `${this.refused.get(url)} ${back ? `It went back to ${back.url}.` : "It could not leave the page."}`,
      snapshot: back ?? withheld(left ?? result.snapshot),
    };
  }

  /** The page it starts on, for the first prompt, or undefined when there is none yet. */
  async opening(signal: AbortSignal) {
    if (!this.context.start) return undefined;
    try {
      const session = await this.open(signal);
      const page = session.latest() ?? (await session.snapshot());
      this.shown = { ...viewOf(page), listed: 0 };
      return this.compact(`The browser is open:\n${renderActResult({ ok: true, snapshot: page })}`);
    } catch (error) {
      return `The start page could not be opened: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private saw(page: Snapshot) {
    if (this.latest && this.latest.url !== page.url) {
      const fields = ariaElements(this.latest.full)
        .filter(
          (element) =>
            ["textbox", "searchbox", "combobox", "spinbutton", "slider"].includes(element.role) &&
            element.value,
        )
        .slice(0, 20)
        .map(
          (element) =>
            `- ${element.role} ${JSON.stringify(element.name.slice(0, 160))} [ref=${element.ref}]: ${JSON.stringify(element.value!.slice(0, 280))}`,
        );
      if (fields.length)
        this.selections = `Historical form selections from ${this.latest.url} (evidence refs only, not current action targets):\n${fields.join("\n")}`;
    }
    // An action's result can show a control only among what it changed.
    if (page.effect?.changed) this.remember(page.effect.changed);
    this.remember(page.text);
    if (
      this.context.visualRecovery &&
      this.ownSession &&
      (!this.latest ||
        this.latest.url !== page.url ||
        viewOf(this.latest).document !== viewOf(page).document ||
        this.latest.tabs.find((t) => t.active)?.index !== page.tabs.find((t) => t.active)?.index)
    ) {
      this.resetRecovery();
    }
    this.latest = page;
    this.current = page;
    this.read.push({ url: page.url, text: squeeze(page.full), raw: page.full, snapshot: true });
  }

  private remember(text: string) {
    for (const element of ariaElements(text)) {
      const document = element.ref.slice(0, Math.max(0, element.ref.indexOf(":")));
      if (document !== this.knownDocument) {
        this.known.clear();
        this.knownDocument = document;
      }
      this.known.set(element.ref, element);
    }
  }

  /** A page read outside the browser, such as with a web_extract tool, which evidence may quote. */
  extracted(url: string, content: string) {
    this.current = { url, title: "", tabs: [], text: content, full: content };
    this.read.push({ url, text: squeeze(content), raw: content });
    this.steps.push(`extract ${url}`.slice(0, 160));
  }

  /** The page as the agent last saw it, once it has seen one. */
  latestSnapshot() {
    return this.latest;
  }

  /**
   * The ref of the element `target` names in the page as it is now. The page an earlier action
   * left is looked at first; an element that action reveals can render a moment after its
   * result, so a page without it is read once more before giving up.
   */
  async named(target: NamedTarget, typing: boolean, signal: AbortSignal) {
    if (!this.latest) return { error: "Read the page first: there is no page to find it in." };
    const before = this.latest;
    const found = resolveNamed(before, target, typing);
    if ("ref" in found) return found;
    const session = await this.open(signal);
    await sleep(NAMED_RETRY_MILLISECONDS, undefined, { signal });
    const from = session.tab();
    const read = await this.landed(
      session,
      from,
      { ok: true, snapshot: await session.snapshot() },
      signal,
    );
    const page = read.snapshot;
    this.saw(page);
    if (!read.ok) return { error: read.message! };
    if (
      page.dialog ||
      new URL(before.url).origin !== new URL(page.url).origin ||
      before.tabs.find((t) => t.active)?.index !== page.tabs.find((t) => t.active)?.index
    ) {
      this.resetView();
      throw new Error(
        "Page changed during lookup. Read the new site, tab or dialog before continuing.",
      );
    }
    return resolveNamed(page, target, typing);
  }

  /** A program can omit intermediate snapshots, so its last diff has no visible baseline. */
  resetView() {
    this.shown = undefined;
  }

  /** The observed page at tool entry, so a batch compares against all of its actions. */
  state() {
    return pageState(this.latest);
  }

  /** Keep selected inputs available when old page snapshots leave the model's context. */
  render(result: ActResult, failure?: string, before?: string) {
    // A stale target can refer to an intermediate page the model never saw.
    if (result.recovery === "observe" && !result.ended) this.resetView();
    else if (
      this.unchangedFailures.has(result) &&
      (before === undefined || before === pageState(result.snapshot))
    )
      return `Failed: ${failure ?? result.message}`;
    if (failure) result = { ...result, ok: false, message: failure };
    // A download is named by the next result the model reads, whichever step of a call made it.
    if (this.unnamedDownloads.length)
      result = { ...result, downloads: this.unnamedDownloads.splice(0) };
    const rendered = renderActResult(result, this.listsChangesOnly(result.snapshot));
    const key = `${result.snapshot.url}\n${this.selections ?? ""}`;
    if (!this.selections || this.sentSelections === key) return rendered;
    this.sentSelections = key;
    const firstLine = rendered.indexOf("\n");
    return `${rendered.slice(0, firstLine)}\n\n${this.selections}\n\n${rendered.slice(firstLine + 1)}`;
  }

  /**
   * Whether `page` can be sent as its changes alone: the model's latest snapshot is of the same
   * part of the same document at the same address, and the action's effect lists every line it
   * changed, few enough together with those listed since that snapshot to read against it.
   * Otherwise the page is sent whole and becomes the latest. A whole part costs about 3,000 input
   * tokens a call; across 24 Online-Mind2Web tasks they were 2.0M of the 2.3M characters the page
   * tools returned (batch 2026-12-09T19-25-22.542Z), most of them a part the model had just read.
   */
  private listsChangesOnly(page: Snapshot) {
    const view = viewOf(page);
    const { effect } = page;
    const listed =
      effect?.kind === "unchanged"
        ? 0
        : effect?.kind === "changed" && effect.changed && !effect.more
          ? effect.changed.length + (effect.removed?.join("\n").length ?? 0)
          : undefined;
    const shown = this.shown;
    if (
      shown &&
      listed !== undefined &&
      !page.dialog &&
      shown.url === view.url &&
      shown.part === view.part &&
      shown.document === view.document &&
      shown.listed + listed <= MAX_LISTED_CHANGES
    ) {
      shown.listed += listed;
      return true;
    }
    this.shown = { ...view, listed: 0 };
    return false;
  }

  /** The tab it holds and the page it last read, once a tab is open. */
  async binding() {
    const session = this.session ? await this.session.catch(() => undefined) : undefined;
    return session ? { tab: session.tab(), url: this.latest?.url } : undefined;
  }

  /** The element of `ref` in `page`, or one read earlier when `page` is the latest. */
  private elementOf(page: Snapshot, ref: string): AriaElement | undefined {
    const named = (text: string) => ariaElements(text).find((candidate) => candidate.ref === ref);
    return named(page.text) ?? (page === this.latest ? this.known.get(ref) : undefined);
  }

  /**
   * The element an action works on: its ref's, or for a click at a point of the screenshot the
   * one there in the latest snapshot, so the check of the click reads what it lands on and not
   * only its coordinates.
   */
  private async targetOf(
    session: { elementAt: BrowserSession["elementAt"] },
    page: Snapshot,
    action: BrowserAction,
  ): Promise<AriaElement | undefined> {
    const elements = () => ariaElements(page.text);
    if ("ref" in action && action.ref) return this.elementOf(page, action.ref);
    if (action.type !== "click_at") return undefined;
    // It names the click for the check, which a public helper skips only when the element there
    // plainly keeps nothing and is no link (`keepsNothing`). The page may change between this
    // reading and the click, which the check, reading the same element, could not see either.
    const found = await session.elementAt(action.x, action.y).catch(() => undefined);
    return found && elements().find((candidate) => candidate.ref === found.ref);
  }

  /**
   * The element a batch step acts on as the step's checks see it: its ref's in the page now, or
   * the role and name it is to be found by (a field to type into when no role is given).
   */
  private stepElement({ action, named }: BatchStep): AriaElement | undefined {
    if (named)
      return {
        ref: "",
        role: named.role ?? (action.type === "type" ? "textbox" : ""),
        name: named.name,
        states: [],
        options: [],
      };
    const page = this.latest;
    if (!page || !("ref" in action) || !action.ref) return undefined;
    const ref = action.ref;
    return (
      ariaElements(page.text).find((candidate) => candidate.ref === ref) ?? this.known.get(ref)
    );
  }

  /**
   * Whether `steps` can go to the browser as one batch, which reads the page once at the end:
   * each is a step a public agent takes without a check, that opens no page, so no check,
   * approval or rule of the owner's falls between them.
   */
  batchable(steps: BatchStep[]) {
    if (!this.latest || !this.public || this.handedOff) return false;
    return steps.every((step) => {
      if (!["click", "hover", "type", "select", "check", "press"].includes(step.action.type))
        return false;
      if (step.action.type === "press") return step.action.key !== "Enter";
      // A batch clicks plainly; a hold goes as an action of its own.
      if (step.action.type === "click" && step.action.holdMs !== undefined) return false;
      const element = this.stepElement(step);
      if (!element || element.role === "link") return false;
      return !mayCommit(step.action) || keepsNothing(step.action, element);
    });
  }

  /**
   * `steps` with each ref after the first turned into its element's role and exact name, where
   * the page shows no other element so named: a page that redraws its form as it is filled, as
   * Google Flights does after a trip type is chosen, replaces the element a ref named, and the
   * batch failed there (fast-mode Flights batch 2026-12-09T14-23-02.613Z, run 002).
   */
  private byName(steps: BatchStep[]): BatchStep[] {
    const page = this.latest;
    if (!page) return steps;
    const elements = ariaElements(page.full);
    return steps.map((step, index) => {
      if (index === 0 || step.named || !("ref" in step.action) || !step.action.ref) return step;
      const element = this.stepElement(step);
      if (!element?.name.trim()) return step;
      const same = elements.filter(
        (candidate) => candidate.role === element.role && candidate.name === element.name,
      );
      if (same.length !== 1) return step;
      return {
        action: { ...step.action, ref: "" } as BrowserAction,
        named: { role: element.role, name: element.name, exact: true },
      };
    });
  }

  suggestedFinish(result: ActResult) {
    if (
      !this.applied ||
      !this.public ||
      this.handedOff ||
      this.finishChecks ||
      this.context.assigned
    )
      return;
    if (this.submitted?.result === result)
      return searchReport(this.context.task, result, this.submitted.names);
  }

  /** Runs `batchable` steps as one batch: no step of them needs a check or an approval. */
  async performBatch(steps: BatchStep[], signal: AbortSignal): Promise<ActResult> {
    const source = this.latest?.url;
    // Resolve refs before dispatch. A picker may split filling and submitting
    // across two calls. Carry field names only from the immediately preceding page.
    const names = steps.flatMap((step) => {
      if (step.action.type !== "type" || step.named?.optional) return [];
      const name = this.stepElement(step)?.name;
      return name ? [name] : [];
    });
    if (this.form && this.form.page === this.latest) names.push(...this.form.names);
    this.form = undefined;
    this.submitted = undefined;
    let result = await this.runBatch(steps, signal);
    if (
      !result.ok ||
      result.ended ||
      this.context.assigned ||
      !source ||
      URL.parse(source)?.origin !== URL.parse(result.snapshot.url)?.origin
    )
      return result;
    if (!searchSubmission(steps, names)) {
      if (names.length && steps.some((step) => step.action.type === "type"))
        this.form = { page: result.snapshot, names: [...new Set(names)].slice(0, 12) };
      return result;
    }
    const destination = result.snapshot.url;
    // The first refresh can itself return the same error. Recheck the new page and
    // the public action policy before each click, without replaying the search.
    for (let attempt = 1; attempt <= 3 && result.snapshot.url === destination; attempt++) {
      const ref = searchRetry(source, result);
      if (!ref) break;
      const retry: BatchStep[] = [{ action: { type: "click", ref } }];
      if (!this.batchable(retry)) break;
      signal.throwIfAborted();
      result = await this.runBatch(retry, signal);
      result.message = [`Search results reload attempt ${attempt}.`, result.message]
        .filter(Boolean)
        .join(" ");
    }
    if (result.snapshot.url === destination) this.submitted = { result, names };
    return result;
  }

  private async runBatch(steps: BatchStep[], signal: AbortSignal): Promise<ActResult> {
    const session = await this.open(signal);
    const key = JSON.stringify(steps);
    const before = this.state();
    if (this.failedCall?.key === key && this.failedCall.state === before) {
      const result: ActResult = {
        ok: false,
        snapshot: this.latest!,
        message: `Refused: this identical call already failed on the unchanged page. ${this.failedCall.message} Choose a different approach. Do not repeat these calls.`,
      };
      this.unchangedFailures.add(result);
      return result;
    }
    if (!this.applied)
      this.applied = steps.some((step) => appliesState(step.action, this.stepElement(step)?.role));
    this.recovery?.observe(undefined);
    const from = session.tab();
    const result = await this.landed(
      session,
      from,
      await session.batch(this.byName(steps)),
      signal,
    );
    this.saw(result.snapshot);
    if (result.downloads) this.unnamedDownloads.push(...result.downloads);
    for (const { action, named } of steps)
      this.steps.push(
        `${action.type} ${JSON.stringify(named ? { ...action, ref: undefined, named } : action)} -> ${result.ok ? result.snapshot.url : `failed: ${result.message}`}`.slice(
          0,
          240,
        ),
      );
    if (!result.ok && before === pageState(result.snapshot)) {
      this.unchangedFailures.add(result);
      this.failedCall = { key, state: before, message: result.message ?? "Action failed." };
    } else this.failedCall = undefined;
    return result;
  }

  /** Runs one action, checking first whether the site keeps it and stopping it if so. */
  async perform(stepId: string, action: BrowserAction, signal: AbortSignal): Promise<ActResult> {
    // Coordinates belong to an image. Refreshing a stale image can leave the text unchanged.
    const key = JSON.stringify(
      action.type === "click_at" ? [this.screenshotGeneration, action] : action,
    );
    const before = this.state();
    this.calls.push({ key, state: before, type: action.type });
    if (this.calls.length > 4) this.calls.shift();
    const [a, b, c, d] = this.calls;
    const cycle =
      this.calls.length === 4 &&
      a!.key !== b!.key &&
      a!.key === c!.key &&
      b!.key === d!.key &&
      b!.state === d!.state;
    const repeated = this.failedCall?.key === key && this.failedCall.state === before;
    if (this.latest && (cycle || repeated)) {
      const reason = cycle
        ? "Refused: A-B-A-B cycle of identical calls detected on the same page state."
        : `Refused: this identical call already failed on the unchanged page. ${this.failedCall!.message}`;
      const advice =
        cycle && a!.type === "tab" && b!.type === "tab"
          ? "Both tabs' snapshots stay in history. Read those snapshots instead of switching back and forth."
          : `Choose a different approach: ${repeated && /covered by|covering element/iu.test(this.failedCall!.message) ? "click the covering element named in the error, " : ""}press a key on the focused element, or take a screenshot then use page_click_at.`;
      const result: ActResult = {
        ok: false,
        snapshot: this.latest,
        message: `${reason} ${advice} Do not repeat these calls.`,
      };
      this.unchangedFailures.add(result);
      return result;
    }
    this.pendingPoint = undefined;
    const previousRecovery = this.recovery;
    const original = this.latest;
    let result = await this.performAction(stepId, action, signal);
    if (
      this.context.workflow &&
      this.public &&
      original &&
      !result.ok &&
      !result.ended &&
      result.recovery === "observe"
    ) {
      const retry = replacement(original, result.snapshot, action);
      if (retry) {
        signal.throwIfAborted();
        this.resetView();
        result = await this.performAction(stepId + ":refresh", retry, signal);
      }
    }
    if (!result.ok && before === pageState(result.snapshot)) {
      this.unchangedFailures.add(result);
      this.failedCall = { key, state: before, message: result.message ?? "Action failed." };
    } else this.failedCall = undefined;
    if (this.recovery && this.recovery === previousRecovery) {
      if (action.type === "click_at" && result.ok) this.pendingPoint = action;
      else this.recovery.observe(result.ok ? action : undefined);
    }
    return result;
  }

  private likelihood(page: Snapshot, label: string, signal: AbortSignal) {
    const checks = this.hooks.checks();
    return this.check("action", checks, signal, () =>
      checks.commit({
        goal: this.context.task,
        action: label,
        page,
        access: this.ownSession ? "public" : "owner",
        signal,
      }),
    ).catch(() => 1);
  }

  /** A later step must be judged on the page the previous one actually left. */
  startActionCheck(action: BrowserAction, signal: AbortSignal) {
    const page = this.latest;
    if (!page || !mayCommit(action) || !("ref" in action) || !action.ref || action.type === "drag")
      return;
    const target = this.elementOf(page, action.ref);
    if (!target || (this.public && keepsNothing(action, target))) return;
    const label = besideUnnamed(describeBrowserAction(action, target, page.dialog), target, page);
    return { page, label, likelihood: this.likelihood(page, label, signal) };
  }

  private async performAction(
    stepId: string,
    action: BrowserAction,
    signal: AbortSignal,
  ): Promise<ActResult> {
    const start = this.context.start;
    // Navigating before any tab is open opens one at that page, which is the whole step.
    const opens = !this.session && action.type === "navigate" && !(start && "tab" in start);
    const session = await this.open(signal, action.type === "navigate" ? action.url : undefined);
    if (action.type === "handoff") {
      this.handedOff = true;
      this.recovery = undefined;
    }
    if (action.type === "handoff" && !this.latest)
      throw new Error(
        "Read the page first with page_read: the owner is told what it shows, so you must have seen it.",
      );
    let pending: { finish(): void } | undefined;
    const page = this.latest;
    const target = page ? await this.targetOf(session, page, action) : undefined;
    // Opening a page by URL, going back, or following a link opens a page, so the owner's rules
    // are checked. A link click is still a click: when the page check finds the site would keep
    // it, its one approval is the full review, which reads those rules too.
    const opening = !opens && openedUrl(action, target, this.read);
    // A page the owner's rules refused stays refused, whichever approval the step would get.
    const refused = opening && this.refused.get(opening.url);
    if (refused) throw new Error(refused);
    if (page && mayCommit(action)) {
      const drop = action.type === "drag" ? this.elementOf(page, action.to) : undefined;
      const label = besideUnnamed(
        describeBrowserAction(action, target, page.dialog, drop),
        target,
        page,
      );
      const scope = this.tool.getStore();
      const early = scope?.firstCheck;
      if (scope) scope.firstCheck = undefined;
      const likely =
        this.public && keepsNothing(action, target)
          ? 0
          : await (early?.page === page && early.label === label
              ? early.likelihood
              : this.likelihood(page, label, signal));
      signal.throwIfAborted();
      if (likely >= CONSEQUENTIAL) {
        if (this.public || !this.hooks.approveStep)
          throw new Error(
            `Refused: "${label}" looks like a step the site would keep, and this agent works ` +
              "only with public information, so it cannot take such steps. Call report " +
              `with needs_owner or needs_decision, saying what the step is and that it is in tab ${session.tab()}; ` +
              "whoever started you takes it from there.",
          );
        pending = await approved(
          this.hooks.approveStep(
            {
              id: stepId,
              url: page.url,
              title: page.title,
              action: label,
              ...(target ? { control: target } : {}),
              pageText: page.text.slice(0, 4_000),
            },
            signal,
          ),
        );
      }
    }
    if (opening && !pending) pending = await this.checkOpen({ ...opening, start: false }, signal);
    try {
      signal.throwIfAborted();
      if (page && !this.applied) this.applied = appliesState(action, target?.role);
      const opened = opens ? session.latest() : undefined;
      const from = session.tab();
      let result: ActResult = opened ? { ok: true, snapshot: opened } : await session.act(action);
      // The owner moved the page during a hand-off; anywhere else, check where the step landed.
      if (action.type === "handoff") this.allow(result.snapshot.url);
      else result = await this.landed(session, from, result, signal);
      this.saw(result.snapshot);
      if (result.downloads) this.unnamedDownloads.push(...result.downloads);
      this.steps.push(
        `${action.type} ${JSON.stringify(action)} -> ${result.ok ? result.snapshot.url : `failed: ${result.message}`}`.slice(
          0,
          240,
        ),
      );
      return result;
    } finally {
      pending?.finish();
    }
  }

  /** Match only displayed names and values, never ref IDs or link metadata. */
  shows(text: string) {
    return !!this.latest && shownText(this.latest.full).toLowerCase().includes(text.toLowerCase());
  }

  async find(query: string | string[], signal: AbortSignal) {
    const text = typeof query === "string" ? query : anyOf(query);
    if (text.length > SEARCH_CHARACTERS) throw new Error("Search exceeds 1000 characters.");
    const session = await this.open(signal);
    const found = await session.find(text);
    // Search adds no-match messages and separators; only actual page blocks count as evidence.
    if (found.url)
      for (const block of found.text.split("\n---\n"))
        if (/^\s*- /.test(block)) {
          this.read.push({ url: found.url, text: squeeze(block), raw: block });
          this.remember(block);
        }
    // A hit starts with its ancestors. Revealing the first ref often scrolls to the top of
    // the entire main landmark instead of the field the agent searched for.
    const terms = (Array.isArray(query) ? query : [query]).map((term) => term.toLowerCase());
    let first: string | undefined;
    let match: string | undefined;
    for (const raw of found.text.split("\n")) {
      const line = parseAriaLine(raw);
      const ref = line?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
      if (!line || !ref) continue;
      first ??= ref;
      const label = [line.name, line.value].filter(Boolean).join(" ").toLowerCase();
      if (terms.some((term) => label.includes(term))) {
        match = ref;
        break;
      }
    }
    const ref = match ?? first;
    if (ref) await session.reveal(ref).catch(() => {});
    this.steps.push(`find ${JSON.stringify(text)}`.slice(0, 160));
    return found.text;
  }

  /** The page as it is now, or the refusal of the page a script left it on. */
  async readPage(signal: AbortSignal, part?: number, full?: boolean) {
    const session = await this.open(signal);
    const from = session.tab();
    const read = await this.landed(
      session,
      from,
      { ok: true, snapshot: await session.snapshot(part, full ? { full } : undefined) },
      signal,
    );
    const page = read.snapshot;
    this.saw(page);
    if (!read.ok) return { ok: false, text: this.render(read) };
    if (part !== undefined) {
      // Scrolling a layout wrapper can time out and leave the next input awaiting inspection.
      for (const raw of page.full.split("\n")) {
        const line = parseAriaLine(raw);
        const ref = line?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
        if (!line || !ref) continue;
        if (part === 0 && line.role === "generic" && !line.name && !line.value) break;
        await session.reveal(ref).catch(() => {});
        break;
      }
    }
    return { ok: true, text: this.render({ ok: true, snapshot: page }) };
  }

  /** An image of the tab, which `click_at` points into, and the page it shows in words. */
  async screenshot(
    signal: AbortSignal,
    options: { labels?: boolean } = {},
  ): Promise<{ image: Screenshot; page: string }> {
    const session = await this.open(signal);
    const image = await session.screenshot(options);
    const page = session.latest();
    this.screenshotGeneration++;
    if (page && page.url === this.latest?.url)
      this.recovery?.observe(this.pendingPoint, image.data);
    this.pendingPoint = undefined;
    this.steps.push("screenshot");
    if (page) this.screenshotted = page.url;
    const described = page
      ? `Screenshot of ${page.title} <${page.url}>, ${image.width}x${image.height} CSS pixels.`
      : `Screenshot, ${image.width}x${image.height} CSS pixels.`;
    const labels = image.labels?.map(
      ({ label, ref, role, name }) => `${label}: ${role} ${JSON.stringify(name)} [ref=${ref}]`,
    );
    return {
      image,
      page: labels?.length ? `${described}\nLabels:\n${labels.join("\n")}` : described,
    };
  }

  /** A model can cite an observed ref instead of regenerating its page text. */
  private evidence(line: string) {
    const ref = refOfMark(line);
    if (!ref) {
      const quote = squeeze(line);
      // A model joins neighbouring elements, respaces them and elides between them with "...":
      // each piece must still be text the same page shows, in its own words.
      const pieces = quote.split(QUOTE_ELISION).map(shownKey).filter(Boolean);
      const source = quote
        ? (this.read.findLast((page) => page.text.includes(quote)) ??
          this.read.findLast((page) => {
            page.shown ??= shownKey(shownText(page.raw));
            return pieces.length > 0 && pieces.every((piece) => page.shown!.includes(piece));
          }))
        : undefined;
      return source ? { url: source.url, quote } : undefined;
    }
    for (const page of this.read.toReversed()) {
      const lines = page.raw.split("\n");
      const at = lines.findIndex((raw) => parseAriaLine(raw)?.attrs.includes(`ref=${ref}`));
      if (at < 0) continue;
      const indent = lines[at]!.search(/\S/);
      let end = at + 1;
      while (end < lines.length && (!lines[end]!.trim() || lines[end]!.search(/\S/) > indent))
        end++;
      const quote = squeeze(lines.slice(at, end).join("\n"));
      // Reports bound each evidence item; cite a row or field instead of a whole page.
      return `${quote} (${page.url})`.length <= 2_000 ? { url: page.url, quote } : undefined;
    }
    return undefined;
  }

  /**
   * Lines of the pages this agent read that show the answer's values which neither the part of
   * the current page it last read nor its quoted evidence shows, each under the line it belongs
   * to, so a check sees what it read on an earlier page but did not quote.
   */
  private readLines(values: string[]) {
    const lines: { url: string; quote: string }[] = [];
    for (const value of values) {
      if (lines.length >= READ_LINE_LIMIT) break;
      const wanted = value.toLowerCase();
      for (const page of this.read.toReversed()) {
        const raw = page.raw.split("\n");
        const at = raw.findIndex((line) => line.toLowerCase().includes(wanted));
        if (at < 0) continue;
        const indent = raw[at]!.search(/\S/);
        const parent = raw
          .slice(0, at)
          .findLast((line) => line.trim() && line.search(/\S/) < indent);
        const quote = squeeze([parent, raw[at]].filter(Boolean).join("\n")).slice(
          0,
          READ_LINE_CHARACTERS,
        );
        if (!lines.some((line) => line.url === page.url && line.quote === quote))
          lines.push({ url: page.url, quote });
        break;
      }
    }
    return lines;
  }

  /**
   * Where the rest of the current page shows `values`, which the part the agent last read does
   * not, found as `page_find` finds them, so a check sees a result further down a list. One
   * search finds them all: each search reads the whole page, and one per value took seconds.
   */
  private async answerMatches(values: string[], page: Snapshot, signal: AbortSignal) {
    const session = this.session ? await this.session.catch(() => undefined) : undefined;
    if (!session || !values.length) return [];
    const queries: string[] = [];
    for (const value of values.slice(0, ANSWER_MATCH_QUERIES))
      if (anyOf([...queries, value]).length <= SEARCH_CHARACTERS) queries.push(value);
    signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const found = await Promise.race([
      session.find(anyOf(queries)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ANSWER_MATCH_DEADLINE_MS);
      }),
    ])
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
    if (!found || found.url !== page.url) return [];
    // Search reports no match in words, not page lines; only page lines count.
    const blocks = found.text.split("\n---\n").filter((block) => /^\s*- /u.test(block));
    return queries.flatMap((query) => {
      const text = blocks
        .filter((block) => block.toLowerCase().includes(query.toLowerCase()))
        .join("\n---\n");
      return text ? [{ query, text: text.slice(0, ANSWER_MATCH_CHARACTERS) }] : [];
    });
  }

  /**
   * Scrolls the first cited line of the page in the tab into view, so the screen shows what the
   * answer rests on: to the finish check's screenshot, to the person watching, and to a judge that
   * reads only screenshots. WebJudge failed every Recreation.gov run of live check
   * 2026-11-22T17-31-09.745Z for horseback riding "not visible" on screen, where the agent had read
   * it from the page's text below the fold.
   */
  /** Scrolls the first cited line that can be into view; the page after it, to record later. */
  private async revealEvidence(evidence: readonly string[]) {
    const page = this.latest;
    if (!page || !this.session) return undefined;
    const session = await this.session.catch(() => undefined);
    if (!session) return undefined;
    // Each reveal is a browser round trip; the first line that scrolls into view is the one shown.
    for (const line of evidence) {
      const ref = refOfMark(line);
      if (ref && (await session.reveal(ref).catch(() => false))) break;
    }
    const latest = session.latest();
    return latest && latest !== page ? latest : undefined;
  }

  /** The quoted lines of `evidence` that no page this agent read shows; refs are not quotes. */
  unshownQuotes(evidence: readonly string[]) {
    return evidence.filter(
      (line) => !/^\[ref=[^\]]+\]$/u.test(line.trim()) && !this.evidence(line),
    );
  }

  /**
   * A report on its way to the caller. Its evidence keeps only lines the pages this agent read
   * really show, with the page each came from. A `done` must pass a completion check; one retry
   * is allowed before the findings reach the caller as `blocked`, labelled as supported but
   * unfinished when the pages support them, and as unverified otherwise. It carries the tab the
   * agent left off in. `final`: the agent has used its turns, so the report is never sent back.
   */
  async checkReport(
    report: Report,
    signal: AbortSignal,
    final = false,
  ): Promise<{ report: Report } | { retry: string }> {
    // Scrolling the evidence into view changes no text the check reads, so it runs beside the
    // check's model call, and the page it leaves is recorded once the check has read the one
    // before it. It waits for the check's own reads of the tab, which it would hold up: a search
    // of the page queued 0.4 s behind it on every fast-mode Flights run.
    let readsDone = () => {};
    const reads = new Promise<void>((resolve) => (readsDone = resolve));
    const revealing =
      report.status === "done"
        ? reads
            .then(async () => {
              await this.tool.getStore()?.confirmed?.();
              return this.revealEvidence(report.evidence ?? []);
            })
            .catch(() => undefined)
        : Promise.resolve(undefined);
    try {
      return await this.checkFindings(report, signal, final, readsDone);
    } finally {
      readsDone();
      const revealed = await revealing;
      if (revealed) this.saw(revealed);
    }
  }

  private async checkFindings(
    report: Report,
    signal: AbortSignal,
    final: boolean,
    /** Called once the check has read the tab, before its model call. */
    readsDone: () => void,
  ): Promise<{ report: Report } | { retry: string }> {
    const quoted = (report.evidence ?? []).flatMap((line) => {
      const evidence = this.evidence(line);
      return evidence ? [evidence] : [];
    });
    const checks = this.hooks.checks();
    let unverified = false;
    // The pages support the findings, but the task is not finished.
    let partial = false;
    let missing: string | undefined;
    if (report.status === "done") {
      const page = this.current;
      let met: boolean | undefined;
      let verdict: FinishVerdict | undefined;
      const decision =
        page && this.finishChecks < 2
          ? skipFinishCheck({
              task: this.context.task,
              answer: report.answer,
              reported: quoted.length,
              verified: quoted.map(({ quote }) => quote),
              pageText: squeeze(page.full),
              applied: this.applied,
              checksRun: this.finishChecks,
            })
          : undefined;
      if (page && decision?.skip) {
        // The code established what the check verifies; record the skip so traces show its rate.
        this.hooks.tracer
          ?.start("browser.check", { stage: "finish", "browser.check.outcome": "skipped" })
          .end("ok");
        met = true;
      } else if (page && this.finishChecks < 2) {
        const shown = `${squeeze(page.full)}\n${quoted.map(({ quote }) => quote).join("\n")}`;
        const unshownValues = answerValues(report.answer).filter(
          (value) => !shown.toLowerCase().includes(value.toLowerCase()),
        );
        const observed = observedEvidence(this.read, report.answer).filter(
          (item) => !quoted.some((q) => q.url === item.url && q.quote === item.quote),
        );
        const read = this.readLines(unshownValues);
        const readText = read.map(({ quote }) => quote.toLowerCase()).join("\n");
        // Only the browser page can be searched further; an extracted one was read whole.
        const matches =
          page === this.latest
            ? await this.answerMatches(
                unshownValues.filter((value) => !readText.includes(value.toLowerCase())),
                page,
                signal,
              )
            : [];
        // A helper that worked from screenshots on this page may have done what only pixels
        // show, as choosing a picture (failure-cause batch 2026-11-22T10-10-17.106Z, where the
        // check refused six memes for "no evidence the background is a frog"). The check sees the
        // page now, not a screenshot the helper chose.
        const screenshot =
          page === this.latest && this.screenshotted === page.url
            ? await this.open(signal)
                .then((session) => session.screenshot())
                .then((image) => ({ mediaType: image.mimeType, data: image.data }))
                .catch(() => undefined)
            : undefined;
        readsDone();
        verdict = await this.check(
          "finish",
          checks,
          signal,
          () =>
            checks.finish({
              goal: this.context.assigned ?? this.context.task,
              constraints: this.context.assigned ? this.context.ownerRequest : undefined,
              answer: report.answer,
              page,
              matches,
              evidence: [...quoted, ...read, ...observed],
              history: this.steps,
              ...(screenshot ? { screenshot } : {}),
              signal,
            }),
          decision && !decision.skip ? decision.reason : undefined,
          (found) => {
            const attributes: TraceAttributes = {
              "browser.check.supported": found.supported,
              "browser.check.complete": found.complete,
            };
            if (found.missing) attributes["browser.check.missing"] = found.missing;
            return attributes;
          },
        ).catch(() => undefined);
        signal.throwIfAborted();
        await this.tool.getStore()?.confirmed?.();
        this.finishChecks++;
        met = verdict ? verdict.supported && verdict.complete : undefined;
        missing = verdict?.missing;
      }
      if (verdict && !verdict.supported && !final && this.finishChecks < 2)
        return { retry: finishRetry(verdict) };
      unverified = met !== true;
      partial = verdict?.supported === true && !verdict.complete;
    }
    const session = this.session ? await this.session.catch(() => undefined) : undefined;
    const checked: Report = { ...report };
    if (unverified) {
      checked.status = "blocked";
      const because = missing ? ` (missing: ${missing})` : "";
      checked.answer = partial
        ? `The task is not finished${because}. A check found the following findings supported ` +
          `by the pages read; treat them as a partial answer:\n\n${report.answer}`
        : `Completion could not be verified${because}. Treat the following as partial, ` +
          `unverified findings, not a completed answer:\n\n${report.answer}`;
    }
    if (report.evidence) checked.evidence = quoted.map(({ url, quote }) => `${quote} (${url})`);
    if (session) {
      checked.tab = session.tab();
      if (this.latest) checked.url = this.latest.url;
    }
    return { report: checked };
  }
}

/**
 * What the agent hears when its report is sent back: which claim the pages do not support, or,
 * when they support every claim, that the task is not finished, with the way out when it cannot be.
 */
function finishRetry({ supported, missing }: FinishVerdict) {
  const prefix = "Not reported yet: a check of the current page and your quoted evidence";
  if (!supported)
    return missing
      ? `${prefix} found this missing or unsupported: ${missing} Fix that on the page, or quote ` +
          `where a page you read shows it; then report again.`
      : `${prefix} found a claim the pages do not support. Make sure every requested filter, ` +
          "sort or choice is applied and every figure in your answer is on this page or quoted " +
          "from a page you read. If something is missing, keep going; then report again.";
  return (
    `${prefix} supports your findings, but found the task not finished` +
    `${missing ? `: ${missing}` : "."} Do what the task still asks for, then report again. If ` +
    "you cannot, report blocked with what you found and what stopped you."
  );
}

/** Where a quote leaves out text between two pieces it takes from a page. */
/** A search for any of `values`, matched without regard to case. */
function anyOf(values: string[]) {
  return `/${values.map((value) => value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")).join("|")}/i`;
}

const QUOTE_ELISION = /\s*(?:\.{3}|…)\s*|\s+\/\s+/u;

/** What a page shows, element by element: the names and values of its snapshot lines. */
function shownText(raw: string) {
  return raw
    .split("\n")
    .map((line) => {
      const element = parseAriaLine(line);
      return element ? [element.name, element.value].filter(Boolean).join(" ") : line;
    })
    .join(" ");
}

/** Text as letters and digits alone, so spacing and punctuation do not decide a match. */
function shownKey(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}
