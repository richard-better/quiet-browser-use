import { z } from "zod";
import { browserIdentitySchema, type BrowserAccountScope, type BrowserIdentity } from "./identity";
import { procedureResultSchema, type ProcedureResult } from "./procedure";

export type BrowserHandoff = {
  id: string;
  generation: number;
  taskId: string;
  tab: string;
  url: string;
  identity: BrowserIdentity;
  accountScope?: BrowserAccountScope;
  reason: string;
};
export const browserTimingSchema = z
  .object({
    startedAt: z.number().int().nonnegative(),
    durationMilliseconds: z.number().finite().nonnegative(),
    driver: z.object({ name: z.enum(["playwright", "patchright"]), version: z.string().min(1) }),
    browserVersions: z.array(z.string().nullable()),
    observationBytes: z.number().int().nonnegative().nullable(),
    observationTokens: z.null(),
    spans: z.array(
      z.object({
        stage: z.enum([
          "queue",
          "acquisition",
          "navigation",
          "observation",
          "documentReady",
          "actionability",
          "action",
          "settle",
          "verification",
        ]),
        offsetMilliseconds: z.number().finite().nonnegative(),
        durationMilliseconds: z.number().finite().nonnegative(),
        outcome: z.enum(["completed", "failed"]),
      }),
    ),
  })
  .refine((timing) =>
    timing.spans.every(
      (span) => span.offsetMilliseconds + span.durationMilliseconds <= timing.durationMilliseconds,
    ),
  );
export type BrowserTiming = z.infer<typeof browserTimingSchema>;
const scrollGeometrySchema = z.object({
  scrollY: z.number(),
  scrollHeight: z.number(),
  viewportHeight: z.number(),
  atBottom: z.boolean(),
});
const batchReceiptSchema = z.object({
  completed: z.number().int().min(0).max(20),
  steps: z
    .array(
      z.object({
        index: z.number().int().min(0).max(19),
        scroll: scrollGeometrySchema.optional(),
        status: z.enum(["succeeded", "failed", "uncertain", "not_run"]),
        message: z.string().optional(),
      }),
    )
    .min(1)
    .max(20),
});
const resultStatusSchema = z.enum([
  "succeeded",
  "failed",
  "uncertain",
  "needs_owner",
  "account_selection_required",
]);
const codeReceiptSchema = z.object({
  output: z.json().optional(),
  calls: z
    .array(
      z.object({
        name: z.enum(["browser_observe", "browser_act", "browser_batch", "browser_locator"]),
        status: resultStatusSchema,
        batch: batchReceiptSchema.optional(),
        message: z.string().optional(),
      }),
    )
    .max(60),
  error: z.string().optional(),
});
export const browserMilestoneSchema = z.object({
  artifactId: z.string().uuid(),
  tab: z.string(),
  title: z.string(),
  url: z.string(),
  capturedAt: z.number(),
});
export type BrowserMilestone = z.infer<typeof browserMilestoneSchema>;

