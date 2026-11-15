import { cpus, loadavg } from "node:os";

/** A reading of how busy the host is: the 1-minute load average and the CPU count. */
export type HostLoad = { load1: number; cpus: number; perCore: number };

export function readHostLoad(): HostLoad {
  const count = Math.max(1, cpus().length);
  const load1 = loadavg()[0] ?? 0;
  return { load1, cpus: count, perCore: load1 / count };
}

export const DEFAULT_MAX_LOAD_PER_CORE = 1.5;
export const DEFAULT_MAX_LOAD_WAIT_MINUTES = 20;
const LOAD_RECHECK_MS = 30_000;

export type HostHealthOptions = {
  /** The most 1-minute load per CPU core a live attempt may start under. */
  maxLoadPerCore: number;
  /** How long to wait for the load to drop before giving up. */
  maxWaitMs: number;
  recheckMs?: number;
  read?: () => HostLoad;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  signal?: AbortSignal;
};

export type HostHealthResult = { ok: boolean; load: HostLoad; waitedMs: number };

const format = (load: HostLoad) =>
  `load ${load.load1.toFixed(1)} on ${load.cpus} cores (${load.perCore.toFixed(2)} per core)`;

/**
 * Waits until the host is quiet enough for a live attempt. An overloaded host makes browser
 * actions time out, which would grade the agent for the host's fault. Returns `ok: false` when
 * the load did not drop within `maxWaitMs`, so the caller can stop without running or charging.
 */
export async function awaitHostCapacity(options: HostHealthOptions): Promise<HostHealthResult> {
  const read = options.read ?? readHostLoad;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? console.warn;
  const recheckMs = options.recheckMs ?? LOAD_RECHECK_MS;
  let waitedMs = 0;
  let load = read();
  while (load.perCore > options.maxLoadPerCore) {
    if (waitedMs >= options.maxWaitMs || options.signal?.aborted)
      return { ok: false, load, waitedMs };
    log(
      `Host overloaded: ${format(load)}, limit ${options.maxLoadPerCore}. Waiting ${Math.round(recheckMs / 1000)}s (${Math.round(waitedMs / 60_000)} of ${Math.round(options.maxWaitMs / 60_000)} min used).`,
    );
    const step = Math.min(recheckMs, options.maxWaitMs - waitedMs);
    await sleep(step);
    waitedMs += step;
    load = read();
  }
  return { ok: true, load, waitedMs };
}

export { format as describeHostLoad };
