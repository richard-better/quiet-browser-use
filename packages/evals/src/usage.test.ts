import { expect, test } from "bun:test";
import { collectJournalUsage } from "./usage";

test("journal usage includes transcript calls and separate compaction receipts", () => {
  const usage = (total: number) => ({
    input: 100,
    output: 10,
    cacheRead: 20,
    cacheWrite: 0,
    cost: { total },
  });
  const result = collectJournalUsage([
    {
      kind: "pi.message",
      model: [{ role: "assistant", provider: "openai", model: "agent-model", usage: usage(0.02) }],
    },
    {
      kind: "quiet.compaction-usage",
      data: { provider: "openai", model: "compact-model", usage: usage(0.01) },
    },
    {
      kind: "quiet.page-check",
      model: [{ role: "assistant", provider: "openai", model: "check-model", usage: usage(0.003) }],
    },
  ]);
  expect(result.totals).toMatchObject({ calls: 3, costUsd: 0.033, completeness: "complete" });
  expect(result.calls.map((call) => call.category)).toEqual(["agent", "compaction", "page-check"]);
  expect(result.calls.map((call) => call.model)).toEqual([
    "agent-model",
    "compact-model",
    "check-model",
  ]);
});

test("missing receipt fields mark recorded usage partial", () => {
  const result = collectJournalUsage([
    { kind: "pi.message", model: [{ role: "assistant", usage: { input: 12 } }] },
  ]);
  expect(result.totals.completeness).toBe("partial");
  expect(
    collectJournalUsage([
      {
        kind: "quiet.compaction-usage",
        data: { provider: "openai", model: "compact-model", usage: { input: 12 } },
      },
    ]).totals.completeness,
  ).toBe("partial");
  expect(collectJournalUsage([]).totals.completeness).toBe("partial");
});
