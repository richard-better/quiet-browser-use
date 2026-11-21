/**
 * Running a batch's runs several at a time without overloading the shared machine: a pool that
 * starts items in their given order, at most `concurrency` at once, and a gate that holds each
 * start while the machine's load average is above a threshold.
 */
import os from "node:os";

/**
 * Runs `work` on every item, in order of start, at most `concurrency` at once. Before each start
 * it awaits `beforeStart`, which returns false to start nothing more: the items already started
 * finish, and the rest are never started. Resolves once every started item has finished.
 */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
  beforeStart: (item: T) => Promise<boolean> = async () => true,
) {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error(`Concurrency must be a whole number of at least 1, not ${concurrency}.`);
  let next = 0;
  let stopped = false;
  // One worker at a time decides on the next start, so items start in their order and the gate's
  // wait is never taken by two workers for one slot.
  let turn = Promise.resolve();
  const claim = () => {
    const claimed = turn.then(async () => {
      if (stopped || next >= items.length) return undefined;
      const item = items[next]!;
      if (!(await beforeStart(item))) {
        stopped = true;
        return undefined;
      }
      next++;
      return { item };
    });
    turn = claimed.then(
      () => {},
      () => {},
    );
    return claimed;
  };
  const worker = async () => {
    for (let claimed = await claim(); claimed; claimed = await claim()) await work(claimed.item);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

/**
 * Resolves once the 1-minute load average is at most `maxLoad`, checking every `intervalMs`, or
 * at once when `signal` aborts. Calls `onWait` with the load the first time it has to wait.
 */
export async function waitForLoad(options: {
  maxLoad: number;
  signal: AbortSignal;
  onWait?: (load: number) => void;
  load?: () => number;
  intervalMs?: number;
}) {
  const load = options.load ?? (() => os.loadavg()[0]!);
  let waited = false;
  for (let current = load(); current > options.maxLoad; current = load()) {
    if (options.signal.aborted) return;
    if (!waited) options.onWait?.(current);
    waited = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, options.intervalMs ?? 5_000);
      function done() {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", done);
        resolve();
      }
      options.signal.addEventListener("abort", done, { once: true });
    });
  }
}

/**
 * A limit on work going on at once, for work that does not start in a fixed order: `limit(work)`
 * runs `work` once fewer than `concurrency` are running, first come first served.
 */
export function limiter(concurrency: number) {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error(`Concurrency must be a whole number of at least 1, not ${concurrency}.`);
  let running = 0;
  const waiting: (() => void)[] = [];
  return async function limit<T>(work: () => Promise<T>): Promise<T> {
    if (running >= concurrency) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await work();
    } finally {
      // A finished slot passes straight to the next waiter, so `running` counts it throughout.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
