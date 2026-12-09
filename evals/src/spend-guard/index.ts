/**
 * Spend guard for developer and agent runs that call paid models or APIs: live evals,
 * calibration, threshold searches. A run states what it plans to call before it calls anything.
 * Without an explicit cap (`--max-spend-usd=<n>` or `QUIET_MAX_SPEND_USD`) it prints the estimate
 * and exits non-zero, so an agent has to ask the owner first. With a cap it meters every paid
 * request the process sends, stops the run before a call would cross the cap, and prints what it
 * spent when the process exits.
 *
 * The meter wraps `globalThis.fetch`, which every paid client these scripts use calls (the
 * TypeSafe SDK, the AI SDK gateway, Pi's providers and the plain REST helpers), so a script cannot
 * reach a known paid host around it. Shared paid-client helpers call `requirePaidRun`, so a script
 * that builds one of them without starting a guarded run fails before its first request.
 *
 * Inside: `prices.ts` (what each model costs, for budgets and evaluation reports alike), `estimate.ts` (a plan's estimate, the cap and the
 * decision to start), `paid-requests.ts` (which requests reach a paid host and the usage their
 * responses report), `meter.ts` (spend against the cap), `metering.ts` (the metered `fetch` and
 * WebSocket) and `run.ts` (one guarded run per process).
 */
export { requirePaidRun, startPaidRun, type PaidRun, type PaidRunOptions } from "./run";
export { readSpendCap, spendCapOption, type PlannedCalls } from "./estimate";
export {
  costOf,
  meteredModel,
  priceOf,
  SERVICE_TIERS,
  type ModelPrice,
  type ServiceTier,
  type TokenUsage,
} from "./prices";

export { SpendCapReached, SpendMeter } from "./meter";

export { install as installSpendMeter, type RequestMeter, type MeteringPolicy } from "./metering";

export { paidRunFailure } from "./failure";
