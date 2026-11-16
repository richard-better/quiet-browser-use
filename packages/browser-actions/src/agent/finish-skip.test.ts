import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { appliesState, skipFinishCheck } from "./finish-skip";

type FinishSkip = Parameters<typeof skipFinishCheck>[0];

const lookup: FinishSkip = {
  task: "What does the Gatwick Express ticket cost and when does it leave?",
  answer: "The Gatwick Express ticket costs £19.50 and leaves at 07:10.",
  reported: 1,
  verified: ["Gatwick Express 07:10 £19.50"],
  pageText: "Gatwick Express 07:10 £19.50 Southern 07:25 £15.00",
  applied: false,
  checksRun: 0,
};

describe("skipping the finish check", () => {
  test("skips a read-only lookup whose values are all in verified evidence", () => {
    assert.deepEqual(skipFinishCheck(lookup), { skip: true });
  });

  test("accepts a value shown on the current page rather than in the quote", () => {
    assert.deepEqual(skipFinishCheck({ ...lookup, verified: ["Gatwick Express £19.50"] }), {
      skip: true,
    });
  });

  for (const [name, change, reason] of [
    [
      "a value without support",
      { answer: "The ticket costs £21.00 and leaves at 07:10." },
      "unsupported-value",
    ],
    [
      "a URL without support",
      { answer: "Gatwick Express 07:10 £19.50 at https://x.example/a" },
      "unsupported-value",
    ],
    ["dropped evidence", { reported: 2 }, "evidence-dropped"],
    ["no evidence", { reported: 0, verified: [] }, "no-evidence"],
    ["an answer without concrete values", { answer: "it is cheap" }, "no-values"],
    ["a step that set state", { applied: true }, "state-applied"],
    ["a task that sorts or filters", { task: "Find the cheapest ticket." }, "task-selects"],
    ["the retry path", { checksRun: 1 }, "retry"],
  ] satisfies [string, Partial<FinishSkip>, string][])
    test(`runs the check for ${name}`, () => {
      assert.deepEqual(skipFinishCheck({ ...lookup, ...change }), { skip: false, reason });
    });

  test("tells state-setting steps from reading ones", () => {
    assert.equal(appliesState({ type: "click", ref: "e1" }, "link"), false);
    assert.equal(appliesState({ type: "click", ref: "e1" }, "button"), true);
    assert.equal(appliesState({ type: "click", ref: "e1" }, undefined), true);
    assert.equal(
      appliesState({ type: "type", ref: "e1", text: "x", submit: true }, "searchbox"),
      false,
    );
    assert.equal(
      appliesState({ type: "type", ref: "e1", text: "x", submit: false }, "textbox"),
      true,
    );
    assert.equal(appliesState({ type: "select", ref: "e1", values: ["a"] }, "combobox"), true);
    assert.equal(appliesState({ type: "scroll", direction: "down" }, undefined), false);
    assert.equal(appliesState({ type: "navigate", url: "https://a.example/" }, undefined), false);
  });
});
