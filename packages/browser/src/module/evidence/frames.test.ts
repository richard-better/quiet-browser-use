import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameBudget, frameWindowMs, tabFrameBytes, type EvidenceFrame } from "./frames";

const frame = (at: number, bytes = 10): EvidenceFrame => ({
  data: Buffer.alloc(bytes),
  at,
  width: 1,
  height: 1,
});

test("a frame closer than 250 ms to the last kept frame is dropped", () => {
  const buffer = new FrameBudget().buffer();
  assert.equal(buffer.push(frame(1000), buffer.epoch), true);
  assert.equal(buffer.push(frame(1249), buffer.epoch), false);
  assert.equal(buffer.push(frame(1250), buffer.epoch), true);
  assert.deepEqual(
    buffer.take(1250).map((kept) => kept.at),
    [1000, 1250],
  );
});

test("take returns the last minute and leaves the buffer intact", () => {
  const budget = new FrameBudget();
  const buffer = budget.buffer();
  const start = 1_000_000;
  for (let at = start; at <= start + 120_000; at += 1000) buffer.push(frame(at), buffer.epoch);
  const now = start + 120_000;
  const taken = buffer.take(now);
  assert.equal(taken.length, 61);
  assert.ok(taken.every((kept) => now - kept.at <= frameWindowMs));
  assert.equal(buffer.take(now).length, 61);
  assert.ok(buffer.bytes > 0);
});

test("take trims frames older than the window relative to the time asked for", () => {
  const buffer = new FrameBudget().buffer();
  buffer.push(frame(0), buffer.epoch);
  buffer.push(frame(10_000), buffer.epoch);
  assert.deepEqual(
    buffer.take(frameWindowMs + 5_000).map((kept) => kept.at),
    [10_000],
  );
  assert.equal(buffer.bytes, 10);
});

test("a tab keeps at most 12 MiB, dropping its oldest frames first", () => {
  const buffer = new FrameBudget().buffer();
  const size = 1024 * 1024;
  for (let index = 0; index < 20; index++) buffer.push(frame(index * 300, size), buffer.epoch);
  assert.ok(buffer.bytes <= tabFrameBytes);
  assert.equal(buffer.bytes, tabFrameBytes);
  const kept = buffer.take(19 * 300);
  assert.equal(kept[0]!.at, (20 - 12) * 300);
});

test("the budget trims the oldest frames of the largest buffer when over the global limit", () => {
  const budget = new FrameBudget(100);
  const small = budget.buffer();
  const large = budget.buffer();
  small.push(frame(0, 20), small.epoch);
  for (let at = 0; at <= 4000; at += 1000) large.push(frame(at, 30), large.epoch);
  assert.ok(budget.bytes <= 100);
  assert.equal(small.bytes, 20, "the smaller buffer keeps its frame");
  assert.deepEqual(
    large.take(4000).map((kept) => kept.at),
    [3000, 4000],
    "the largest buffer loses its oldest frames first",
  );
});

test("the budget stops trimming once it is within the limit", () => {
  const budget = new FrameBudget(100);
  const first = budget.buffer();
  const second = budget.buffer();
  first.push(frame(0, 40), first.epoch);
  first.push(frame(1000, 40), first.epoch);
  second.push(frame(0, 40), second.epoch);
  assert.equal(budget.bytes, 80);
  assert.equal(first.bytes, 40);
  assert.equal(second.bytes, 40);
});

test("frames from an older epoch are dropped after bump", () => {
  const buffer = new FrameBudget().buffer();
  const captured = buffer.epoch;
  assert.equal(buffer.push(frame(0), captured), true);
  buffer.bump();
  assert.equal(buffer.epoch, captured + 1);
  assert.equal(buffer.bytes, 0);
  assert.equal(buffer.push(frame(5000), captured), false, "a late frame from before the pause");
  assert.equal(buffer.bytes, 0);
  assert.equal(buffer.push(frame(5000), buffer.epoch), true);
  assert.deepEqual(
    buffer.take(5000).map((kept) => kept.at),
    [5000],
  );
});

test("the interval check restarts after bump, so the first frame of a new epoch is kept", () => {
  const buffer = new FrameBudget().buffer();
  buffer.push(frame(1000), buffer.epoch);
  buffer.bump();
  assert.equal(buffer.push(frame(1010), buffer.epoch), true);
});

test("clear empties the buffer without changing the epoch", () => {
  const buffer = new FrameBudget().buffer();
  const epoch = buffer.epoch;
  buffer.push(frame(0, 25), epoch);
  buffer.clear();
  assert.equal(buffer.bytes, 0);
  assert.equal(buffer.epoch, epoch);
  assert.equal(buffer.push(frame(10), epoch), true);
});

test("a disposed buffer no longer counts against the budget", () => {
  const budget = new FrameBudget(100);
  const disposed = budget.buffer();
  disposed.push(frame(0, 80), disposed.epoch);
  disposed.dispose();
  const kept = budget.buffer();
  kept.push(frame(0, 80), kept.epoch);
  assert.equal(budget.bytes, 80);
  assert.equal(kept.bytes, 80);
});
