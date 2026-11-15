/** One run as the batch keeps it in `runs/<run>/result.json`, and as the report reads it. */
import type { ArmResult } from "./arms/arm";
import type { Grade } from "./scenarios";

export type RunRecord = {
  run: string;
  arm: string;
  scenario: string;
  task: string;
  repetition: number;
  /** Wall time from the arm's start to its result, browser start-up included. */
  milliseconds: number;
  final: string;
  /** The arm's own failure, or `spend-cap` when the proxy refused one of its calls. */
  failure?: ArmResult["failure"] | "spend-cap";
  status?: string;
  error?: string;
  steps?: number;
  /** The arm's warnings: what failed after it had its result (`ArmResult.warnings`). */
  warnings?: string[];
  model: {
    calls: number;
    usd: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    efforts: string[];
    upstreamErrors: string[];
  };
  grade: Grade;
  fixture: { expected: string; effects: string[]; requests: string[] };
};
