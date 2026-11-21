import { expect, test } from "bun:test";
import { limiter, runPool, waitForLoad } from "./pool";

/** A promise and the function that settles it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

test("the pool starts items in order and never runs more than its concurrency at once", async () => {
  const gates = Array.from({ length: 7 }, gate);
  const started: number[] = [];
  let running = 0;
  let most = 0;
  const pool = runPool([0, 1, 2, 3, 4, 5, 6], 3, async (item) => {
    started.push(item);
    most = Math.max(most, ++running);
    await gates[item]!.opened;
    running--;
  });
  await Bun.sleep(10);
  expect(started).toEqual([0, 1, 2]);
  // A slot freed by a later item goes to the next item in order.
  gates[2]!.open();
  await Bun.sleep(10);
  expect(started).toEqual([0, 1, 2, 3]);
  for (const { open } of gates) open();
  await pool;
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(most).toBe(3);
});

test("a refusal before a start stops new starts and lets the started items finish", async () => {
  const finished: number[] = [];
  const release = gate();
  const pool = runPool(
    [0, 1, 2, 3, 4],
    2,
    async (item) => {
      await release.opened;
      finished.push(item);
    },
    async (item) => item < 2,
  );
  await Bun.sleep(10);
  release.open();
  await pool;
  expect(finished.toSorted()).toEqual([0, 1]);
});

test("the load gate waits while the load is above the threshold, and not when stopped", async () => {
  const loads = [40, 35, 31, 30, 50];
  const waits: number[] = [];
  await waitForLoad({
    maxLoad: 30,
    signal: new AbortController().signal,
    load: () => loads.shift()!,
    onWait: (load) => waits.push(load),
    intervalMs: 1,
  });
  // It waited through 40, 35 and 31, said so once, and started at 30.
  expect(waits).toEqual([40]);
  expect(loads).toEqual([50]);

  const stopping = new AbortController();
  const waiting = waitForLoad({
    maxLoad: 30,
    signal: stopping.signal,
    load: () => 100,
    intervalMs: 60_000,
  });
  stopping.abort();
  await waiting;
});

test("a limiter runs at most its concurrency at once, first come first served", async () => {
  const limit = limiter(2);
  const gates = Array.from({ length: 4 }, gate);
  const started: number[] = [];
  let running = 0;
  let most = 0;
  const all = gates.map((g, item) =>
    limit(async () => {
      started.push(item);
      most = Math.max(most, ++running);
      await g.opened;
      running--;
      return item;
    }),
  );
  await Bun.sleep(10);
  expect(started).toEqual([0, 1]);
  gates[1]!.open();
  await Bun.sleep(10);
  expect(started).toEqual([0, 1, 2]);
  for (const { open } of gates) open();
  expect(await Promise.all(all)).toEqual([0, 1, 2, 3]);
  expect(most).toBe(2);
  // A failed work frees its slot too.
  await expect(limit(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
  expect(await limit(async () => "after")).toBe("after");
});
