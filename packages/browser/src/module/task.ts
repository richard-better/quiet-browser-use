import type { CredentialRedaction } from "./credential-redaction";
import type { Dialog, ElementHandle, FileChooser, Frame, Page, Request } from "patchright";
import {
  BROWSER_ARTIFACT_MAX_BYTES,
  type BrowserAccountScope,
  type BrowserArtifact,
  type BrowserHandoff,
  type BrowserIdentity,
  type BrowserResult,
  type BrowserTab,
} from "@quietlabs/browser-contract";
import type { BrowserRecovery } from "./recovery";
import type { VisualGrounding } from "./observation/visual";
import type { VerificationProvider } from "./observation/verification";

export type Target = {
  /** The aria ref behind a published ref, resolved from the elements the observation recorded. */
  aria?: string;
  /** The role and name the ref was observed with; the element must still have them. */
  observed?: { role: string; name: string };
  /** A verification widget the snapshot cannot show; a click is a real click on its checkbox. */
  verification?: VerificationProvider;
  /** Resolved from the ref when an action first uses it; aria refs are not resolved up front. */
  element?: ElementHandle;
  revision: number;
  fingerprint: string | null;
  kind: "control" | "region";
};
export type Tab = {
  httpStatus?: number;
  detachListeners?: () => void;
  accountScope?: BrowserAccountScope;
  recovery: BrowserRecovery;
  generation: number;
  handoff?: BrowserHandoff;
  visual?: VisualGrounding;
  dialog?: { id: string; value: Dialog };
  /**
   * A file chooser a click opened, which the page waits on; an upload naming it fills it from a
   * task artifact. A new document drops it.
   */
  fileChooser?: {
    id: string;
    value: FileChooser;
    /** The frame whose input opened it, its origin and document, once read. */
    opener: Promise<{ frame: Frame; origin: string; document: number | undefined } | undefined>;
    frame?: Frame;
  };
  /** Dialogs the browser accepted itself (alerts, a leave prompt), for the next action's result. */
  acceptedDialogs: { type: string; message: string }[];
  /** An agent's navigation is running: a prompt to confirm leaving the page is accepted. */
  leaving?: boolean;
  /** The page's renderer crashed: every operation fails until a reload or navigation replaces it. */
  crashed?: boolean;
  /**
   * The input an open dialog holds: a native dialog keeps the driver call that opened it from
   * returning until it is resolved, so the action returns as soon as the dialog opens and leaves
   * the call running here. It settles once the dialog is resolved, never rejecting, and the next
   * action waits for it first, so the held input lands inside the action that resolves its dialog.
   */
  heldDispatch?: Promise<void>;
  /**
   * The element the running action dispatches to. Navigation and observation let go of the
   * handles refs hold, but not this one while the action uses it: a page that updates its URL in
   * the middle of a fill would otherwise end the fill half done. `released` says it was let go,
   * so the action disposes of it when it ends.
   */
  dispatching?: { element: ElementHandle | undefined; released: boolean };
  title: string;
  id: string;
  identity: BrowserIdentity;
  page: Page;
  control: BrowserTab["control"];
  revision: number;
  targets: Map<string, Target>;
  previousText?: { id: string; url: string; scope: string; text: string };
  /** The whole page's last snapshot and its document, which an action's effect is read against. */
  previousWhole?: { document: number | undefined; text: string };
  /** The part of a long page last shown, which a result that changed nothing shows again. */
  shownPage?: number;
  /**
   * The tag on the refs of the tab's document. Aria refs name one element for as long as its
   * document lives, and a new document numbers its elements afresh, so a ref only acts in the tab
   * and document it was observed in: a new document, a handoff or a release drops the tag.
   */
  tag?: string;
  /** The document the tag belongs to, by the main frame's `performance.timeOrigin`. */
  document?: number;
  tail: Promise<void>;
  accountProof: { id: string; origin: string; selector: string; text: string } | null;
  /** Requests a page's own update could still be waiting on, when each began, and the last change. */
  network: {
    pending: Map<Request, number>;
    activity: number;
    /** When each pending request's response headers arrived, and when the main frame last committed. */
    responded: Map<Request, number>;
    committed: number;
    /** When the main frame last asked for a new document. */
    navigationRequested: number;
    /** Failed backend requests of the current document, by endpoint. */
    failed: Map<string, string>;
    /** When a settle last found the network quiet. */
    quietAt?: number;
    /** When a settle last ended, quiet or out of time. */
    settledAt?: number;
    /** Whether the last settle ran out of time: the page does not go quiet. */
    busy?: boolean;
  };
  /** Targeted scrolls that moved their region, which the page's own scroll offset does not show. */
  regionScrolls: number;
  /** Popups, downloads, dialogs and closes the tab has seen: each needs fresh state before input. */
  interruptions: number;
  /** The page an open request asked for and where it landed, so a redirect still matches it. */
  opened?: { requested: string; landed: string };
  /** The tab whose page opened this one as a pop-up. */
  opener?: string;
  /** When the tab last opened or took an operation, so the least recently used can make room. */
  usedAt: number;
  /** Operations running in the tab now; a busy tab is never closed to make room. */
  running: number;
};
/**
 * Evidence is listed only in the result that saved it, so later results do not re-publish a large
 * recording. Downloads and uploads stay listed for the task.
 */
