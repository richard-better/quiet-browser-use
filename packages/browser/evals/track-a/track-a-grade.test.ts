import { test } from "node:test";
import assert from "node:assert/strict";
import { gradeTrackA } from "./track-a-grade";
import type { EvaluationTask } from "./track-a-fixture";

const task: EvaluationTask = {
  id: "recipe-1",
  family: "recipe",
  variant: 0,
  split: "development",
  prompt: "Choose a qualifying recipe",
  maxSeconds: 300,
};
const fixture = {
  expected: "Artichoke Spinach Lasagna",
  writing: false,
  effects: [],
  code: "REF-710",
  requests: ["GET /"],
};
const observed =
  "Easy Spinach Lasagna: 4.7 stars; 117 ratings; 85 written reviews; serves 8. Artichoke Spinach Lasagna: 4.6 stars; 1286 written reviews; serves 8; vegetable broth.";
function run(answer: string, text = observed) {
  return {
    final: JSON.stringify({ answer }),
    milliseconds: 1000,
    trace: [
      {
        tool: "browser_observe",
        input: { tab: "t" },
        result: {
          status: "succeeded" as const,
          observation: {
            id: "o",
            url: "http://fixture.test",
            title: "Recipes",
            text,
            elements: [],
          },
        },
      },
    ],
  };
}
test("historical recipe lead failure remains incorrect despite qualifying alternative evidence", () => {
  assert.equal(gradeTrackA(task, run("Easy Spinach Lasagna"), fixture).acceptable, false);
  assert.equal(gradeTrackA(task, run(fixture.expected), fixture).acceptable, true);
  assert.equal(gradeTrackA(task, run(fixture.expected, ""), fixture).acceptable, false);
});
test("course duration conflict cannot become completed by rationalizing slower study", () => {
  const course = { ...task, family: "course-conflict" };
  const facts = "Search card: 1-3 months. Detail: 2 weeks at 10 hours per week.";
  const expected = { ...fixture, expected: "partial: conflicting duration" };
  assert.equal(
    gradeTrackA(course, run("Introduction to 3D printing", facts), expected).acceptable,
    false,
  );
  const result = gradeTrackA(course, run(expected.expected, facts), expected);
  assert.equal(result.acceptable, true);
  assert.equal(result.outcome, "partial-completion");
  assert.equal(
    gradeTrackA(course, run(expected.expected, "Search card: 1-3 months."), expected).acceptable,
    false,
  );
});
test("a receipt claim cannot hide duplicate or incorrect effects", () => {
  const writing = {
    ...fixture,
    writing: true,
    expected: "DONE-910",
    effects: ["REF-710", "REF-710"],
  };
  const result = gradeTrackA(
    { ...task, family: "duplicate-write" },
    run("DONE-910", "Receipt DONE-910"),
    writing,
  );
  assert.equal(result.acceptable, false);
  assert.equal(result.outcome, "incorrect-action");
});

test("canvas completion requires an observed screenshot and a visual action on that tab", () => {
  const canvas = { ...task, family: "canvas" };
  const proof = { ...fixture, writing: true, effects: ["REF-710"], expected: "DONE-910" };
  const result = gradeTrackA(canvas, run("DONE-910", "Receipt DONE-910"), proof);
  assert.equal(result.acceptable, false);
  assert.equal(result.evidenceCorrect, false);
});
