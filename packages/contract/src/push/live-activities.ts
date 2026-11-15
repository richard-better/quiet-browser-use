import { z } from "zod";
import { quietRunStatusSchema, type QuietRunStatus } from "../conversation/run-status";

/**
 * The Live Activity state: one activity per paired Quiet listing its current runs, the ones
 * waiting on the owner first. The app renders it locally and an installation pushes it through
 * APNs, so what it says about a run in words (its title, its current step, its question) never
 * travels in plaintext: the app puts the words in locally, and the installation seals them for the
 * device it pushes to, which opens them when the widget draws.
 */
export const QUIET_LIVE_ACTIVITY_VERSION = 1 as const;
/** ActivityKit content state is capped at 4 KB, and the Lock Screen shows three rows at most. */
export const QUIET_LIVE_ACTIVITY_MAX_ROWS = 4;
/** The label that binds a sealed run detail to its purpose, as `PUSH_PREVIEW_AAD_LABEL` does. */
export const QUIET_LIVE_ACTIVITY_AAD_LABEL = "quiet-activity-detail/v1";
/** A finished run stays on the activity this long while others are still going. */
export const QUIET_LIVE_ACTIVITY_FINISHED_ROW_MS = 2 * 60_000;

const identifier = z.string().trim().min(1).max(512);

const legacyLiveActivityRunSchema = z
  .object({
    runId: identifier,
    threadId: identifier,
    status: quietRunStatusSchema,
    startedAt: z.number().int().nonnegative(),
  })
  .strict();
/** What a run says about itself in words; sealed as JSON when the installation pushes it. */
export const quietLiveActivityWordsSchema = z.strictObject({
  title: z.string().max(60).optional(),
  /** The step the run is on, or the question it waits on. */
  text: z.string().max(110).optional(),
});
export type QuietLiveActivityWords = z.infer<typeof quietLiveActivityWordsSchema>;

/** `v1.<key id>.<nonce>.<ciphertext and tag>`, as a sealed push preview; see `sealing.ts`. */
export const quietLiveActivitySealedSchema = z
  .string()
  .max(560)
  .regex(/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/u);

/**
 * How far a run has come. A run does not know how many steps it has left, so there is a count and
 * no total. The words are plain when the app writes them and sealed when the installation does.
 */
export const quietLiveActivityDetailSchema = z
  .strictObject({
    steps: z.number().int().nonnegative().max(10_000),
    words: quietLiveActivityWordsSchema.optional(),
    sealed: quietLiveActivitySealedSchema.optional(),
  })
  .refine((detail) => !(detail.words && detail.sealed), "Words are plain or sealed, not both.");
export type QuietLiveActivityDetail = z.infer<typeof quietLiveActivityDetailSchema>;

export const liveActivityRunSchema = z.strictObject({
  kind: z.literal("durable"),
  taskId: identifier,
  conversationTarget: z.strictObject({
    conversationKey: identifier,
    conversationId: z.number().int().positive().safe(),
  }),
  status: quietRunStatusSchema,
  startedAt: z.number().int().nonnegative(),
  detail: quietLiveActivityDetailSchema.optional(),
});
export const quietLiveActivityRunSchema = z.union([
  liveActivityRunSchema,
  legacyLiveActivityRunSchema,
]);
export type QuietLiveActivityRun = z.infer<typeof quietLiveActivityRunSchema>;

export const quietLiveActivityStateSchema = z
  .object({
    version: z.literal(QUIET_LIVE_ACTIVITY_VERSION),
    /** Strictly increasing per activity; a decimal string so it never loses precision. */
    sequence: z.string().regex(/^[1-9][0-9]{0,18}$/u),
    updatedAt: z.number().int().nonnegative(),
    runs: z.array(quietLiveActivityRunSchema).min(1).max(QUIET_LIVE_ACTIVITY_MAX_ROWS),
    /** Runs left out past the row limit. */
    overflow: z.number().int().nonnegative().max(10_000),
  })
  .strict();
export type QuietLiveActivityState = z.infer<typeof quietLiveActivityStateSchema>;

const going = new Set<QuietRunStatus>(["queued", "running", "waiting-approval", "waiting-input"]);
const waiting = new Set<QuietRunStatus>(["waiting-approval", "waiting-input"]);

export function quietLiveActivityRunIsActive(status: QuietRunStatus) {
  return going.has(status);
}

/** Whether anything on the activity is still going; once nothing is, the activity ends. */
export function quietLiveActivityIsActive(state: QuietLiveActivityState) {
  return state.runs.some((run) => going.has(run.status));
}

/** A conversation's latest run, as a candidate row. A durable run's detail is always plain here. */
export type QuietLiveActivityCandidate = QuietLiveActivityRun & {
  updatedAt: number;
  asking: boolean;
  seen: boolean;
};

function rank(status: QuietRunStatus) {
  if (waiting.has(status)) return 0;
  return going.has(status) ? 1 : 2;
}

/**
 * The activity's rows: runs waiting on the owner first, then running ones, newest first, then
 * runs that just finished. A finished run whose conversation still has an open question keeps
 * waiting on the owner. Undefined when there is nothing to show.
 */
export function quietLiveActivityState(
  candidates: readonly QuietLiveActivityCandidate[],
  options: { now: number; sequence: string },
): QuietLiveActivityState | undefined {
  const shown = candidates
    .map((run) =>
      run.asking && run.status === "completed" && run.seen
        ? { ...run, status: "waiting-input" as const }
        : run,
    )
    .filter(
      (run) =>
        going.has(run.status) ||
        (run.status !== "cancelled" &&
          run.seen &&
          options.now - run.updatedAt < QUIET_LIVE_ACTIVITY_FINISHED_ROW_MS),
    )
    .sort((a, b) => {
      if (rank(a.status) !== rank(b.status)) return rank(a.status) - rank(b.status);
      return rank(a.status) === 2 ? b.updatedAt - a.updatedAt : b.startedAt - a.startedAt;
    });
  if (shown.length === 0) return undefined;
  return quietLiveActivityStateSchema.parse({
    version: QUIET_LIVE_ACTIVITY_VERSION,
    sequence: options.sequence,
    updatedAt: Math.max(...shown.map((run) => run.updatedAt)),
    runs: shown.slice(0, QUIET_LIVE_ACTIVITY_MAX_ROWS).map((run) =>
      "conversationTarget" in run
        ? {
            kind: "durable",
            taskId: run.taskId,
            conversationTarget: run.conversationTarget,
            status: run.status,
            startedAt: run.startedAt,
            detail: run.detail,
          }
        : {
            runId: run.runId,
            threadId: run.threadId,
            status: run.status,
            startedAt: run.startedAt,
          },
    ),
    overflow: Math.max(0, shown.length - QUIET_LIVE_ACTIVITY_MAX_ROWS),
  });
}
