/**
 * Tells browser infrastructure failures from the agent's own mistakes. When the host or the
 * sandboxed browser is unhealthy, nearly every browser action fails with a connection or timeout
 * message, and grading that run as an agent failure measures the machine, not the agent.
 */

const INFRA_FAILURE =
  /Browser connection was interrupted|did not answer within \d+ seconds|Browser run is unavailable|Browser step did not complete|The operation timed out/iu;

export type BrowserCall = { tool: string; isError: boolean; text: string };

function isBrowserInfraFailure(call: BrowserCall) {
  return INFRA_FAILURE.test(call.text);
}

export type InfraSummary = {
  infra: boolean;
  /** Browser tool calls across the root and every helper. */
  calls: number;
  /** Calls whose result is a connection, timeout or unavailable-browser message. */
  failed: number;
  share: number;
};

/** Infra when at least `minimumFailures` calls failed that way and they are `threshold` of all. */
export function summarizeBrowserInfra(
  calls: readonly BrowserCall[],
  options: { threshold?: number; minimumFailures?: number } = {},
): InfraSummary {
  const threshold = options.threshold ?? 0.5;
  const minimumFailures = options.minimumFailures ?? 3;
  const failed = calls.filter(isBrowserInfraFailure).length;
  const share = calls.length ? failed / calls.length : 0;
  return {
    infra: failed >= minimumFailures && share >= threshold,
    calls: calls.length,
    failed,
    share,
  };
}
