import { z } from "zod";
import { calls, count, formatUsd, rate } from "./format";
import { costOf, priceOf, ratesFor, type TokenUsage, UNKNOWN_MODEL_PRICE } from "./prices";

/** Calls a run plans to make to one model, with the tokens each call is expected to use. */
export type PlannedCalls = { model: string; calls: number } & TokenUsage;

type SpendEstimate = {
  calls: number;
  /** The cost of the calls whose model has a price. */
  usd: number;
  unknownModels: string[];
  lines: string[];
};

function estimateSpend(plan: readonly PlannedCalls[]): SpendEstimate {
  const estimate: SpendEstimate = { calls: 0, usd: 0, unknownModels: [], lines: [] };
  for (const item of plan) {
    estimate.calls += item.calls;
    const price = priceOf(item.model);
    const tokens =
      `${calls(item.calls)} x ~${count.format(item.inputTokens)} input` +
      (item.cachedInputTokens ? ` (~${count.format(item.cachedInputTokens)} cached)` : "") +
      ` / ~${count.format(item.outputTokens)} output tokens`;
    if (!price) {
      if (!estimate.unknownModels.includes(item.model)) estimate.unknownModels.push(item.model);
      estimate.lines.push(`  ${item.model}: ${tokens}: price unknown`);
      continue;
    }
    const usd = item.calls * costOf(price, item);
    estimate.usd += usd;
    const rates = ratesFor(price, item.inputTokens);
    estimate.lines.push(
      `  ${item.model}: ${tokens}: about ${formatUsd(usd)}` +
        ` ($${rate.format(rates.inputUsdPerMillion)}/M in, $${rate.format(rates.outputUsdPerMillion)}/M out;` +
        ` ${price.source}${price.uncertain ? "; uncertain" : ""})`,
    );
  }
  return estimate;
}

export const SPEND_CAP_FLAG = "--max-spend-usd";
const SPEND_CAP_ENVIRONMENT = "QUIET_MAX_SPEND_USD";

/** Spread into a script's `parseArgs` options so strict parsing accepts the cap flag. */
export const spendCapOption = { "max-spend-usd": { type: "string" } } as const;

const capValue = z.coerce.number().positive().finite();

/** The cap from `--max-spend-usd=<n>` (or `--max-spend-usd <n>`), else `QUIET_MAX_SPEND_USD`. */
export function readSpendCap(
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>>,
): number | undefined {
  let raw: string | undefined;
  for (const [index, argument] of argv.entries()) {
    if (argument.startsWith(`${SPEND_CAP_FLAG}=`)) raw = argument.slice(SPEND_CAP_FLAG.length + 1);
    else if (argument === SPEND_CAP_FLAG) raw = argv[index + 1];
  }
  raw ??= environment[SPEND_CAP_ENVIRONMENT];
  if (raw === undefined || raw === "") return undefined;
  const cap = capValue.safeParse(raw);
  if (!cap.success)
    throw new Error(`${SPEND_CAP_FLAG} must be a positive number of US dollars, not "${raw}".`);
  return cap.data;
}

type PaidRunDecision = { allowed: boolean; message: string };

/** Whether a run may start, and what to tell whoever started it. */
export function decidePaidRun(
  name: string,
  plan: readonly PlannedCalls[],
  cap: number | undefined,
): PaidRunDecision {
  const estimate = estimateSpend(plan);
  const cost = estimate.unknownModels.length
    ? `costing at least ${formatUsd(estimate.usd)} (price unknown for ${estimate.unknownModels.join(", ")})`
    : `costing about ${formatUsd(estimate.usd)}`;
  const summary = [
    `${name} would make ~${count.format(estimate.calls)} paid calls ${cost}.`,
    ...estimate.lines,
  ].join("\n");
  if (cap === undefined)
    return {
      allowed: false,
      message:
        `${summary}\nAgents: ask the owner before running it. To run it, pass ` +
        `${SPEND_CAP_FLAG}=<cap> (or set ${SPEND_CAP_ENVIRONMENT}); the run stops before it ` +
        "would spend more than the cap.",
    };
  const over =
    estimate.usd > cap
      ? `\nThe estimate is above the ${formatUsd(cap)} cap; the run will stop when it reaches the cap.`
      : "";
  const unknown = estimate.unknownModels.length
    ? `\nModels with an unknown price are metered at ${formatUsd(UNKNOWN_MODEL_PRICE.inputUsdPerMillion)}/M input and ${formatUsd(UNKNOWN_MODEL_PRICE.outputUsdPerMillion)}/M output.`
    : "";
  return {
    allowed: true,
    message: `${summary}\nSpend cap: ${formatUsd(cap)}.${over}${unknown}`,
  };
}
