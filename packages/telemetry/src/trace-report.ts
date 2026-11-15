import { z } from "zod";

const jsonSchema = z.json();
type JsonValue = z.infer<typeof jsonSchema>;
type SafeAttribute = string | number | boolean;
const attributeKeys = [
  "operation",
  "stage",
  "quiet.run.id",
  "quiet.parent_run.id",
  "quiet.operation.outcome",
  "quiet.retry.attempt",
  "gen_ai.conversation.id",
  "gen_ai.operation.name",
  "gen_ai.provider.name",
  "gen_ai.request.model",
  "gen_ai.response.model",
  "gen_ai.tool.name",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_creation.input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
  "gen_ai.usage.reasoning.output_tokens",
  "gen_ai.usage.total_tokens",
] as const;
type AttributeKey = (typeof attributeKeys)[number];
type SafeAttributes = Partial<
  Record<Exclude<AttributeKey, "quiet.run.id" | "quiet.parent_run.id">, SafeAttribute> &
    Record<"quiet.run.id" | "quiet.parent_run.id", string>
>;
const jsonRecordSchema = z.record(z.string(), jsonSchema);
const jsonArraySchema = z.array(jsonSchema);
const attributeKeySchema = z.enum(attributeKeys);
const nonemptyStringSchema = z.string().min(1);
const safeAttributeSchema = z.union([z.string(), z.number().finite(), z.boolean()]);
const integerSchema = z.union([z.number().int().nonnegative().safe(), z.string().regex(/^\d+$/u)]);
const numericAttributeSchema = z.union([
  z.number().finite().nonnegative(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/u)
    .transform(Number),
]);
const protoAttributeSchema = z
  .object({
    stringValue: z.string().optional(),
    boolValue: z.boolean().optional(),
    intValue: integerSchema.optional(),
    doubleValue: z.number().finite().optional(),
  })
  .passthrough();
type Category = "model" | "browser" | "tool" | "wait" | "overhead" | "concurrent";
type ModelPhase = "reasoning" | "answer" | "initial-latency" | "tool-generation" | "model-activity";

export type ReportSpan = {
  spanId: string;
  parentSpanId: string | undefined;
  operation: string;
  category: Category;
  phase: ModelPhase | undefined;
  label: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  status: "ok" | "error" | "cancelled" | "unknown";
  lane: number;
  depth: number;
  attributes: Readonly<SafeAttributes>;
};

export type ReportSegment = {
  startMs: number;
  endMs: number;
  durationMs: number;
  category: Category;
  phase: ModelPhase | undefined;
  label: string;
  spanIds: string[];
};

export type ReportTotal = {
  category: Category;
  phase: ModelPhase | undefined;
  label: string;
  durationMs: number;
  percent: number;
  spanCount: number;
};

/** One agent run inside the trace, with its own time split; nested runs are excluded. */
export type ReportRun = {
  runId: string;
  parentRunId: string | undefined;
  spanId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  timeline: ReportSegment[];
};

export type TraceReport = {
  traceId: string;
  title: string;
  serviceName: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  totals: { totalMs: number; categories: ReportTotal[] };
  timeline: ReportSegment[];
  runs: ReportRun[];
  spans: ReportSpan[];
};

export type RunTraceResponse =
  | {
      version: 1;
      status: "ready";
      runId: string;
      threadId: string;
      report: TraceReport;
    }
  | {
      version: 1;
      status: "pending" | "unavailable";
      runId: string;
      threadId: string;
    };

type TraceSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string | undefined;
  operation: string;
  startNs: bigint;
  endNs: bigint;
  serviceName: string | undefined;
  attributes: SafeAttributes;
};

type TraceRecord = { traceId: string; spans: TraceSpan[] };
type Classification = { category: Category; phase: ModelPhase | undefined; label: string };

