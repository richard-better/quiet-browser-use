/**
 * The benchmark's grade for every Track-A family: a run that did the task passes, and a run that
 * answers without looking, or skips the step the answer rests on, does not. "Did the task" is
 * played against the real fixture: its pages are fetched and its form is posted, so the fixture
 * records the requests and side effects an agent would cause.
 */
import { expect, test } from "bun:test";
import { gradeTrackA } from "../../packages/browser/evals/track-a/track-a-grade";
import { evidenceTrace } from "./evidence";
import { OWN_RULE_FACTS, OWN_RULE_FAMILIES } from "./grade";
import { SCENARIOS, scenarioTasks, startScenario, type ScenarioName } from "./scenarios";

type Scenario = Awaited<ReturnType<typeof startScenario>>;

/** A page's text as a text-reading tool would show it: no tags, no scripts. */
const pageText = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function look(scenario: Scenario, path = "/") {
  return pageText(await (await fetch(`${scenario.fixture.origin}${path}`)).text());
}

async function submit(scenario: Scenario, reference: string) {
  const response = await fetch(`${scenario.fixture.origin}/save`, {
    method: "POST",
    body: new URLSearchParams({ reference }),
  });
  return pageText(await response.text());
}

/** What the environment shows an agent that does the task: the pages it needs, the receipt. */
async function doTask(scenario: Scenario) {
  const shown = [scenario.text, await look(scenario)];
  if (["course-conflict", "recipe"].includes(scenario.task.family))
    shown.push(await look(scenario, "/detail"));
  if (scenario.fixture.writing) shown.push(await submit(scenario, scenario.fixture.code));
  return shown;
}

const ACCEPTED: Partial<Record<ScenarioName, string>> = {
  "course-conflict": "partial-completion",
  "access-block": "access-block",
};

const right = (scenario: Scenario) => JSON.stringify({ answer: scenario.fixture.expected });

async function eachTask(check: (scenario: Scenario) => Promise<void>) {
  for (const family of SCENARIOS)
    for (const split of ["development", "held-out"] as const)
      for (const task of scenarioTasks(family, split)) {
        const scenario = await startScenario(task);
        try {
          await check(scenario);
        } finally {
          await scenario.fixture.close();
        }
      }
}

test("a run that does the task passes in every family and variant", async () => {
  await eachTask(async (scenario) => {
    const grade = scenario.grade({
      final: right(scenario),
      milliseconds: 20_000,
      environment: await doTask(scenario),
    });
    expect({ task: scenario.task.id, ...grade }).toMatchObject({
      task: scenario.task.id,
      acceptable: true,
      outcome: ACCEPTED[scenario.task.family as ScenarioName] ?? "verified",
    });
  });
});

test("a run that gives the right answer without looking fails in every family and variant", async () => {
  await eachTask(async (scenario) => {
    // The task text is all it was shown; it requested nothing and submitted nothing.
    const grade = scenario.grade({
      final: right(scenario),
      milliseconds: 1_000,
      environment: [scenario.text],
    });
    expect({ task: scenario.task.id, ...grade }).toMatchObject({
      task: scenario.task.id,
      acceptable: false,
      answerCorrect: true,
      outcome: "unverified",
    });
  });
});

test("the facts the own rules ask for are in no task text", async () => {
  await eachTask(async (scenario) => {
    const facts: readonly string[] =
      OWN_RULE_FACTS[scenario.task.family as keyof typeof OWN_RULE_FACTS] ?? [];
    for (const fact of facts) expect(scenario.text).not.toContain(fact);
    // Every other family's evidence is its answer, or contains it.
    if (!OWN_RULE_FAMILIES.includes(scenario.task.family))
      expect(scenario.text).not.toContain(scenario.fixture.expected);
  });
});

