import type { DurableTaskRecord } from "@quietlabs/durable-conversation/contracts";

/** Count persisted durable task outcomes; unavailable legacy counters are not invented. */
export type RunStats = {
  tasks: number;
  live: number;
  outcomes: Record<string, number>;
};
export function runStats(tasks: readonly DurableTaskRecord[]): RunStats {
  const stats: RunStats = { tasks: tasks.length, live: 0, outcomes: {} };
  for (const task of tasks) {
    if (task.state.status !== "terminal") {
      stats.live++;
      continue;
    }
    const status = task.state.outcome.status;
    stats.outcomes[status] = (stats.outcomes[status] ?? 0) + 1;
  }
  return stats;
}
