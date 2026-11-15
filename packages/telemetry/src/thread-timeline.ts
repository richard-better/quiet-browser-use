import type { TraceReport, ReportSegment } from "./trace-report";

export type ThreadTimelineThread = {
  threadId: string;
  /** The session asked about, or one of its helpers (helpers, at any depth). */
  kind: "thread" | "helper";
  name: string;
  runs: Array<{ runId: string; terminal: boolean }>;
};

export type ThreadTimelineRun = {
  runId: string;
  status: "ready" | "pending" | "unavailable";
  /** Milliseconds from the thread timeline's start; absent until the run's trace is found. */
  startMs?: number;
  endMs?: number;
  segments: ReportSegment[];
};

export type ThreadTimelineLane = {
  threadId: string;
  kind: "thread" | "helper";
  name: string;
  runs: ThreadTimelineRun[];
};

export type ThreadTimeline = {
  startedAt: string | undefined;
  durationMs: number;
  lanes: ThreadTimelineLane[];
};

export type ThreadTimelineResponse = { version: 1; threadId: string } & ThreadTimeline;

/** Places every run's own time split on one axis starting at the earliest traced run. */
export function threadTimeline(
  threads: ThreadTimelineThread[],
  reports: TraceReport[],
): ThreadTimeline {
  const traced = new Map(
    reports.flatMap((report) =>
      report.runs.map((run) => [run.runId, { run, offsetMs: Date.parse(report.startedAt) }]),
    ),
  );
  const starts = threads.flatMap((thread) =>
    thread.runs.flatMap(({ runId }) => {
      const found = traced.get(runId);
      return found ? [found.offsetMs + found.run.startMs] : [];
    }),
  );
  const origin = starts.length > 0 ? Math.min(...starts) : 0;
  let durationMs = 0;
  const lanes = threads.map(({ runs, ...thread }) => ({
    ...thread,
    runs: runs.map(({ runId, terminal }): ThreadTimelineRun => {
      const found = traced.get(runId);
      if (!found) return { runId, status: terminal ? "unavailable" : "pending", segments: [] };
      const shift = found.offsetMs - origin;
      durationMs = Math.max(durationMs, shift + found.run.endMs);
      return {
        runId,
        status: "ready",
        startMs: shift + found.run.startMs,
        endMs: shift + found.run.endMs,
        segments: found.run.timeline.map((segment) => ({
          ...segment,
          startMs: shift + segment.startMs,
          endMs: shift + segment.endMs,
        })),
      };
    }),
  }));
  return {
    startedAt: starts.length > 0 ? new Date(origin).toISOString() : undefined,
    durationMs,
    lanes,
  };
}
