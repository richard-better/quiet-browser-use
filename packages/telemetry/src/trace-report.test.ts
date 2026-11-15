import { describe, expect, test } from "bun:test";

import { parseReports } from "./trace-report";

function jaegerSpan(
  spanID: string,
  operationName: string,
  startTime: number,
  duration: number,
  parentSpanID: string | undefined,
  tags: Array<{ key: string; type: string; value: string | number | boolean }> = [],
  processID = "runtime",
) {
  return {
    spanID,
    operationName,
    startTime,
    duration,
    processID,
    references: parentSpanID ? [{ refType: "CHILD_OF", spanID: parentSpanID }] : [],
    tags,
  };
}

function jaegerProcess(serviceName: string) {
  return { serviceName, tags: [] };
}

describe("local trace report normalization", () => {
  test("partitions Jaeger elapsed time once while retaining overlapping span lanes", () => {
    const rootId = "0000000000000001";
    const modelId = "0000000000000002";
    const browserId = "0000000000000005";
    const report = parseReports({
      data: [
        {
          traceID: "trace-exclusive-time",
          spans: [
            jaegerSpan(rootId, "quiet.agent.run", 1_800_000_000_000_000, 10_000, undefined),
            jaegerSpan("0000000000000002", "gen_ai.chat", 1_800_000_000_000_000, 5_000, rootId),
            jaegerSpan(
              "0000000000000003",
              "quiet.model.reasoning",
              1_800_000_000_000_000,
              3_000,
              modelId,
              [{ key: "gen_ai.request.model", type: "string", value: "model-test" }],
            ),
            jaegerSpan(
              "0000000000000004",
              "quiet.model.answer",
              1_800_000_000_003_000,
              2_000,
              modelId,
            ),
            jaegerSpan(
              browserId,
              "browser.tool",
              1_800_000_000_004_000,
              4_000,
              rootId,
              [{ key: "operation", type: "string", value: "navigate" }],
              "browser",
            ),
            jaegerSpan(
              "0000000000000006",
              "browser.stage",
              1_800_000_000_004_000,
              2_000,
              browserId,
              [
                { key: "stage", type: "string", value: "navigation" },
                { key: "prompt", type: "string", value: "private page content" },
                { key: "http.url", type: "string", value: "https://private.example" },
              ],
              "browser",
            ),
          ],
          processes: {
            runtime: jaegerProcess("runtime"),
            browser: jaegerProcess("browser"),
          },
        },
      ],
    })[0]!;

    expect(report.durationMs).toBe(10);
    expect(report.totals.totalMs).toBe(10);
    expect(report.totals.categories.reduce((total, item) => total + item.durationMs, 0)).toBe(10);
    expect(
      report.totals.categories.find((item) => item.category === "concurrent")?.durationMs,
    ).toBe(1);
    expect(report.totals.categories.find((item) => item.phase === "reasoning")?.durationMs).toBe(3);
    expect(report.totals.categories.find((item) => item.phase === "answer")?.durationMs).toBe(1);
    expect(report.totals.categories.find((item) => item.category === "browser")?.label).toBe(
      "Browser actions",
    );
    expect(report.spans.find((item) => item.spanId === modelId)?.lane).not.toBe(
      report.spans.find((item) => item.spanId === browserId)?.lane,
    );
    expect(
      report.spans.find((item) => item.spanId === "0000000000000006")?.attributes,
    ).toMatchObject({
      stage: "navigation",
    });
    expect(
      report.spans.find((item) => item.spanId === "0000000000000006")?.attributes,
    ).not.toHaveProperty("prompt");
    expect(
      report.spans.find((item) => item.spanId === "0000000000000006")?.attributes,
    ).not.toHaveProperty("http.url");
  });

  test("splits each run's own time so a helper running on keeps its own timeline", () => {
    const at = (ms: number) => 1_800_000_000_000_000 + ms * 1_000;
    const run = (id: string) => [{ key: "quiet.run.id", type: "string", value: id }];
    const report = parseReports({
      data: [
        {
          traceID: "trace-with-helper",
          spans: [
            jaegerSpan(
              "00000000000000a1",
              "quiet.agent.run",
              at(0),
              4_000,
              undefined,
              run("parent"),
            ),
            jaegerSpan("00000000000000a2", "gen_ai.chat", at(0), 3_000, "00000000000000a1"),
            jaegerSpan("00000000000000b1", "quiet.agent.run", at(2), 8_000, "00000000000000a1", [
              ...run("helper"),
              { key: "quiet.parent_run.id", type: "string", value: "parent" },
            ]),
            jaegerSpan("00000000000000b2", "browser.tool", at(4), 5_000, "00000000000000b1"),
          ],
          processes: { runtime: jaegerProcess("runtime") },
        },
      ],
    })[0]!;

    expect(
      report.runs.map(({ runId, parentRunId, startMs, endMs }) => ({
        runId,
        parentRunId,
        startMs,
        endMs,
      })),
    ).toEqual([
      { runId: "parent", parentRunId: undefined, startMs: 0, endMs: 4 },
      { runId: "helper", parentRunId: "parent", startMs: 2, endMs: 10 },
    ]);
    const segments = (runId: string) =>
      report.runs
        .find((item) => item.runId === runId)!
        .timeline.map(({ category, startMs, endMs }) => [category, startMs, endMs]);
    expect(segments("parent")).toEqual([
      ["model", 0, 3],
      ["overhead", 3, 4],
    ]);
    expect(segments("helper")).toEqual([
      ["overhead", 2, 4],
      ["browser", 4, 9],
      ["overhead", 9, 10],
    ]);
  });

  test("a helper's page tools are browser time and waiting for helpers is waiting", () => {
    const at = (ms: number) => 1_800_000_000_000_000 + ms * 1_000;
    const tool = (name: string) => [{ key: "gen_ai.tool.name", type: "string", value: name }];
    const report = parseReports({
      data: [
        {
          traceID: "trace-tools",
          spans: [
            jaegerSpan("00000000000000c1", "quiet.agent.run", at(0), 9_000, undefined),
            jaegerSpan(
              "00000000000000c2",
              "gen_ai.execute_tool",
              at(0),
              3_000,
              "00000000000000c1",
              tool("page_navigate"),
            ),
            jaegerSpan(
              "00000000000000c3",
              "gen_ai.execute_tool",
              at(3),
              3_000,
              "00000000000000c1",
              tool("thread_wait"),
            ),
            jaegerSpan(
              "00000000000000c4",
              "gen_ai.execute_tool",
              at(6),
              3_000,
              "00000000000000c1",
              tool("thread_start"),
            ),
          ],
          processes: { runtime: jaegerProcess("runtime") },
        },
      ],
    })[0]!;
    expect(report.timeline.map(({ category, label }) => [category, label])).toEqual([
      ["browser", "Browser navigate"],
      ["wait", "Waiting for helpers"],
      ["tool", "Tool thread_start"],
    ]);
  });

  test("an approval's review and its wait for the owner are waiting inside the tool call", () => {
    const at = (ms: number) => 1_800_000_000_000_000 + ms * 1_000;
    const report = parseReports({
      data: [
        {
          traceID: "trace-approval",
          spans: [
            jaegerSpan("00000000000000d1", "quiet.agent.run", at(0), 9_000, undefined),
            jaegerSpan(
              "00000000000000d2",
              "gen_ai.execute_tool",
              at(0),
              9_000,
              "00000000000000d1",
              [{ key: "gen_ai.tool.name", type: "string", value: "bash" }],
            ),
            jaegerSpan(
              "00000000000000d3",
              "quiet.approval.review",
              at(0),
              2_000,
              "00000000000000d2",
            ),
            jaegerSpan("00000000000000d4", "quiet.approval.wait", at(2), 6_000, "00000000000000d2"),
          ],
          processes: { runtime: jaegerProcess("runtime") },
        },
      ],
    })[0]!;
    expect(report.timeline.map(({ category, label }) => [category, label])).toEqual([
      ["wait", "Approval review"],
      ["wait", "Approval wait"],
      ["tool", "Tool bash"],
    ]);
  });

  test("groups Jaeger 2 OTLP JSON chunks by trace and labels calls without phases as model activity", () => {
    const baseNs = "1800000000000000000";
    const endNs = "1800000000010000000";
    const rootId = "1111111111111111";
    const traceId = "0123456789abcdef0123456789abcdef";
    const rootSpan = {
      traceId,
      spanId: rootId,
      name: "quiet.agent.run",
      startTimeUnixNano: baseNs,
      endTimeUnixNano: endNs,
      attributes: [],
    };
    const modelSpan = {
      traceId,
      spanId: "2222222222222222",
      parentSpanId: rootId,
      name: "gen_ai.chat",
      startTimeUnixNano: baseNs,
      endTimeUnixNano: "1800000000005000000",
      attributes: [{ key: "gen_ai.request.model", value: { stringValue: "model-test" } }],
      status: { code: 1 },
    };
    const browserSpan = {
      traceId,
      spanId: "3333333333333333",
      parentSpanId: rootId,
      name: "browser.tool",
      startTimeUnixNano: "1800000000002000000",
      endTimeUnixNano: "1800000000007000000",
      attributes: [
        { key: "operation", value: { stringValue: "navigate" } },
        { key: "reasoning", value: { stringValue: "must not be included" } },
      ],
    };
    const chunk = (
      serviceName: string,
      spans: Array<typeof rootSpan | typeof modelSpan | typeof browserSpan>,
    ) => ({
      result: {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
            },
            scopeSpans: [{ spans }],
          },
        ],
      },
    });

    const reports = parseReports([
      chunk("runtime", [rootSpan, modelSpan]),
      chunk("browser", [browserSpan]),
    ]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ traceId, serviceName: "runtime", durationMs: 10 });
    expect(reports[0]!.totals.totalMs).toBe(10);
    expect(
      reports[0]!.totals.categories.find((item) => item.phase === "model-activity")?.durationMs,
    ).toBe(2);
    expect(
      reports[0]!.totals.categories.find((item) => item.category === "concurrent")?.durationMs,
    ).toBe(3);
    expect(
      reports[0]!.spans.find((item) => item.spanId === browserSpan.spanId)?.attributes,
    ).toEqual({
      operation: "navigate",
    });
  });

  test("returns empty searches and rejects malformed spans with a useful error", () => {
    expect(parseReports({ data: [] })).toEqual([]);
    expect(parseReports({ result: { resourceSpans: [] } })).toEqual([]);
    expect(() => parseReports({ data: [{ traceID: "bad", spans: [] }] })).toThrow(
      "Jaeger trace bad contains no spans",
    );
    expect(() =>
      parseReports({
        data: [
          {
            traceID: "bad-time",
            spans: [jaegerSpan("span", "quiet.agent.run", -1, 100, undefined)],
          },
        ],
      }),
    ).toThrow("startTime must be a non-negative integer");
    expect(() => parseReports({ notATrace: true })).toThrow("Trace response must be Jaeger JSON");
  });
});
