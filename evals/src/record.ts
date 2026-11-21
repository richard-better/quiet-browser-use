/** One run as the batch keeps it in `runs/<run>/result.json`, and as the report reads it. */
import type { ArmResult } from "./arms/arm";
import type { OnlineGrade } from "./online-mind2web/suite";
import type { Grade } from "./scenarios";

export type RunRecord = {
  run: string;
  arm: string;
  scenario: string;
  task: string;
  repetition: number;
  /** When the arm started; batches before concurrent runs did not record it. */
  startedAt?: string;
  /** How long the run waited to start for the machine's load average, when it waited 1 s or more. */
  loadWaitMs?: number;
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
    /** The arm's cost by the usage its replies reported. */
    usd: number;
    /**
     * Calls whose replies reported no usage: in `calls`, not in `usd` (`LedgerEntry`). Runs from
     * before 2026-11-16 06:23 (34a3895) did not count them.
     */
    unmeteredCalls?: number;
    /** What the spend cap counted those calls at, their bound. */
    unmeteredUsd?: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    efforts: string[];
    upstreamErrors: string[];
  };
  /** Track A's grade, or WebJudge's on an Online-Mind2Web run. */
  grade: Grade | OnlineGrade;
  /** What grading the run cost: WebJudge's calls, counted apart from the arm's. */
  judge?: {
    model: string;
    calls: number;
    usd: number;
    unmeteredCalls?: number;
    unmeteredUsd?: number;
    inputTokens: number;
    outputTokens: number;
  };
  /** Track A's fixture state; an Online-Mind2Web run has none. */
  fixture?: { expected: string; effects: string[]; requests: string[] };
};