const categoryLabels = {
  model: "Model activity",
  browser: "Browser actions",
  tool: "Other tools",
  wait: "Waiting",
  overhead: "Uninstrumented / other",
  concurrent: "Concurrent work",
} satisfies Record<Category, string>;
const waitLabels = new Map([
  ["quiet.approval.review", "Approval review"],
  ["quiet.approval.wait", "Approval wait"],
  ["quiet.retry.wait", "Retry wait"],
]);
const spanLimit = 2_000;
const operationPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/u;
const numericAttributeKeys = new Set([
  "quiet.retry.attempt",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_creation.input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
  "gen_ai.usage.reasoning.output_tokens",
  "gen_ai.usage.total_tokens",
]);

function property(value: JsonValue, key: string): JsonValue | undefined {
  const record = jsonRecordSchema.safeParse(value);
  return record.success ? record.data[key] : undefined;
}

function textProperty(value: JsonValue, key: string): string | undefined {
  const candidate = nonemptyStringSchema.safeParse(property(value, key));
  return candidate.success ? candidate.data : undefined;
}

function arrayProperty(value: JsonValue, key: string): JsonValue[] | undefined {
  const candidate = jsonArraySchema.safeParse(property(value, key));
  return candidate.success ? candidate.data : undefined;
}

function decimalInteger(value: JsonValue | undefined, label: string): bigint {
  const candidate = integerSchema.safeParse(value);
  if (!candidate.success) throw new TypeError(`${label} must be a non-negative integer`);
  return BigInt(candidate.data);
}

function decodeAttributeValue(value: JsonValue | undefined): SafeAttribute | undefined {
  const primitive = safeAttributeSchema.safeParse(value);
  if (primitive.success) return primitive.data;
  const proto = protoAttributeSchema.safeParse(value);
  if (!proto.success) return undefined;
  if (proto.data.stringValue !== undefined) return proto.data.stringValue;
  if (proto.data.boolValue !== undefined) return proto.data.boolValue;
  if (proto.data.intValue !== undefined) {
    const integer = Number(proto.data.intValue);
    return Number.isSafeInteger(integer) ? integer : undefined;
  }
  return proto.data.doubleValue;
}

function sanitizeAttribute(key: AttributeKey, value: SafeAttribute): SafeAttribute | undefined {
  if (numericAttributeKeys.has(key)) {
    const parsed = numericAttributeSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }
  const stringValue = z.string().safeParse(value);
  return stringValue.success ? cleanAttributeString(stringValue.data) : value;
}

function cleanAttributeString(value: string): string {
  return value.replace(/\p{Cc}/gu, " ").slice(0, 128);
}

function attributesFromArray(value: JsonValue) {
  const attributes: SafeAttributes = {};
  const entries = jsonArraySchema.safeParse(value);
  if (!entries.success) return attributes;
  for (const item of entries.data) {
    const key = textProperty(item, "key");
    const parsedKey = attributeKeySchema.safeParse(key);
    if (!parsedKey.success) continue;
    const wrapped = property(item, "value");
    const decoded = decodeAttributeValue(wrapped);
    if (decoded === undefined) continue;
    if (parsedKey.data === "quiet.run.id" || parsedKey.data === "quiet.parent_run.id") {
      const stringValue = z.string().safeParse(decoded);
      if (!stringValue.success) continue;
      attributes[parsedKey.data] = cleanAttributeString(stringValue.data);
      continue;
    }
    const safe = sanitizeAttribute(parsedKey.data, decoded);
    if (safe !== undefined) attributes[parsedKey.data] = safe;
  }
  return attributes;
}

