/**
 * What a browser helper acts with and sees: the typed actions, the page as the model reads it,
 * and the session its page tools drive, which `capability-session.ts` implements over the task
 * browser.
 */
import { SNAPSHOT_REF, SNAPSHOT_REF_HINT, type BrowserDetails } from "@quietlabs/browser-contract";
import { z } from "zod";

/** A ref from the latest snapshot, in one of the forms `SNAPSHOT_REF` names. */
const ref = z.string().regex(SNAPSHOT_REF, SNAPSHOT_REF_HINT);

export const browserAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: z.url() }),
  z.object({ type: z.literal("back") }),
  z.object({ type: z.literal("click"), ref }),
  z.object({
    type: z.literal("type"),
    ref,
    text: z.string(),
    submit: z.boolean().default(false),
  }),
  z.object({ type: z.literal("select"), ref, values: z.array(z.string()).min(1) }),
  z.object({ type: z.literal("check"), ref, checked: z.boolean() }),
  z.object({ type: z.literal("hover"), ref }),
  z.object({ type: z.literal("press"), key: z.string().min(1) }),
  z.object({ type: z.literal("scroll"), direction: z.enum(["down", "up"]) }),
  z.object({
    type: z.literal("wait"),
    text: z.string().optional(),
    seconds: z.number().min(0).max(10).optional(),
  }),
  z.object({ type: z.literal("tab"), index: z.number().int().nonnegative() }),
  z.object({ type: z.literal("handoff"), reason: z.string().min(1).max(1000) }),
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
};

export type BrowserSession = {
  /** The page now; a long one comes in parts, and `part` reads a later one. */
  snapshot(part?: number): Promise<Snapshot>;
  act(action: BrowserAction): Promise<ActResult>;
  /** Matching blocks from a fresh full snapshot, with its actual source URL when observed. */
  find(text: string): Promise<{ text: string; url?: string }>;
  screenshot(): Promise<Buffer>;
  close(): Promise<void>;
};
