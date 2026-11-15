import { expect, test } from "bun:test";
import { awaitHostCapacity, type HostLoad } from "./host-health";

const load = (perCore: number): HostLoad => ({ load1: perCore * 10, cpus: 10, perCore });

test("a quiet host starts at once", async () => {
  const result = await awaitHostCapacity({
    maxLoadPerCore: 1.5,
    maxWaitMs: 60_000,
    read: () => load(0.4),
    sleep: async () => {
      throw new Error("should not wait");
    },
  });
  expect(result).toMatchObject({ ok: true, waitedMs: 0 });
});

test("an overloaded host is rechecked until the load drops", async () => {
  const readings = [load(10), load(4), load(1)];
  const messages: string[] = [];
  const sleeps: number[] = [];
  const result = await awaitHostCapacity({
    maxLoadPerCore: 1.5,
    maxWaitMs: 20 * 60_000,
    read: () => readings.shift()!,
    sleep: async (ms) => void sleeps.push(ms),
    log: (message) => messages.push(message),
  });
  expect(result).toMatchObject({ ok: true, waitedMs: 60_000 });
  expect(sleeps).toEqual([30_000, 30_000]);
  expect(messages[0]).toContain("Host overloaded");
});

test("gives up when the load stays high for the whole wait", async () => {
  const sleeps: number[] = [];
  const result = await awaitHostCapacity({
    maxLoadPerCore: 1.5,
    maxWaitMs: 90_000,
    read: () => load(12),
    sleep: async (ms) => void sleeps.push(ms),
    log: () => undefined,
  });
  expect(result).toMatchObject({ ok: false, waitedMs: 90_000 });
  expect(sleeps).toEqual([30_000, 30_000, 30_000]);
});
