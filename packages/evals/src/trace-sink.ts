/**
 * A local OTLP/HTTP trace sink for an eval installation: it appends every span the installation
 * exports to `<state>/traces/spans.jsonl`, one per line, in the shape `breakdown.ts` reads. It
 * listens on a free local port and records the port and its pid in `<state>/traces/sink.json`,
 * where `installation.ts` finds it. `installation.ts up` starts it; nothing else needs to.
 *
 *   bun packages/runtime/evals/tone/trace-sink.ts <state>
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

/** Where an installation's spans are recorded. */
export function traceFile(state: string) {
  return join(state, "traces", "spans.jsonl");
}

/** Where the running sink records its port and pid. */
export function sinkRecordFile(state: string) {
  return join(state, "traces", "sink.json");
}

export const sinkRecord = z.object({ pid: z.number().int(), port: z.number().int() });

const anyValue = z.record(z.string(), z.json()).optional();
const keyValues = z.array(z.object({ key: z.string(), value: anyValue })).optional();
export const otlpExport = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z.object({ attributes: keyValues }).optional(),
        scopeSpans: z
          .array(
            z.object({
              spans: z
                .array(
                  z.object({
                    traceId: z.string(),
                    spanId: z.string(),
                    parentSpanId: z.string().optional(),
                    name: z.string(),
                    startTimeUnixNano: z.union([z.string(), z.number()]),
                    endTimeUnixNano: z.union([z.string(), z.number()]),
                    status: z.object({ code: z.number().optional() }).optional(),
                    attributes: keyValues,
                  }),
                )
                .optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

/** An OTLP attribute's value: whichever of its typed fields is set. */
const plain = (value: z.infer<typeof anyValue>) => (value ? Object.values(value)[0] : undefined);
const millis = (nanos: string | number) => Number(BigInt(nanos) / 1_000_000n);

export type OtlpExport = z.infer<typeof otlpExport>;

/** One JSONL line per span of an OTLP/HTTP JSON export. */
export function flattenOtlp(body: OtlpExport): string[] {
  const lines: string[] = [];
  for (const resource of body.resourceSpans ?? []) {
    const service = plain(
      resource.resource?.attributes?.find((attribute) => attribute.key === "service.name")?.value,
    );
    for (const scope of resource.scopeSpans ?? [])
      for (const span of scope.spans ?? [])
        lines.push(
          JSON.stringify({
            service,
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId || undefined,
            name: span.name,
            start: millis(span.startTimeUnixNano),
            end: millis(span.endTimeUnixNano),
            status: span.status?.code,
            attributes: Object.fromEntries(
              (span.attributes ?? []).map((attribute) => [attribute.key, plain(attribute.value)]),
            ),
          }),
        );
  }
  return lines;
}

function main() {
  const [state] = process.argv.slice(2);
  if (!state) throw new Error("Usage: trace-sink.ts <state>");
  const out = traceFile(state);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/traces")
        return new Response("Not found", { status: 404 });
      if (!(request.headers.get("content-type") ?? "").includes("json"))
        return new Response("Only OTLP/HTTP JSON is accepted.", { status: 415 });
      const lines = flattenOtlp(otlpExport.parse(await request.json()));
      if (lines.length) appendFileSync(out, `${lines.join("\n")}\n`, { mode: 0o600 });
      return Response.json({});
    },
  });
  writeFileSync(sinkRecordFile(state), JSON.stringify({ pid: process.pid, port: server.port }), {
    mode: 0o600,
  });
  console.log(`Recording spans from 127.0.0.1:${server.port} into ${out}.`);
}

if (import.meta.main) main();
