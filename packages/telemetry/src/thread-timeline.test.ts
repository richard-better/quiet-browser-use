import { expect, test } from "bun:test";

import { threadTimeline } from "./thread-timeline";
import type { TraceReport, ReportRun } from "./trace-report";

function report(startedAt: string, runs: ReportRun[]): TraceReport {
  return {
    traceId: `trace-${startedAt}`,
    title: "Agent run",
    serviceName: "runtime",
    startedAt,
    endedAt: startedAt,
    durationMs: 0,
    totals: { totalMs: 0, categories: [] },
    timeline: [],
    runs,
    spans: [],
  };
}

function run(runId: string, startMs: number, endMs: number): ReportRun {
  return {
    runId,
    parentRunId: undefined,
    spanId: runId,
    startMs,
    endMs,
    durationMs: endMs - startMs,
    timeline: [
      {
        startMs,
        endMs,
        durationMs: endMs - startMs,
        category: "model",
        phase: undefined,
        label: "Model activity",
        spanIds: [],
      },
    ],
  };
}

test("puts runs from separate traces on one axis from the earliest traced run", () => {
  const timeline = threadTimeline(
    [
      {
        threadId: "parent",
        kind: "thread",
        name: "Quiet",
        runs: [
          { runId: "turn-1", terminal: true },
          { runId: "turn-2", terminal: true },
          { runId: "turn-3", terminal: false },
        ],
      },
      {
        threadId: "helper",
        kind: "helper",
        name: "Flights",
        runs: [{ runId: "helper-1", terminal: true }],
      },
    ],
    [
      report("2026-09-27T10:00:00.000Z", [run("turn-1", 0, 1_000), run("helper-1", 500, 4_000)]),
      report("2026-09-27T10:00:05.000Z", [run("turn-2", 0, 2_000)]),
    ],
  );

  expect(timeline.startedAt).toBe("2026-09-27T10:00:00.000Z");
  expect(timeline.durationMs).toBe(7_000);
  const [quiet, helper] = timeline.lanes;
  expect(
    quiet?.runs.map(({ runId, status, startMs, endMs }) => [runId, status, startMs, endMs]),
  ).toEqual([
    ["turn-1", "ready", 0, 1_000],
    ["turn-2", "ready", 5_000, 7_000],
    ["turn-3", "pending", undefined, undefined],
  ]);
  expect(quiet?.runs[1]?.segments[0]).toMatchObject({ startMs: 5_000, endMs: 7_000 });
  expect(helper?.runs[0]).toMatchObject({ status: "ready", startMs: 500, endMs: 4_000 });
});

test("reports untraced finished runs as unavailable without inventing a start", () => {
  const timeline = threadTimeline(
    [{ threadId: "s", kind: "thread", name: "Quiet", runs: [{ runId: "r", terminal: true }] }],
    [],
  );
  expect(timeline).toEqual({
    startedAt: undefined,
    durationMs: 0,
    lanes: [
      {
        threadId: "s",
        kind: "thread",
        name: "Quiet",
        runs: [{ runId: "r", status: "unavailable", segments: [] }],
      },
    ],
  });
});
