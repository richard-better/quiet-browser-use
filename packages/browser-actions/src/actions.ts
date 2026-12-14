/**
 * What a browser helper acts with and sees: the typed actions, the page as the model reads it,
 * and the session its page tools drive, which `capability-session.ts` implements over the task
 * browser.
 */
import {
  browserWaitFields,
  SNAPSHOT_REF,
  SNAPSHOT_REF_HINT,
  type BrowserDetails,
  type BrowserEffect,
} from "@quietlabs/browser-contract";
import { z } from "zod";

/** A ref from the latest snapshot, in one of the forms `SNAPSHOT_REF` names. */
const ref = z.string().regex(SNAPSHOT_REF, SNAPSHOT_REF_HINT);
const holdMs = z.number().int().min(1).max(15_000);

export const browserAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: z.url() }),
  z.object({ type: z.literal("back") }),
  /** `holdMs` keeps the button down that long, for a press-and-hold check. */
  z.object({ type: z.literal("click"), ref, holdMs: holdMs.optional() }),
  z.object({
    type: z.literal("type"),
    ref,
    text: z.string(),
    submit: z.boolean().default(false),
  }),
  z.object({ type: z.literal("select"), ref, values: z.array(z.string()).min(1) }),
  z.object({ type: z.literal("check"), ref, checked: z.boolean() }),
  z.object({ type: z.literal("hover"), ref }),
  /** Presses on the element of `ref`, moves to the element of `to` and releases there. */
  z.object({ type: z.literal("drag"), ref, to: ref }),
  /** Without `ref`, fills the file chooser the page already opened. */
  z.object({ type: z.literal("upload"), ref: ref.optional(), artifact: z.string().min(1) }),
  z.object({ type: z.literal("press"), key: z.string().min(1) }),
  /**
   * With `ref`, scrolls inside that element, such as a list that scrolls within the page; `pixels`
   * sets how far, for a list whose rows must be reached exactly.
   */
  z.object({
    type: z.literal("scroll"),
    direction: z.enum(["down", "up"]),
    ref: ref.optional(),
    pixels: z.number().int().min(1).max(5000).optional(),
  }),
  z.object({
    type: z.literal("wait"),
    ...browserWaitFields,
    ref: ref.optional(),
    seconds: z.number().min(0).max(10).optional(),
  }),
  z.object({ type: z.literal("tab"), index: z.number().int().nonnegative() }),
  z.object({ type: z.literal("handoff"), reason: z.string().min(1).max(1000) }),
  /** A click at a point of the session's latest screenshot, in its CSS pixels. */
  z.object({
    type: z.literal("click_at"),
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
    holdMs: holdMs.optional(),
  }),
  /** Answers the native dialog (alert, confirm, prompt) the page shows; `text` fills a prompt. */
  z.object({
    type: z.literal("dialog"),
    accept: z.boolean(),
    text: z.string().max(1000).optional(),
  }),
]);
export type BrowserAction = z.infer<typeof browserAction>;

export type Snapshot = {
  url: string;
  title: string;
  tabs: { index: number; url: string; title: string; active: boolean }[];
  /** The snapshot as the model sees it: one part of a long page, with where it continues. */
  text: string;
  /** The part's page text alone, which a report's evidence is checked against. */
  full: string;
  /** Backend requests of this document that failed, which can explain a page left blank. */
  failedRequests?: string[];
  /** Requests the page was still waiting on when it was read: it had not finished loading. */
  pending?: string[];
  /** A native dialog the page opened and is waiting on; the page takes no input until answered. */
  dialog?: { type: string; message: string };
  /** A file chooser the page opened and waits on, which an upload without a ref fills. */
  fileChooser?: { multiple: boolean; origin?: string };
  /** What the action this snapshot is the result of did to the page. */
  effect?: BrowserEffect;
};

/** An image of the session's tab, which `click_at` points into. */
export type Screenshot = {
  id: string;
  mimeType: string;
  /** Base64. */
  data: string;
  width: number;
  height: number;
  /** With labels: what each number drawn on the image names, by the control's ref. */
  labels?: { label: number; ref: string; role: string; name: string }[];
};

export type ActResult = {
  ok: boolean;
  /** The host confirmed no dispatch and supplied a fresh snapshot for another decision. */
  recovery?: "observe";
  message?: string;
  snapshot: Snapshot;
  /** Set when the tab is no longer the session's to drive, such as when the owner took it over. */
  ended?: string;
  /** The browser facts of the result, such as its saved evidence, for clients to show. */
  browser?: BrowserDetails;
  /** Files the page downloaded during the action, saved as task artifacts. */
  downloads?: Download[];
};

/** A file the page downloaded, saved as a task artifact; its name is redacted by the browser. */
export type Download = { id: string; name: string; size: number };

/**
 * A step of a batch: an action on the element of its ref, or, with `named`, on the element its
 * role and name find when the step runs, whose ref the action leaves empty.
 */
export type BatchStep = {
  action: BrowserAction;
  named?: { role?: string; name: string; optional?: boolean; exact?: boolean };
};

export type BrowserSession = {
  /**
   * The page now; a long one comes in parts, and `part` reads a later one. `full` reads it with
   * every wrapper and every link's address, which the compact page leaves out of named links.
   */
  snapshot(part?: number, options?: { full?: boolean }): Promise<Snapshot>;
  act(action: BrowserAction): Promise<ActResult>;
  /**
   * Runs `steps` in the browser as one batch, which waits for the page once at the end; it stops
   * at a failure or a new page. Only clicks, hovers, typing, choices, checks and key presses.
   */
  batch(steps: BatchStep[]): Promise<ActResult>;
  /** Matching blocks from a fresh full snapshot, with its actual source URL when observed. */
  find(text: string): Promise<{ text: string; url?: string }>;
  /**
   * An image of the tab now; a later `click_at` points into the newest one. `labels` numbers each
   * control in view on it.
   */
  screenshot(options?: { labels?: boolean }): Promise<Screenshot>;
  /**
   * The element a `click_at` at this point of the newest screenshot would land on, by its ref in
   * the newest snapshot; none when nothing there has one or the screenshot is stale.
   */
  elementAt(x: number, y: number): Promise<{ ref: string; role: string; name: string } | undefined>;
  /**
   * Scrolls the element of a ref of the newest snapshot into view, and does nothing else; whether
   * the browser did.
   */
  reveal(ref: string): Promise<boolean>;
  close(): Promise<void>;
};
