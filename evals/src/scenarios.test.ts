import { expect, test } from "bun:test";
import { environmentText } from "./evidence";
import { schedule, spendPlan } from "./plan";
import { SCENARIOS, scenarioOfText, scenarioTasks, startScenario, taskFor } from "./scenarios";

test("the evidence is what the environment showed the model, never what the model wrote", () => {
  const text = environmentText({
    input: [
      { role: "user", content: [{ type: "input_text", text: "The task." }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "I guess €42.00." }] },
      { role: "assistant", content: [{ type: "output_text", text: "Maybe €42.00?" }] },
      { type: "function_call", name: "observe", arguments: '{"guess":"€42.00"}' },
      { type: "function_call_output", output: "September €13.00" },
      { type: "function_call_output", output: [{ type: "input_text", text: "Receipt: DONE-910" }] },
      { type: "message", role: "developer", content: "A developer note." },
    ],
  });
  expect(text).toEqual(["The task.", "September €13.00", "Receipt: DONE-910", "A developer note."]);
});

// That no task text holds the evidence its grade asks for is tested in grade.test.ts.
test("every task text starts its agent at the fixture and names its own family", async () => {
  for (const scenario of SCENARIOS)
    for (const split of ["development", "held-out"] as const)
      for (const task of scenarioTasks(scenario, split)) {
        const run = await startScenario(task);
        try {
          expect(run.text).toContain(`Start at ${run.fixture.origin}.`);
          expect(scenarioOfText(run.text)).toBe(scenario);
        } finally {
          await run.fixture.close();
        }
      }
});

test("repetitions take the development variants in turn and the held-out one alone", () => {
  expect(
    [1, 2, 3, 4].map((repetition) => taskFor("invoice-table", "development", repetition).id),
  ).toEqual(["invoice-table-1", "invoice-table-2", "invoice-table-3", "invoice-table-1"]);
  expect(taskFor("shadow-form", "held-out", 2).id).toBe("shadow-form-4");
});

test("a right answer seen by the model is graded verified, and a guess is not", async () => {
  const run = await startScenario(taskFor("invoice-table", "development", 1));
  try {
    const answer = JSON.stringify({ answer: run.fixture.expected });
    const seen = run.grade({
      final: answer,
      milliseconds: 1_000,
      environment: [`September ${run.fixture.expected}`],
    });
    expect(seen).toMatchObject({ acceptable: true, outcome: "verified" });
    const guessed = run.grade({
      final: answer,
      milliseconds: 1_000,
      environment: ["Nothing here."],
    });
    expect(guessed).toMatchObject({
      acceptable: false,
      outcome: "unverified",
      answerCorrect: true,
    });
    const late = run.grade({
      final: answer,
      milliseconds: 1_000,
      failure: "timeout",
      environment: [],
    });
    expect(late).toMatchObject({ acceptable: false, outcome: "timeout" });
  } finally {
    await run.fixture.close();
  }
});

test("runs interleave and every arm goes first equally often", () => {
  const runs = schedule({
    arms: ["quiet", "browser-use", "browser-use-pi"],
    scenarios: ["invoice-table", "shadow-form"],
    repetitions: 3,
  });
  expect(runs).toHaveLength(18);
  expect(runs.slice(0, 6).map((run) => `${run.scenario}/${run.arm}`)).toEqual([
    "invoice-table/quiet",
    "invoice-table/browser-use",
    "invoice-table/browser-use-pi",
    "shadow-form/browser-use",
    "shadow-form/browser-use-pi",
    "shadow-form/quiet",
  ]);
  const first = runs.filter((_, index) => index % 3 === 0).map((run) => run.arm);
  for (const arm of ["quiet", "browser-use", "browser-use-pi"])
    expect(first.filter((name) => name === arm)).toHaveLength(2);
  // Quiet's loop stops at its step limit; the competitors may take one delivery repair after it.
  expect(spendPlan(runs, "gpt-6.1-sol", 25)).toEqual([
    { model: "gpt-6.1-sol", calls: 6 * 25 + 12 * 26, inputTokens: 20_000, outputTokens: 1_500 },
  ]);
});
