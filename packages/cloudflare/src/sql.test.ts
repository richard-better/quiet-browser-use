import { expect, test } from "bun:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

test("Durable Object SQL preserves repository binding, mutation, and nested rollback semantics", async () => {
  const build = await Bun.build({
    entrypoints: [new URL("./test-fixtures/sql-worker.ts", import.meta.url).pathname],
    target: "browser",
  });
  if (!build.success) throw new AggregateError(build.logs, "Cloudflare SQL fixture build failed");
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: await build.outputs[0]!.text(),
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { SQL: { className: "SqlFixture", useSQLite: true } },
    }),
  );
  try {
    const response = await fetch(new URL("/semantics", await worker.ready));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      inserted: { changes: 1, lastInsertRowid: 1 },
      updated: { changes: 1, lastInsertRowid: 1 },
      unchanged: { changes: 0, lastInsertRowid: 1 },
      bound: { enabled: 1, count: 42, bytes: "01FF" },
      unsafeIntegerRejected: true,
      records: [
        { id: 1, value: "updated" },
        { id: 2, value: "outer" },
      ],
      audit: [{ id: 1 }, { id: 2 }],
      missing: null,
    });
  } finally {
    await worker.dispose();
  }
}, 30_000);