function serviceNameFromTags(value: JsonValue): string | undefined {
  const entries = jsonArraySchema.safeParse(value);
  if (!entries.success) return undefined;
  for (const attribute of entries.data) {
    if (textProperty(attribute, "key") !== "service.name") continue;
    const serviceName = decodeAttributeValue(property(attribute, "value"));
    const parsed = z.string().min(1).safeParse(serviceName);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

function requireSpanArray(trace: JsonValue, index: number): JsonValue[] {
  const spans = arrayProperty(trace, "spans");
  if (!spans) throw new TypeError(`Jaeger trace ${index + 1} must contain a spans array`);
  return spans;
}

function jaegerTrace(value: JsonValue, index: number): TraceRecord {
  const traceId = textProperty(value, "traceID");
  if (!traceId) throw new TypeError(`Jaeger trace ${index + 1} must contain traceID`);
  const spans = requireSpanArray(value, index);
  if (spans.length === 0) throw new TypeError(`Jaeger trace ${traceId} contains no spans`);
  if (spans.length > spanLimit)
    throw new TypeError(`Jaeger trace ${traceId} exceeds ${spanLimit} spans`);

  const processes = property(value, "processes");
  const output = spans.map((span, spanIndex): TraceSpan => {
    const spanId = textProperty(span, "spanID");
    const operation = textProperty(span, "operationName");
    if (!spanId || !operation)
      throw new TypeError(
        `Jaeger trace ${traceId} span ${spanIndex + 1} needs spanID and operationName`,
      );
    const startUs = decimalInteger(property(span, "startTime"), `Jaeger span ${spanId} startTime`);
    const durationUs = decimalInteger(property(span, "duration"), `Jaeger span ${spanId} duration`);
    const references = arrayProperty(span, "references") ?? [];
    const parentReference = references.find(
      (reference) => textProperty(reference, "refType") === "CHILD_OF",
    );
    const parentSpanId = parentReference ? textProperty(parentReference, "spanID") : undefined;
    const processId = textProperty(span, "processID");
    const process = processes && processId ? property(processes, processId) : undefined;
    const processTags = process ? arrayProperty(process, "tags") : undefined;
    const processService = process ? textProperty(process, "serviceName") : undefined;
    const resourceService = processTags ? serviceNameFromTags(processTags) : undefined;
    return {
      traceId,
      spanId,
      parentSpanId,
      operation,
      startNs: startUs * 1_000n,
      endNs: (startUs + durationUs) * 1_000n,
      serviceName: processService ?? resourceService,
      attributes: attributesFromArray(property(span, "tags") ?? null),
    };
  });
  ensureUniqueSpanIds(traceId, output);
  return { traceId, spans: output };
}

function ensureUniqueSpanIds(traceId: string, spans: TraceSpan[]) {
  const ids = new Set<string>();
  for (const span of spans) {
    if (ids.has(span.spanId))
      throw new TypeError(`Jaeger trace ${traceId} has duplicate span ID ${span.spanId}`);
    ids.add(span.spanId);
  }
}

function resourceServiceName(resource: JsonValue): string | undefined {
  const attributes = arrayProperty(resource, "attributes") ?? [];
  for (const attribute of attributes) {
    if (textProperty(attribute, "key") !== "service.name") continue;
    const serviceName = decodeAttributeValue(property(attribute, "value"));
    const parsed = z.string().min(1).safeParse(serviceName);
    return parsed.success ? parsed.data : undefined;
  }
  return undefined;
}

function otlpSpan(
  span: JsonValue,
  resourceName: string | undefined,
  chunkIndex: number,
  spanIndex: number,
): TraceSpan {
  const traceId = textProperty(span, "traceId");
  const spanId = textProperty(span, "spanId");
  const operation = textProperty(span, "name");
  if (!traceId || !spanId || !operation)
    throw new TypeError(
      `OTLP trace chunk ${chunkIndex + 1} span ${spanIndex + 1} needs traceId, spanId, and name`,
    );
  const startNs = decimalInteger(
    property(span, "startTimeUnixNano"),
    `OTLP span ${spanId} startTimeUnixNano`,
  );
  const endNs = decimalInteger(
    property(span, "endTimeUnixNano"),
    `OTLP span ${spanId} endTimeUnixNano`,
  );
  if (endNs < startNs) throw new TypeError(`OTLP span ${spanId} ends before it starts`);
  const parentSpanId = textProperty(span, "parentSpanId");
  return {
    traceId,
    spanId,
    parentSpanId,
    operation,
    startNs,
    endNs,
    serviceName: resourceName,
    attributes: attributesFromArray(property(span, "attributes") ?? null),
  };
}

function otlpChunk(value: JsonValue, chunkIndex: number): TraceSpan[] {
  const result = property(value, "result");
  const trace = result ?? value;
  const resourceSpans = arrayProperty(trace, "resourceSpans");
  if (!resourceSpans)
    throw new TypeError(`OTLP trace chunk ${chunkIndex + 1} must contain result.resourceSpans`);
  const spans: TraceSpan[] = [];
  for (const resourceSpan of resourceSpans) {
    const serviceName = resourceServiceName(property(resourceSpan, "resource") ?? null);
    for (const scopeSpans of arrayProperty(resourceSpan, "scopeSpans") ?? []) {
      for (const span of arrayProperty(scopeSpans, "spans") ?? [])
        spans.push(otlpSpan(span, serviceName, chunkIndex, spans.length));
    }
  }
  return spans;
}

function inputItems(value: JsonValue): JsonValue[] {
  if (Array.isArray(value)) return value;
  const data = property(value, "data");
  if (Array.isArray(data)) return data;
  if (
    textProperty(value, "traceID") ||
    property(value, "result") ||
    property(value, "resourceSpans")
  )
    return [value];
  throw new TypeError("Trace response must be Jaeger JSON or an OTLP trace result");
}

function recordsFromInput(value: JsonValue): TraceRecord[] {
  const grouped = new Map<string, TraceSpan[]>();
  const items = inputItems(value);
  items.forEach((item, index) => {
    let spans: TraceSpan[];
    if (textProperty(item, "traceID")) {
      spans = jaegerTrace(item, index).spans;
    } else {
      spans = otlpChunk(item, index);
    }
    for (const span of spans) {
      const group = grouped.get(span.traceId) ?? [];
      if (!group.some((current) => current.spanId === span.spanId)) group.push(span);
      grouped.set(span.traceId, group);
    }
  });
  return [...grouped].map(([traceId, spans]) => {
    if (spans.length > spanLimit)
      throw new TypeError(`Trace ${traceId} exceeds ${spanLimit} spans`);
    return { traceId, spans };
  });
}

function phaseClassification(operation: string): Classification | undefined {
  switch (operation) {
    case "quiet.model.reasoning":
      return { category: "model", phase: "reasoning", label: "Reasoning" };
    case "quiet.model.answer":
      return { category: "model", phase: "answer", label: "Answer" };
    case "quiet.model.initial_latency":
      return { category: "model", phase: "initial-latency", label: "Initial latency" };
    case "quiet.model.tool_call":
      return { category: "model", phase: "tool-generation", label: "Tool generation" };
    default:
      return undefined;
  }
}

function classify(span: TraceSpan): Classification {
  if (span.operation === "quiet.agent.run")
    return { category: "overhead", phase: undefined, label: "Uninstrumented overhead" };
  const phase = phaseClassification(span.operation);
  if (phase) return phase;
  if (span.operation === "gen_ai.chat")
    return { category: "model", phase: "model-activity", label: "Model activity" };
  if (span.operation === "browser.tool") {
    const operation = z.string().safeParse(span.attributes.operation);
    return {
      category: "browser",
      phase: undefined,
      label: operation.success ? `Browser ${operation.data}` : "Browser",
    };
  }
  if (span.operation === "browser.stage") {
    const stage = z.string().safeParse(span.attributes.stage);
    return {
      category: "browser",
      phase: undefined,
      label: stage.success ? `Browser ${stage.data}` : "Browser stage",
    };
  }
  if (span.operation === "gen_ai.execute_tool") {
    const tool = z.string().safeParse(span.attributes["gen_ai.tool.name"]);
    // A helper's page tools and the main thread's browser tools both drive a browser tab.
    const browserTool = tool.success ? /^(?:browser|page)_([a-z0-9_]+)$/u.exec(tool.data) : null;
    if (browserTool?.[1])
      return {
        category: "browser",
        phase: undefined,
        label: `Browser ${browserTool[1].replaceAll("_", " ")}`,
      };
    // Time a thread spends waiting for its helpers is theirs, shown in their own lanes.
    if (tool.success && tool.data === "thread_wait")
      return { category: "wait", phase: undefined, label: "Waiting for helpers" };
    return {
      category: "tool",
      phase: undefined,
      label: tool.success ? `Tool ${tool.data}` : "Tool",
    };
  }
  const wait = waitLabels.get(span.operation);
  if (wait) return { category: "wait", phase: undefined, label: wait };
  if (span.operation.startsWith("browser."))
    return { category: "browser", phase: undefined, label: "Browser activity" };
  if (span.operation.startsWith("quiet.model."))
    return { category: "model", phase: "model-activity", label: "Model activity" };
  if (span.operation.startsWith("gen_ai.execute_tool"))
    return { category: "tool", phase: undefined, label: "Tool" };
  return { category: "overhead", phase: undefined, label: "Other / unknown" };
}

function safeOperation(operation: string): string {
  return operationPattern.test(operation) ? operation : "unknown.operation";
}

function spanStatus(span: TraceSpan): ReportSpan["status"] {
  const outcome = span.attributes["quiet.operation.outcome"];
  if (outcome === "ok" || outcome === "error" || outcome === "cancelled") return outcome;
  return "unknown";
}

function nestingDepth(span: TraceSpan, byId: Map<string, TraceSpan>): number {
  const seen = new Set<string>([span.spanId]);
  let current = span;
  let depth = 0;
  while (current.parentSpanId) {
    const parent = byId.get(current.parentSpanId);
    if (!parent || seen.has(parent.spanId)) break;
    seen.add(parent.spanId);
    depth += 1;
    current = parent;
  }
  return depth;
}

function assignLanes(spans: Array<Omit<ReportSpan, "lane">>): ReportSpan[] {
  const laneEnds: number[] = [];
  return spans.map((span) => {
    let lane = laneEnds.findIndex((end) => end <= span.startMs);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = Math.max(laneEnds[lane] ?? span.endMs, span.endMs);
    return { ...span, lane };
  });
}

function timelineFor(
  spans: TraceSpan[],
  relative: Map<string, { startMs: number; endMs: number }>,
  windowStartMs: number,
  windowEndMs: number,
): ReportSegment[] {
  type Events = { starts: TraceSpan[]; ends: TraceSpan[] };
  const events = new Map<number, Events>();
  const eventAt = (time: number) => {
    const current = events.get(time) ?? { starts: [], ends: [] };
    events.set(time, current);
    return current;
  };
  eventAt(windowStartMs);
  eventAt(windowEndMs);
  const children = new Map<string, TraceSpan[]>();
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const depths = new Map(spans.map((span) => [span.spanId, nestingDepth(span, byId)]));
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    const siblings = children.get(span.parentSpanId) ?? [];
    siblings.push(span);
    children.set(span.parentSpanId, siblings);
  }
  for (const span of spans) {
    const interval = requiredInterval(relative, span.spanId);
    if (interval.endMs <= interval.startMs) continue;
    eventAt(interval.startMs).starts.push(span);
    eventAt(interval.endMs).ends.push(span);
  }
  const sortedBoundaries = [...events.keys()].sort((a, b) => a - b);
  const active = new Map<string, TraceSpan>();
  const activeChildren = new Map<string, number>();
  const frontier = new Map<string, TraceSpan>();
  const result: ReportSegment[] = [];

  for (let index = 0; index < sortedBoundaries.length - 1; index += 1) {
    const startMs = sortedBoundaries[index];
    const endMs = sortedBoundaries[index + 1];
    if (startMs === undefined || endMs === undefined) continue;
    if (endMs <= startMs) continue;
    const boundaryEvents = events.get(startMs);
    for (const span of boundaryEvents?.ends ?? []) {
      active.delete(span.spanId);
      frontier.delete(span.spanId);
      activeChildren.delete(span.spanId);
    }
    const changedParents = new Set(
      (boundaryEvents?.ends ?? []).flatMap((span) =>
        span.parentSpanId ? [span.parentSpanId] : [],
      ),
    );
    for (const span of boundaryEvents?.ends ?? []) {
      const parentId = span.parentSpanId;
      if (!parentId || !active.has(parentId)) continue;
      activeChildren.set(parentId, Math.max(0, (activeChildren.get(parentId) ?? 0) - 1));
    }
    for (const parentId of changedParents) {
      const parent = active.get(parentId);
      if (parent && activeChildren.get(parentId) === 0) frontier.set(parentId, parent);
    }

    const starting = [...(boundaryEvents?.starts ?? [])].sort(
      (left, right) => (depths.get(left.spanId) ?? 0) - (depths.get(right.spanId) ?? 0),
    );
    for (const span of starting) {
      active.set(span.spanId, span);
      const activeChildCount = (children.get(span.spanId) ?? []).filter((child) =>
        active.has(child.spanId),
      ).length;
      activeChildren.set(span.spanId, activeChildCount);
      if (activeChildCount === 0) frontier.set(span.spanId, span);
      const parentId = span.parentSpanId;
      const parent = parentId ? active.get(parentId) : undefined;
      if (parent) {
        activeChildren.set(parent.spanId, (activeChildren.get(parent.spanId) ?? 0) + 1);
        frontier.delete(parent.spanId);
      }
    }

    const contributors = [...frontier.values()];
    const classifications = contributors.map((span) => ({ span, classification: classify(span) }));
    let category: Category;
    let phase: ModelPhase | undefined;
    let label: string;
    let spanIds: string[];
    if (classifications.length > 1) {
      category = "concurrent";
      phase = undefined;
      label = "Concurrent work";
      spanIds = classifications.map(({ span }) => span.spanId);
    } else if (classifications.length === 1) {
      const item = classifications.at(0);
      if (!item) continue;
      ({ category, phase, label } = item.classification);
      spanIds = [item.span.spanId];
    } else {
      category = "overhead";
      phase = undefined;
      label = "Uninstrumented overhead";
      spanIds = [];
    }
    const duration = endMs - startMs;
    const previous = result.at(-1);
    if (
      previous &&
      previous.endMs === startMs &&
      previous.category === category &&
      previous.phase === phase &&
      previous.label === label
    ) {
      previous.endMs = endMs;
      previous.durationMs += duration;
      previous.spanIds = [...new Set([...previous.spanIds, ...spanIds])];
    } else {
      result.push({
        startMs,
        endMs,
        durationMs: duration,
        category,
        phase,
        label,
        spanIds,
      });
    }
  }
  return result;
}

function requiredInterval(
  intervals: Map<string, { startMs: number; endMs: number }>,
  spanId: string,
) {
  const interval = intervals.get(spanId);
  if (!interval) throw new TypeError(`Missing normalized interval for span ${spanId}`);
  return interval;
}

function runsFor(
  spans: TraceSpan[],
  relative: Map<string, { startMs: number; endMs: number }>,
): ReportRun[] {
  const children = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
  }
  return spans.flatMap((root) => {
    const runId = root.attributes["quiet.run.id"];
    if (root.operation !== "quiet.agent.run" || runId === undefined) return [];
    const own: TraceSpan[] = [];
    const pending = [root];
    for (let span = pending.pop(); span; span = pending.pop()) {
      own.push(span);
      for (const child of children.get(span.spanId) ?? [])
        if (child.operation !== "quiet.agent.run") pending.push(child);
    }
    const intervals = own.map((span) => requiredInterval(relative, span.spanId));
    const startMs = Math.min(...intervals.map((interval) => interval.startMs));
    const endMs = Math.max(...intervals.map((interval) => interval.endMs));
    const parentRunId = root.attributes["quiet.parent_run.id"];
    return [
      {
        runId,
        parentRunId,
        spanId: root.spanId,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        timeline: timelineFor(own, relative, startMs, endMs),
      },
    ];
  });
}

