import { expect, test } from "bun:test";
import { goalProgressText, quietClientThreadGoalSchema, quietThreadGoalSchema } from "./threads";
import {
  quietGoalCompleteInputSchema,
  quietGoalSetInputSchema,
  quietGoalUpdateInputSchema,
} from "./agent-tools";

test("a goal from before done-checks still parses, and a client reads a setter it does not know", () => {
  const older = { text: "Ship", status: "active", updatedAt: 1 };
  expect(quietThreadGoalSchema.parse(older)).toEqual(older);
  expect(
    quietClientThreadGoalSchema.parse({
      ...older,
      setBy: "schedule",
      check: "The build is on TestFlight.",
      progress: { done: 88, total: 300, at: 2 },
      evidence: [{ label: "TestFlight build 42", url: "testflight://42" }],
    }),
  ).toMatchObject({ setBy: "unknown", evidence: [{ label: "TestFlight build 42" }] });
});

test("goal progress reads as counts done of the total", () => {
  expect(goalProgressText({ done: 88, total: 300, remaining: 212, at: 1 })).toBe("88 of 300 done");
  expect(goalProgressText({ total: 300, at: 1 })).toBe("0 of 300 done");
  expect(goalProgressText({ done: 4, remaining: 3, at: 1 })).toBe("4 done, 3 remaining");
  expect(goalProgressText({ note: "Searching Lisbon", at: 1 })).toBeUndefined();
  expect(goalProgressText(undefined)).toBeUndefined();
});

test("Quiet's own goal has a check and at most 50 turns", () => {
  const goal = { text: "Search every pair", check: "A table of 300 pairs" };
  expect(quietGoalSetInputSchema.safeParse({ ...goal, maxTurns: 50 }).success).toBe(true);
  expect(quietGoalSetInputSchema.safeParse({ ...goal, maxTurns: 51 }).success).toBe(false);
  expect(quietGoalSetInputSchema.safeParse({ text: goal.text, maxTurns: 5 }).success).toBe(false);
  expect(quietGoalUpdateInputSchema.safeParse({}).success).toBe(false);
  expect(quietGoalUpdateInputSchema.safeParse({ done: 3 }).success).toBe(true);
});

test("completing a goal needs at least one piece of evidence", () => {
  expect(quietGoalCompleteInputSchema.safeParse({ summary: "Done" }).success).toBe(false);
  expect(quietGoalCompleteInputSchema.safeParse({ summary: "Done", evidence: [] }).success).toBe(
    false,
  );
  expect(
    quietGoalCompleteInputSchema.safeParse({ summary: "Done", evidence: [{ label: "Report" }] })
      .success,
  ).toBe(true);
});
