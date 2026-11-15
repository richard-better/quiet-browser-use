import { z } from "zod";

function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** A time zone name the runtime's Intl accepts, normally IANA such as Europe/Budapest. */
export const timeZoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(isTimeZone, "Use an IANA time zone name such as Europe/Budapest.");

const partsFormat = new Map<string, Intl.DateTimeFormat>();
function wallClock(timeZone: string, instant: number) {
  let format = partsFormat.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsFormat.set(timeZone, format);
  }
  const parts = Object.fromEntries(
    format.formatToParts(instant).map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(
    parts.year ?? 1970,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
}

/** The zone's offset from UTC at `instant`, in minutes (120 for Budapest in summer). */
export function timeZoneOffsetMinutes(timeZone: string, instant: number) {
  const whole = Math.floor(instant / 1000) * 1000;
  return Math.round((wallClock(timeZone, whole) - whole) / 60_000);
}

/** "+02:00" for an offset in minutes. */
export function formatUtcOffset(minutes: number) {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

/** The instant as local time with its offset, such as 2026-09-19T18:00:00+02:00. */
export function formatInstantInTimeZone(instant: number, timeZone: string) {
  const offset = timeZoneOffsetMinutes(timeZone, instant);
  const local = new Date(Math.floor(instant / 1000) * 1000 + offset * 60_000);
  return `${local.toISOString().slice(0, 19)}${formatUtcOffset(offset)}`;
}

/**
 * The instant a wall-clock time in `timeZone` names. `wallClockAsUtc` is that wall-clock time
 * read as if it were UTC. A time skipped by a DST change resolves to the hour after the change.
 */
export function instantFromWallClock(wallClockAsUtc: number, timeZone: string) {
  const first = wallClockAsUtc - timeZoneOffsetMinutes(timeZone, wallClockAsUtc) * 60_000;
  return wallClockAsUtc - timeZoneOffsetMinutes(timeZone, first) * 60_000;
}
