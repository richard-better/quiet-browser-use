import { expect, test } from "bun:test";
import { isThreadBackgroundBorn } from "./threads";
import { QUIET_THREAD_ENDINGS_MAX, quietThreadSummarySchema } from "./thread-summary";

test("a thread's activity names its run's current line and how its background runs ended", () => {
  const activity = {
    messageCount: 2,
    run: { id: "run-1", status: "running", startedAt: 1, updatedAt: 2, activity: "Reading a file" },
    endings: [
      { runId: "run-0", outcome: "reached-out", summary: "Three meetings today.", at: 3 },
      { runId: "run-00", outcome: "silent", at: 2 },
    ],
  };
  expect(quietThreadSummarySchema.parse(activity)).toEqual(activity);
  // An outcome a newer runtime adds does not make an older client reject the whole thread.
  expect(
    quietThreadSummarySchema.parse({
      messageCount: 0,
      endings: [{ runId: "run-0", outcome: "parked", at: 3 }],
    }).endings?.[0]?.outcome,
  ).toBe("unknown");
});

test("a thread lists at most its newest endings", () => {
  const endings = Array.from({ length: QUIET_THREAD_ENDINGS_MAX + 1 }, (_, index) => ({
    runId: `run-${index}`,
    outcome: "silent",
    at: index,
  }));
  expect(quietThreadSummarySchema.safeParse({ messageCount: 0, endings }).success).toBe(false);
});

test("work Quiet or a schedule or helper started is background work, the owner's chats are not", () => {
  expect(isThreadBackgroundBorn({ activity: { origin: "schedule" } })).toBe(true);
  expect(isThreadBackgroundBorn({ activity: { origin: "helper" } })).toBe(true);
  expect(isThreadBackgroundBorn({ activity: { origin: "quiet" } })).toBe(true);
  expect(isThreadBackgroundBorn({ activity: { origin: "owner" } })).toBe(false);
  expect(isThreadBackgroundBorn({})).toBe(false);
});