export type Artifact = BrowserArtifact & { path: string; credentialRevision?: number };
export type Task = {
  activeTab?: string;
  id: string;
  identities: Set<BrowserIdentity>;
  /** The owner's time zone the task's contexts are opened in; undefined, the host's. */
  timeZone?: string;
  tabs: Map<string, Tab>;
  artifacts: Map<string, Artifact>;
  downloads: Set<Promise<void>>;
  downloadErrors: string[];
  secrets: CredentialRedaction;
  /**
   * The owner's values a fill types for `%name%`, from the trusted runtime; each is a secret too.
   * `origins`, when present, are the only sites the value may be typed into.
   */
  variables: Map<string, { value: string; origins?: readonly string[] }>;
  closed: boolean;
  /** Being discarded: its artifacts go with it, so nothing records new evidence for it. */
  disposing: boolean;
  /** Failure evidence being saved, and how to stop it; disposal stops and awaits each. */
  evidence: Map<Promise<unknown>, AbortController>;
};
/** A failure whose message is written for the caller: the model, the owner or a trusted service. */
export class BrowserFailure extends Error {
  constructor(
    message: string,
    readonly failureCode?: BrowserResult["failureCode"],
  ) {
    super(message);
  }
}
/** A failure because something the browser waited for did not happen in time. */
export class BrowserTimeout extends BrowserFailure {}
/** A chat message does not return control; reclaim runs through the tab's queue. */
export function ownerHeld(tab: Tab) {
  return `The owner still controls tab ${tab.id}, and a chat message does not return it. If you need this tab now, take it back with browser_manage operation "reclaim" instead of asking the owner to return it or opening another copy.`;
}
/** The same page regardless of its fragment. */
export function pageKey(url: string) {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}
export const MAX_ARTIFACT_BYTES = BROWSER_ARTIFACT_MAX_BYTES;
/** Requests whose response usually changes what the page shows; images and fonts do not. */
export const SETTLING_REQUESTS = new Set(["document", "script", "fetch", "xhr"]);
/** How long the page must stay quiet after an action, and the most an observation waits for it. */
export const SETTLE_QUIET_MILLISECONDS = 100;
export const SETTLE_MAX_MILLISECONDS = 1_000;
/**
 * The most a settle waits on a page whose last settle ran out of time. Such a page fetches all
 * the time; across 24 Online-Mind2Web tasks 132 of 600 waits ran out the full second (batch
 * 2026-12-09T18-09-12.146Z), 147 of their 192 s.
 */
export const BUSY_SETTLE_MAX_MILLISECONDS = 500;
/**
 * How long an observation waits for a committed document to be parsed. A page that streams its
 * body or blocks its parser on a slow script never finishes, and what it shows by then is the best
 * the observation can offer.
 */
export const DOCUMENT_PARSE_MAX_MILLISECONDS = 2_000;
/** The most tabs one task keeps open; opening another closes its least recently used. */
export const MAX_TABS_PER_TASK = 6;
/** The most tabs the whole browser keeps open for every task together. */
export const MAX_TABS_TOTAL = 20;