export type BrowserResult = {
  scroll?: { scrollY: number; scrollHeight: number; viewportHeight: number; atBottom: boolean };
  httpStatus?: number;
  challenge?: "interstitial" | "interactive" | "blocked";
  milestone?: BrowserMilestone;
  code?: z.infer<typeof codeReceiptSchema>;
  batch?: z.infer<typeof batchReceiptSchema>;
  procedure?: ProcedureResult;
  status: "succeeded" | "failed" | "uncertain" | "needs_owner" | "account_selection_required";
  /** A stale preflight target: no action was dispatched, so observe and choose again. */
  failureCode?: "stale_target";
  message?: string;
  tab?: string;
  observation?: BrowserObservation;
  tabs?: BrowserTab[];
  artifacts?: BrowserArtifact[];
  accounts?: BrowserAccount[];
  nearbyAccounts?: BrowserNearbyAccount[];
  loginTarget?: BrowserLoginTarget;
  signedInAs?: string | null;
  timing?: BrowserTiming;
  handoff?: BrowserHandoff;
};
export type BrowserTab = {
  id: string;
  identity: BrowserIdentity;
  url: string;
  title: string;
  control: "agent" | "pausing" | "owner" | "released";
  /** The tab most recently opened or used; tools act on the tab they name. */
  active: boolean;
  accountScope?: BrowserAccountScope;
  /** The tab whose page opened this one as a pop-up. */
  opener?: string;
};
const screenshotSchema = z.object({
  id: z.string(),
  mimeType: z.literal("image/jpeg"),
  data: z.string().max(4 * Math.ceil((4 * 1024 * 1024) / 3)),
  width: z.number().int().positive().max(1600),
  height: z.number().int().positive().max(1200),
  /** With `labels`: what each number drawn on the image names, by the control's ref. */
  labels: z
    .array(
      z.object({
        label: z.number().int().positive(),
        ref: z.string(),
        role: z.string(),
        name: z.string(),
      }),
    )
    .optional(),
});
const dialogSchema = z.object({
  id: z.string(),
  type: z.string(),
  message: z.string(),
  defaultValue: z.string(),
});
const browserEffectSchema = z.object({
  kind: z.enum(["navigated", "changed", "unchanged"]),
  changed: z.string().optional(),
  removed: z.array(z.string()).optional(),
  more: z.number().int().nonnegative().optional(),
});
/**
 * What an action did to the page. `changed` holds the added or altered snapshot lines under
 * their ancestors, `removed` the lines that went away, and `more` how many changed lines did not
 * fit.
 */
export type BrowserEffect = z.infer<typeof browserEffectSchema>;
export type BrowserObservation = {
  id: string;
  url: string;
  title: string;
  text: string;
  /** Presentation may omit text only when its model context received this baseline. */
  textUnchangedFrom?: string;
  /** The current document's backend requests that failed, which can explain a page left blank. */
  failedRequests?: string[];
  /**
   * False when the page had not gone quiet by the time it was read, with up to three requests it
   * was still waiting on (method and address without the query, scrubbed): what is missing may
   * still come.
   */
  settled?: false;
  pending?: string[];
  nextPage?: number;
  /** `options` lists a native select's choices, which a select action takes by label or value. */
  elements: { ref: string; role: string; name: string; options?: string[] }[];
  omitted?: { pages: number; recovery: string };
  changes?: { baseline: string; added: string[]; removed: string[] };
  /**
   * After an action: whether it loaded a new document, changed the page or left it as it was,
   * with the changed lines and their ancestors, so the model sees the effect without reading the
   * page again.
   */
  effect?: BrowserEffect;
  /** The part of a long snapshot shown, when an action's result shows a later one. */
  page?: number;
  resyncRequired?: boolean;
  screenshot?: z.infer<typeof screenshotSchema>;
  dialog?: z.infer<typeof dialogSchema>;
  /**
   * A file chooser the page opened and waits on, as when a plain click on an upload button opens
   * one. An upload action naming its id fills it from a task artifact. `origin` names the frame
   * that opened it when that is not the page's origin; such a chooser gets no task file.
   */
  fileChooser?: { id: string; multiple: boolean; origin?: string };
};
/** The largest file a browser artifact may carry, in bytes. */
export const BROWSER_ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;
/** What a saved failure file is: the screen recording or the redacted network log of its window. */
export type BrowserEvidenceKind = "recording" | "network-log";
export type BrowserArtifact = {
  id: string;
  name: string;
  size: number;
  /** The content type Runtime publishes the file with; unset means application/octet-stream. */
  mediaType?: string;
  /** Set only on files the browser saved as failure evidence, never on ordinary downloads. */
  evidence?: BrowserEvidenceKind;
  provenance?: { tab: string; origin: string; account: string | null; sha256: string };
};
/** How a sign-in with a saved login is approved: see `loginAccessSchema` in the vault. */
export const loginAccessSchema = z.enum(["ask", "review", "always"]);
export type BrowserLoginAccess = z.infer<typeof loginAccessSchema>;
export type BrowserAccount = {
  id: string;
  label: string;
  username: string;
  access: BrowserLoginAccess;
};
/** A login saved for another address of this site. It cannot fill here; the owner can add this one. */
export type BrowserNearbyAccount = { id: string; label: string; savedFor: string };
/**
 * The exact sign-in an approval is for. The runtime asks the browser for it and hands it back to
 * fill, so what was approved is what fills; the model never supplies any of it.
 */
