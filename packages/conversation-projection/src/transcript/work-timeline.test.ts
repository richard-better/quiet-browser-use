import { test } from "node:test";
import assert from "node:assert/strict";
import { formatClockTime, formatWorkDuration } from "./work-timeline";

test("clock times use the device locale's preferred hour cycle", () => {
  const at = new Date(2026, 9, 1, 20, 5).getTime();
  assert.equal(
    formatClockTime(at),
    new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  );
});

test("work durations read in the largest units that fit", () => {
  assert.equal(formatWorkDuration(-1000), "0s");
  assert.equal(formatWorkDuration(53_400), "53s");
  assert.equal(formatWorkDuration(954_000), "15m 54s");
  assert.equal(formatWorkDuration(3_780_000), "1h 3m");
});
