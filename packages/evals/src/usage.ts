import { z } from "zod";

const usage = z
  .object({
    input: z.number().nonnegative().optional(),
    output: z.number().nonnegative().optional(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
    cost: z.object({ total: z.number().nonnegative().optional() }).optional(),
  })
  .passthrough();
const message = z
  .object({
    role: z.string(),
    provider: z.string().optional(),
    model: z.string().optional(),
    usage,
  })
  .passthrough();
const entry = z
  .object({
    kind: z.string().optional(),
    model: z.array(message).optional(),
    data: z.unknown().optional(),
  })
  .passthrough();

export type UsageCategory =
  | "agent"
  | "helper"
  | "compaction"
  | "page-check"
  | "title"
  | "memory-review"
  | "other";
export type RecordedUsage = {
  category: UsageCategory;
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  pricingSource: "recorded";
};

/** Collects all usage receipts from journal entries, including Quiet's separate compaction receipt. */
export function collectJournalUsage(
  entries: readonly unknown[],
  category: UsageCategory = "agent",
) {
  const calls: RecordedUsage[] = [];
  let complete = true;
  for (const raw of entries) {
    const parsed = entry.safeParse(raw);
    if (!parsed.success) {
      complete = false;
      continue;
    }
    const kind = parsed.data.kind ?? "";
    if (kind === "quiet.compaction-usage") {
      const data = z
        .object({ provider: z.string(), model: z.string(), usage })
        .safeParse(parsed.data.data);
      if (!data.success) {
        complete = false;
        continue;
      }
      calls.push(toUsage(data.data, "compaction"));
      if (!hasCompleteReceipt(data.data.usage)) complete = false;
    }
    for (const item of parsed.data.model ?? []) {
      if (item.role !== "assistant") continue;
      calls.push(toUsage(item, callCategory(kind, category)));
      if (!hasCompleteReceipt(item.usage)) complete = false;
    }
  }
  if (!calls.length) complete = false;
  const totalCost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
  return {
    calls,
    totals: {
      calls: calls.length,
      inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
      outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
      cacheReadTokens: calls.reduce((sum, call) => sum + call.cacheReadTokens, 0),
      cacheWriteTokens: calls.reduce((sum, call) => sum + call.cacheWriteTokens, 0),
      costUsd: totalCost,
      completeness: complete ? ("complete" as const) : ("partial" as const),
    },
  };
}

/** A model call's category from its journal entry kind; other calls keep the run's category. */
function callCategory(kind: string, category: UsageCategory): UsageCategory {
  if (/page.check/iu.test(kind)) return "page-check";
  if (/title/iu.test(kind)) return "title";
  if (/memory.review/iu.test(kind)) return "memory-review";
  return category;
}

function hasCompleteReceipt(item: z.infer<typeof usage>) {
  return item.input !== undefined && item.output !== undefined && item.cost?.total !== undefined;
}

function toUsage(
  item: { provider?: string; model?: string; usage: z.infer<typeof usage> },
  category: UsageCategory,
): RecordedUsage {
  return {
    category,
    ...(item.provider && { provider: item.provider }),
    ...(item.model && { model: item.model }),
    inputTokens: item.usage.input ?? 0,
    outputTokens: item.usage.output ?? 0,
    cacheReadTokens: item.usage.cacheRead ?? 0,
    cacheWriteTokens: item.usage.cacheWrite ?? 0,
    ...(item.usage.cost?.total !== undefined && { costUsd: item.usage.cost.total }),
    pricingSource: "recorded",
  };
}