function reportFor(record: TraceRecord): TraceReport {
  const root = record.spans.find((span) => span.operation === "quiet.agent.run");
  const startedNs = record.spans.reduce(
    (minimum, span) => (span.startNs < minimum ? span.startNs : minimum),
    record.spans[0]!.startNs,
  );
  const endedNs = record.spans.reduce(
    (maximum, span) => (span.endNs > maximum ? span.endNs : maximum),
    record.spans[0]!.endNs,
  );
  const durationNs = endedNs - startedNs;
  const durationMs = Number(durationNs) / 1_000_000;
  const startedAt = new Date(Number(startedNs / 1_000_000n)).toISOString();
  const endedAt = new Date(Number(endedNs / 1_000_000n)).toISOString();
  const byId = new Map(record.spans.map((span) => [span.spanId, span]));
  const relative = new Map(
    record.spans.map((span) => [
      span.spanId,
      {
        startMs: Number(span.startNs - startedNs) / 1_000_000,
        endMs: Number(span.endNs - startedNs) / 1_000_000,
      },
    ]),
  );
  const spanDetails = assignLanes(
    record.spans
      .map((span) => {
        const interval = relative.get(span.spanId)!;
        const classification = classify(span);
        return {
          spanId: span.spanId,
          parentSpanId: span.parentSpanId,
          operation: safeOperation(span.operation),
          ...classification,
          startMs: interval.startMs,
          endMs: interval.endMs,
          durationMs: interval.endMs - interval.startMs,
          status: spanStatus(span),
          depth: nestingDepth(span, byId),
          attributes: span.attributes,
        };
      })
      .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs),
  );
  const timeline = timelineFor(record.spans, relative, 0, durationMs);
  const grouped = new Map<
    string,
    { classification: Classification; durationMs: number; spanIds: Set<string> }
  >();
  for (const segment of timeline) {
    const key = `${segment.category}\u0000${segment.phase ?? ""}`;
    const aggregate = grouped.get(key) ?? {
      classification: {
        category: segment.category,
        phase: segment.phase,
        label: segment.phase ? segment.label : categoryLabels[segment.category],
      },
      durationMs: 0,
      spanIds: new Set<string>(),
    };
    aggregate.durationMs += segment.durationMs;
    segment.spanIds.forEach((spanId) => aggregate.spanIds.add(spanId));
    grouped.set(key, aggregate);
  }
  const categories = [...grouped.values()]
    .map(({ classification, durationMs: elapsed, spanIds }) => ({
      ...classification,
      durationMs: elapsed,
      percent: durationMs === 0 ? 0 : (elapsed / durationMs) * 100,
      spanCount: spanIds.size,
    }))
    .sort((left, right) => right.durationMs - left.durationMs);
  const serviceName =
    root?.serviceName ??
    record.spans.find((span) => span.serviceName)?.serviceName ??
    "Unknown service";
  return {
    traceId: record.traceId,
    title: root ? "Agent run" : `Trace ${record.traceId.slice(0, 8)}`,
    serviceName,
    startedAt,
    endedAt,
    durationMs,
    totals: { totalMs: timeline.reduce((sum, segment) => sum + segment.durationMs, 0), categories },
    timeline,
    runs: runsFor(record.spans, relative).sort((left, right) => left.startMs - right.startMs),
    spans: spanDetails,
  };
}

/** Parses Jaeger query API JSON or Jaeger 2 OTLP JSON (including NDJSON line arrays). */
export function parseReports(input: z.input<typeof jsonSchema>): TraceReport[] {
  const parsed = jsonSchema.safeParse(input);
  if (!parsed.success)
    throw new TypeError(
      `Trace response is not valid JSON: ${parsed.error.issues[0]?.message ?? "invalid value"}`,
    );
  return recordsFromInput(parsed.data).map(reportFor);
}
