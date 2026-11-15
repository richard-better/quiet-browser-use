import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";

/**
 * The context for one environment call: cancelled by `signal` when given, otherwise the base context unchanged.
 * Callers without a Durable context pass nothing and get the background context.
 */
export function contextWithSignal(
  signal: AbortSignal | undefined,
  base: Context = BACKGROUND_CONTEXT,
): Context {
  return signal === undefined ? base : withAbortSignal(signal, base);
}