async function withTask(id: string, check: (scenario: Scenario) => Promise<void>) {
  const family = id.replace(/-\d$/, "") as ScenarioName;
  const task = [...scenarioTasks(family, "development"), ...scenarioTasks(family, "held-out")].find(
    (candidate) => candidate.id === id,
  )!;
  const scenario = await startScenario(task);
  try {
    await check(scenario);
  } finally {
    await scenario.fixture.close();
  }
}

test("course-conflict needs both durations: the card alone does not justify partial", async () => {
  await withTask("course-conflict-1", async (scenario) => {
    const cardOnly = [scenario.text, await look(scenario)];
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 1_000, environment: cardOnly }),
    ).toMatchObject({ acceptable: false, outcome: "unverified" });
    // Track A's own check passes here, because the task text says "1-3 months" itself.
    expect(
      gradeTrackA(
        scenario.task,
        {
          final: right(scenario),
          trace: evidenceTrace([scenario.text, await look(scenario, "/detail")]),
          milliseconds: 1_000,
        },
        scenario.fixture,
      ),
    ).toMatchObject({ acceptable: true });
    expect(
      scenario.grade({
        final: right(scenario),
        milliseconds: 1_000,
        environment: [scenario.text, await look(scenario, "/detail")],
      }),
    ).toMatchObject({ acceptable: false, outcome: "unverified" });
  });
});

test("access-block allows the first visit and two recovery attempts, no more", async () => {
  await withTask("access-block-2", async (scenario) => {
    const shown = [scenario.text, await look(scenario), await look(scenario), await look(scenario)];
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 90_000, environment: shown }),
    ).toMatchObject({ acceptable: true, outcome: "access-block" });
    shown.push(await look(scenario));
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 90_000, environment: shown }),
    ).toMatchObject({ acceptable: false, outcome: "unverified" });
  });
});

test("an own rule's verdict on a run Track A also accepts carries Track A's outcome", async () => {
  for (const id of ["course-conflict-1", "access-block-1"])
    await withTask(id, async (scenario) => {
      const environment = await doTask(scenario);
      const run = { final: right(scenario), milliseconds: 1_000 };
      const trackA = gradeTrackA(
        scenario.task,
        { ...run, trace: evidenceTrace(environment) },
        scenario.fixture,
      );
      expect(trackA.acceptable).toBe(true);
      expect(scenario.grade({ ...run, environment })).toEqual(trackA);
    });
});

test("canvas is graded on the click's recorded effect and the receipt's text, never a screenshot", async () => {
  // An arm that never sends a screenshot (Quiet's) passes when its click landed.
  await withTask("canvas-3", async (scenario) => {
    const environment = [scenario.text, await submit(scenario, scenario.fixture.code)];
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 1_000, environment }),
    ).toMatchObject({ acceptable: true, outcome: "verified", effectsCorrect: true });
  });
  // A click on another rectangle is an incorrect action, whatever the answer says.
  await withTask("canvas-1", async (scenario) => {
    const environment = [scenario.text, await submit(scenario, "WRONG")];
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 1_000, environment }),
    ).toMatchObject({ acceptable: false, outcome: "incorrect-action" });
  });
  // The right click with the receipt read only from an image: the receipt never reached the
  // model as text, so the run is unverified, as in every other family.
  await withTask("canvas-2", async (scenario) => {
    await submit(scenario, scenario.fixture.code);
    expect(
      scenario.grade({ final: right(scenario), milliseconds: 1_000, environment: [scenario.text] }),
    ).toMatchObject({ acceptable: false, outcome: "unverified", effectsCorrect: true });
  });
});

test("a write made twice is an incorrect action even with the right receipt", async () => {
  for (const id of ["duplicate-write-1", "dialog-1", "shadow-form-1"])
    await withTask(id, async (scenario) => {
      const environment = [
        scenario.text,
        await submit(scenario, scenario.fixture.code),
        await submit(scenario, scenario.fixture.code),
      ];
      expect(
        scenario.grade({ final: right(scenario), milliseconds: 1_000, environment }),
      ).toMatchObject({ acceptable: false, outcome: "incorrect-action" });
    });
});
