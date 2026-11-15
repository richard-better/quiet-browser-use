import { test } from "node:test";
import assert from "node:assert/strict";
import { byFamily, summarize, type TrackAResult } from "./track-a-report";

function result(overrides: Partial<TrackAResult> & { backend: TrackAResult["backend"] }) {
  return {
    task: { id: "invoice-table-1", family: "invoice-table", split: "development" },
    repetition: 1,
    milliseconds: 5000,
    browserMilliseconds: 1000,
    grade: {
      acceptable: true,
      outcome: "verified",
      answerCorrect: true,
      effectsCorrect: true,
      evidenceCorrect: true,
      recoveryCalls: 0,
    },
    ...overrides,
  } satisfies TrackAResult;
}

test("each backend is counted on its own attempts, and a failure counts as its own outcome", () => {
  const [gemini, jev] = summarize([
    result({ backend: "gemini" }),
    result({
      backend: "gemini",
      milliseconds: 40_000,
      grade: undefined,
      failure: "provider-failure",
    }),
    result({
      backend: "jev",
      milliseconds: 4000,
      browserMilliseconds: 900,
      evaluationMilliseconds: [300, 500],
      writer: { calls: 2, cached: 1, milliseconds: 1200 },
    }),
  ]);
  assert.deepEqual(
    { attempts: gemini!.attempts, acceptable: gemini!.acceptable, outcomes: gemini!.outcomes },
    { attempts: 2, acceptable: 1, outcomes: { verified: 1, "provider-failure": 1 } },
  );
  assert.equal(jev!.medianDecisionMilliseconds, 500);
  assert.equal(jev!.textHelperCalls, 2);
  // Time outside the browser is reported for both; only `jev` measures its decisions directly.
  assert.equal(jev!.medianOutsideBrowserMilliseconds, 3100);
  assert.equal(gemini!.medianDecisionMilliseconds, null);
});

test("a family reports every backend that attempted it", () => {
  const families = byFamily([
    result({ backend: "gemini" }),
    result({ backend: "jev", grade: undefined, failure: "provider-failure" }),
    result({
      backend: "jev",
      task: { id: "canvas-1", family: "canvas", split: "development" },
      grade: {
        acceptable: false,
        outcome: "incorrect",
        answerCorrect: false,
        effectsCorrect: true,
        evidenceCorrect: false,
        recoveryCalls: 0,
      },
    }),
  ]);
  assert.deepEqual(
    families.map((entry) => entry.family),
    ["invoice-table", "canvas"],
  );
  assert.deepEqual(families[0]!.backends.jev, {
    acceptable: 0,
    attempts: 1,
    outcomes: ["provider-failure"],
    medianMilliseconds: 5000,
  });
  assert.deepEqual(Object.keys(families[1]!.backends), ["jev"]);
});
