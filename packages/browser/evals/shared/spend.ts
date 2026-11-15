/**
 * Planned calls for the spend guard (`@quietlabs/development-support/spend-guard`). A journey's
 * turns resend the transcript and the latest page, so a turn is counted at 20,000 input tokens,
 * uncached, and every journey at its turn limit; both err high.
 */
import type { PlannedCalls } from "@quietlabs/development-support/spend-guard";

/** A Gemini journey's default model and turn limit (`gemini.ts`). */
export const GEMINI_JOURNEY_MODEL = "gemini-3.8-flash";
export const GEMINI_JOURNEY_TURNS = 25;

/** The model calls of `journeys` browser journeys of up to `turns` turns each. */
export function journeyCalls(model: string, journeys: number, turns: number): PlannedCalls {
  return { model, calls: journeys * turns, inputTokens: 20_000, outputTokens: 1_500 };
}

/** `calls` Jev decisions, each over a page state and its questions. */
export function jevCalls(calls: number): PlannedCalls {
  return { model: "jev", calls, inputTokens: 8_000, outputTokens: 500 };
}