export type BrowserLoginTarget = {
  account: string;
  label: string;
  username: string;
  access: BrowserLoginAccess;
  origin: string;
  revision: string;
};

export const browserResultSchema: z.ZodType<BrowserResult> = z.object({
  scroll: scrollGeometrySchema.optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  challenge: z.enum(["interstitial", "interactive", "blocked"]).optional(),
  code: codeReceiptSchema.optional(),
  batch: batchReceiptSchema.optional(),
  procedure: procedureResultSchema.optional(),
  timing: browserTimingSchema.optional(),
  status: resultStatusSchema,
  milestone: browserMilestoneSchema.optional(),
  failureCode: z.literal("stale_target").optional(),
  message: z.string().optional(),
  tab: z.string().optional(),
  signedInAs: z.string().nullable().optional(),
  handoff: z
    .object({
      id: z.string(),
      generation: z.number().int().nonnegative(),
      taskId: z.string(),
      tab: z.string(),
      url: z.string(),
      identity: browserIdentitySchema,
      accountScope: z.object({ origin: z.string(), account: z.string().optional() }).optional(),
      reason: z.string(),
    })
    .optional(),
  observation: z
    .object({
      id: z.string(),
      url: z.string(),
      title: z.string(),
      text: z.string(),
      textUnchangedFrom: z.string().optional(),
      failedRequests: z.array(z.string()).optional(),
      settled: z.literal(false).optional(),
      pending: z.array(z.string()).max(3).optional(),
      nextPage: z.number().int().nonnegative().optional(),
      elements: z.array(
        z.object({
          ref: z.string(),
          role: z.string(),
          name: z.string(),
          options: z.array(z.string()).max(100).optional(),
        }),
      ),
      omitted: z.object({ pages: z.number().int().nonnegative(), recovery: z.string() }).optional(),
      changes: z
        .object({ baseline: z.string(), added: z.array(z.string()), removed: z.array(z.string()) })
        .optional(),
      effect: browserEffectSchema.optional(),
      page: z.number().int().nonnegative().optional(),
      resyncRequired: z.boolean().optional(),
      screenshot: screenshotSchema.optional(),
      dialog: dialogSchema.optional(),
      fileChooser: z
        .object({ id: z.string(), multiple: z.boolean(), origin: z.string().optional() })
        .optional(),
    })
    .optional(),
  tabs: z
    .array(
      z.object({
        id: z.string(),
        identity: browserIdentitySchema,
        url: z.string(),
        title: z.string(),
        control: z.enum(["agent", "pausing", "owner", "released"]),
        active: z.boolean(),
        accountScope: z.object({ origin: z.string(), account: z.string().optional() }).optional(),
        opener: z.string().optional(),
      }),
    )
    .optional(),
  artifacts: z
    .array(
      z.object({
        id: z.string().uuid(),
        name: z.string().min(1).max(1000),
        mediaType: z.string().min(1).max(255).optional(),
        evidence: z.enum(["recording", "network-log"]).optional(),
        provenance: z
          .object({
            tab: z.string(),
            origin: z.string(),
            account: z.string().nullable(),
            sha256: z.string(),
          })
          .optional(),
        size: z.number().int().nonnegative().max(BROWSER_ARTIFACT_MAX_BYTES),
      }),
    )
    .optional(),
  accounts: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        username: z.string(),
        access: loginAccessSchema,
      }),
    )
    .optional(),
  nearbyAccounts: z
    .array(z.object({ id: z.string(), label: z.string(), savedFor: z.string() }))
    .optional(),
  loginTarget: z
    .object({
      account: z.string(),
      label: z.string(),
      username: z.string(),
      access: loginAccessSchema,
      origin: z.string(),
      revision: z.string(),
    })
    .optional(),
});
