import { expect, test } from "bun:test";
import { createTraceReportReader } from "./trace-reader";

test("trace reader rejects a cancelled request before contacting Jaeger", async () => {
  let requests = 0;
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests += 1;
      return Response.json({ data: [] });
    },
  });
  try {
    const signal = AbortSignal.abort();
    await expect(
      createTraceReportReader(collector.url.toString()).listRuns(
        Date.now() - 1_000,
        Date.now(),
        signal,
      ),
    ).rejects.toMatchObject({ name: "TraceReportReaderError", kind: "aborted" });
    expect(requests).toBe(0);
  } finally {
    collector.stop(true);
  }
});

test("trace reader stops streaming Jaeger responses above 8 MiB", async () => {
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
            controller.close();
          },
        }),
      );
    },
  });
  try {
    await expect(
      createTraceReportReader(collector.url.toString()).listRuns(Date.now() - 1_000, Date.now()),
    ).rejects.toMatchObject({
      name: "TraceReportReaderError",
      kind: "invalid-response",
      message: "Jaeger response exceeds 8 MiB",
    });
  } finally {
    collector.stop(true);
  }
});

test("trace reader finds no run where Jaeger answers that no traces match", async () => {
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({ error: { httpCode: 404, message: "No traces found" } }, { status: 404 }),
  });
  try {
    const reader = createTraceReportReader(collector.url.toString());
    expect(await reader.findRun("run-a", Date.now())).toBeUndefined();
    expect(await reader.listRuns(Date.now() - 1_000, Date.now())).toEqual([]);
  } finally {
    collector.stop(true);
  }
});
