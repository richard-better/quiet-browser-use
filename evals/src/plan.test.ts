import { expect, test } from "bun:test";
import { callsPerRun, parsePart, schedule, type PlannedRun } from "./plan";

const arms = ["quiet", "browser-use", "browser-use-pi"] as const;
const scenarios = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
const key = (run: PlannedRun) => `${run.repetition} ${run.scenario} ${run.arm}`;

test("a part's runs are disjoint from the other parts', and together they are the whole schedule", () => {
  const whole = schedule({ arms, scenarios, repetitions: 2 });
  const parts = [1, 2, 3].map((index) =>
    schedule({ arms, scenarios, repetitions: 2, part: { index, count: 3 } }),
  );
  const all = parts.flat();
  expect(new Set(all.map((run) => run.index)).size).toBe(whole.length);
  expect(all.map(key).toSorted()).toEqual(whole.map(key).toSorted());
  // Each run keeps its place in the whole schedule, so a name means the same run in every part.
  const byIndex = new Map(whole.map((run) => [run.index, run]));
  for (const run of all)
    expect(byIndex.get(run.index)).toMatchObject({
      repetition: run.repetition,
      scenario: run.scenario,
    });
  // Without a part, and as part 1 of 1, it is the whole schedule.
  expect(schedule({ arms, scenarios, repetitions: 2, part: { index: 1, count: 1 } })).toEqual(
    whole,
  );
});

test("each part interleaves every arm and rotates which goes first, as the whole schedule does", () => {
  for (const index of [1, 2, 3]) {
    const part = schedule({ arms, scenarios, repetitions: 1, part: { index, count: 3 } });
    expect(part).toHaveLength(9);
    const blocks = [0, 3, 6].map((start) => part.slice(start, start + 3));
    for (const block of blocks) {
      expect(new Set(block.map((run) => run.scenario)).size).toBe(1);
      expect(block.map((run) => run.arm).toSorted()).toEqual([...arms].toSorted());
    }
    // Dealing every third block alone would put the same arm first in all of them.
    expect(new Set(blocks.map((block) => block[0]!.arm))).toEqual(new Set(arms));
    // Runs go in order of their index.
    expect(part.map((run) => run.index)).toEqual(
      part.map((run) => run.index).toSorted((a, b) => a - b),
    );
  }
  expect(
    schedule({ arms, scenarios, repetitions: 1, part: { index: 2, count: 3 } }).map(
      (run) => `${run.index} ${run.scenario}`,
    ),
  ).toEqual(["4 b", "5 b", "6 b", "13 e", "14 e", "15 e", "22 h", "23 h", "24 h"]);
});

test("--part takes index/count", () => {
  expect(parsePart("2/3")).toEqual({ index: 2, count: 3 });
  for (const bad of ["0/3", "4/3", "3", "a/b", "1/0"])
    expect(() => parsePart(bad)).toThrow("--part takes <index>/<count>");
});

test("Browse and Quiet's plain loops have exactly the same model call limit", () => {
  for (const arm of ["quiet", "browse-execute", "browse-plain"] as const)
    expect(callsPerRun(arm, 25)).toBe(25);
});
