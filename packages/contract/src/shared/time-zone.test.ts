import { expect, test } from "bun:test";
import {
  formatInstantInTimeZone,
  instantFromWallClock,
  timeZoneOffsetMinutes,
  timeZoneSchema,
} from "./time-zone";

const wallClock = (value: string) => Date.parse(`${value}Z`);
const budapest = (value: string) =>
  new Date(instantFromWallClock(wallClock(value), "Europe/Budapest")).toISOString();

test("converts Budapest wall-clock times across both DST changes", () => {
  expect(budapest("2026-09-19T18:00:00")).toBe("2026-09-19T16:00:00.000Z");
  expect(budapest("2026-12-01T07:00:00")).toBe("2026-12-01T06:00:00.000Z");
  // 02:30 on the last Sunday of October happens twice; either instant is 02:30 local.
  expect(
    formatInstantInTimeZone(
      instantFromWallClock(wallClock("2026-10-25T02:30:00"), "Europe/Budapest"),
      "Europe/Budapest",
    ).slice(0, 19),
  ).toBe("2026-10-25T02:30:00");
  // 02:30 on the last Sunday of March does not exist and moves an hour later.
  expect(budapest("2026-03-29T02:30:00")).toBe("2026-03-29T01:30:00.000Z");
});

test("formats instants with their local offset, including half hours", () => {
  const instant = Date.parse("2026-09-17T11:55:29.500Z");
  expect(formatInstantInTimeZone(instant, "Europe/Budapest")).toBe("2026-09-17T13:55:29+02:00");
  expect(formatInstantInTimeZone(instant, "America/St_Johns")).toBe("2026-09-17T09:25:29-02:30");
  expect(formatInstantInTimeZone(instant, "Asia/Kolkata")).toBe("2026-09-17T17:25:29+05:30");
  expect(timeZoneOffsetMinutes("UTC", instant)).toBe(0);
});

test("accepts zone names Intl knows and rejects the rest", () => {
  expect(timeZoneSchema.safeParse("Europe/Budapest").success).toBe(true);
  expect(timeZoneSchema.safeParse("UTC").success).toBe(true);
  expect(timeZoneSchema.safeParse("Mars/Olympus_Mons").success).toBe(false);
  expect(timeZoneSchema.safeParse("").success).toBe(false);
});
