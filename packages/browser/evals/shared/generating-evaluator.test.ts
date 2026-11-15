import { test } from "node:test";
import assert from "node:assert/strict";
import { generatedAnswers } from "./generating-evaluator";

test("an operation and its targets are normalised against the options that were offered", () => {
  const questions = {
    operation: { type: "choice" as const, instructions: "", criteria: { CLICK: "", WAIT: "" } },
    click_target: { type: "choice" as const, instructions: "", criteria: { "1": "", "2": "" } },
  };
  const answers = generatedAnswers(
    { operation: "CLICK: press a control", click_target: "2: button: Submit", confidence: 0.8 },
    questions,
  );
  assert.deepEqual(answers.operation, {
    type: "choice",
    choice: "CLICK",
    probabilities: { CLICK: 0.8 },
  });
  assert.deepEqual(answers.click_target, { type: "choice", choice: "2" });

  // A target named without a colon still resolves to the same option.
  const spaced = generatedAnswers(
    { operation: "CLICK", click_target: "2 button: Submit", confidence: 0.8 },
    questions,
  );
  assert.deepEqual(spaced.click_target, { type: "choice", choice: "2" });
});

test("a boolean answered as a word or a probability becomes a probability", () => {
  assert.deepEqual(generatedAnswers({ operation: "WAIT", goal_complete: true }).goal_complete, {
    type: "boolean",
    probability: 1,
  });
  assert.deepEqual(generatedAnswers({ operation: "WAIT", consequential: 0.4 }).consequential, {
    type: "boolean",
    probability: 0.4,
  });
});
