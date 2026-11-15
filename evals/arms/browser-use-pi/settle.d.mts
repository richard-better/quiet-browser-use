/** Types for `settle.mjs`, which the benchmark's tests import. */
export type DriverResult = Record<string, unknown> & { warnings?: string[] };

export function settle<Agent extends { close(): Promise<void> }>(steps: {
  create: () => Promise<Agent>;
  run: (agent: Agent) => Promise<Record<string, unknown>>;
  write: (result: DriverResult) => Promise<void>;
}): Promise<DriverResult>;
