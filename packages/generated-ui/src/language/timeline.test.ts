import { describe, expect, test } from "bun:test";
import {
  chipRows,
  dayNote,
  foldedHeading,
  laneLayout,
  proposalsAreTappable,
  sharedWindow,
  timelineDayLine,
  timelineDays,
  weekLayout,
} from "./timeline";

const day = (date: string, items: unknown[], note?: string) => ({
  date,
  items,
  note,
});
const busy = (start: string, end: string) => ({ start, end, kind: "busy" });

describe("timelineDays", () => {
  test("leaves out items that cannot be drawn and sorts by start", () => {
    const [view] = timelineDays([
      day("2026-10-13", [
        { start: "17:25", end: "17:55", kind: "pick", label: "17:25 DEXA" },
        { start: "25:00", kind: "option" },
        { start: "11:00", end: "10:00", kind: "busy" },
        busy("09:00", "09:30"),
      ]),
    ]);
    expect(view?.heading).toBe("Tue 13 Oct");
    expect(view?.items.map((item) => item.text)).toEqual(["Busy · 09:00-09:30", "17:25 DEXA"]);
  });

  test("keeps a pick's or option's ask and drops one on a busy block", () => {
    const [view] = timelineDays([
      day("2026-10-30", [
        { start: "17:00", end: "17:30", kind: "busy", ask: "Move it" },
        {
          start: "19:00",
          end: "21:00",
          kind: "pick",
          ask: "Book 19:00 at Rosenstein",
        },
        { start: "20:30", end: "22:30", kind: "option", ask: "  " },
      ]),
    ]);
    expect(view?.items.map((item) => item.ask)).toEqual([
      undefined,
      "Book 19:00 at Rosenstein",
      undefined,
    ]);
  });

  test("tolerates malformed days", () => {
    expect(timelineDays([])).toEqual([]);
    expect(timelineDays([{ date: 3 }, null])).toEqual([]);
  });
});

describe("windows", () => {
  const days = timelineDays([
    day("2026-10-13", [busy("10:00", "10:30"), busy("14:30", "15:00"), busy("16:00", "16:30")]),
    day("2026-10-15", [busy("10:00", "10:30"), busy("13:00", "14:00"), busy("18:00", "20:00")]),
  ]);

  test("the week view collapses an empty busy-only morning", () => {
    const layout = weekLayout(days);
    expect(layout.window).toEqual({ start: 13 * 60, end: 20 * 60 });
    expect(layout.collapsed).toEqual(["10:00-10:30", "10:00-10:30"]);
    expect(layout.visible.map((items) => items.length)).toEqual([2, 2]);
  });

  test("busy blocks of different days that overlap in the morning collapse together", () => {
    const mixed = timelineDays([
      day("2026-10-13", [busy("10:00", "10:30"), busy("14:30", "15:00")]),
      day("2026-10-29", [busy("10:00", "12:00"), busy("14:30", "15:30")]),
      day("2026-10-15", [busy("13:00", "14:00")]),
    ]);
    const layout = weekLayout(mixed);
    expect(layout.window.start).toBe(13 * 60);
    expect(layout.collapsed).toEqual(["10:00-10:30", "10:00-12:00", ""]);
  });

  test("nothing collapses without an empty leading span", () => {
    const close = timelineDays([
      day("2026-10-13", [busy("10:00", "10:30"), busy("11:00", "12:30")]),
    ]);
    const layout = weekLayout(close);
    expect(layout.window).toEqual({ start: 10 * 60, end: 13 * 60 });
    expect(layout.collapsed).toEqual([""]);
  });

  test("a pick before the gap is never collapsed", () => {
    const early = timelineDays([
      day("2026-10-13", [{ start: "08:10", end: "08:40", kind: "pick" }, busy("14:00", "15:00")]),
    ]);
    expect(weekLayout(early).window.start).toBe(8 * 60);
  });

  test("busy time after noon draws, so an evening agenda keeps the call before dinner", () => {
    const evening = timelineDays([
      day("2026-10-30", [
        {
          start: "17:00",
          end: "17:30",
          kind: "busy",
          label: "Call with Ilona",
        },
        {
          start: "19:00",
          end: "21:00",
          kind: "pick",
          label: "19:00 Rosenstein",
        },
      ]),
    ]);
    const layout = weekLayout(evening);
    expect(layout.window.start).toBe(17 * 60);
    expect(layout.collapsed).toEqual([""]);
    expect(layout.visible[0]?.map((item) => item.label)).toEqual([
      "Call with Ilona",
      "19:00 Rosenstein",
    ]);
  });

  test("strips share one axis over all items", () => {
    expect(sharedWindow(days)).toEqual({ start: 10 * 60, end: 20 * 60 });
    expect(sharedWindow([days[0]!])).toEqual({ start: 10 * 60, end: 17 * 60 });
  });
});

describe("foldedHeading", () => {
  const [friday] = timelineDays([day("2026-10-30", [])]);
  const [monday] = timelineDays([day("2026-10-12", [])]);

  test("keeps the weekday when the title does not name it", () => {
    expect(foldedHeading("Dinner", friday!)).toBe("Dinner, Fri 30 Oct");
    expect(foldedHeading("Friday evening", monday!)).toBe("Friday evening, Mon 12 Oct");
  });

  test("drops the weekday when the title names it, in full or short, in any case", () => {
    expect(foldedHeading("Friday evening", friday!)).toBe("Friday evening, 30 Oct");
    expect(foldedHeading("fri night", friday!)).toBe("fri night, 30 Oct");
    expect(foldedHeading("Dinner on FRIDAY", friday!)).toBe("Dinner on FRIDAY, 30 Oct");
  });

  test("a word that only starts with the weekday does not count", () => {
    expect(foldedHeading("Fridays are busy", friday!)).toBe("Fridays are busy, Fri 30 Oct");
  });
});

describe("laneLayout", () => {
  test("puts overlapping picks and options side by side and ignores busy time", () => {
    const [view] = timelineDays([
      day("2026-10-15", [
        busy("16:00", "16:30"),
        { start: "16:05", end: "16:35", kind: "pick" },
        { start: "16:25", end: "16:55", kind: "option" },
        { start: "18:00", end: "18:30", kind: "option" },
      ]),
    ]);
    const lanes = laneLayout(view?.items ?? []).map(({ item, lane, lanes }) => [
      item.startText,
      lane,
      lanes,
    ]);
    expect(lanes).toEqual([
      ["16:05", 0, 2],
      ["16:25", 1, 2],
      ["18:00", 0, 1],
    ]);
  });

  test("options without an end are chips, not lanes; a pick without an end still takes a span", () => {
    const [view] = timelineDays([
      day("2026-10-15", [
        { start: "16:00", kind: "option" },
        { start: "16:10", kind: "pick" },
        { start: "16:20", kind: "pick" },
      ]),
    ]);
    expect(laneLayout(view?.items ?? []).map((column) => column.lane)).toEqual([0, 1]);
  });
});

describe("busy text", () => {
  const text = (label?: string) =>
    timelineDays([day("2026-10-12", [{ ...busy("10:00", "10:30"), label }])])[0]?.items[0]?.text;

  test("always shows the range, with the label unless it is just Busy", () => {
    expect(text()).toBe("Busy · 10:00-10:30");
    expect(text("Busy")).toBe("Busy · 10:00-10:30");
    expect(text("busy")).toBe("Busy · 10:00-10:30");
    expect(text("Standup")).toBe("Standup · 10:00-10:30");
  });
});

describe("chipRows", () => {
  const option = (start: string) => ({ start, kind: "option" });
  const rows = (items: unknown[]) =>
    chipRows(timelineDays([day("2026-10-12", items)])[0]?.items ?? []).map((row) => [
      row.start,
      row.chips.map((chip) => chip.startText),
    ]);

  test("groups starts within an hour of the first into one row", () => {
    expect(
      rows([
        option("08:00"),
        option("08:20"),
        option("08:40"),
        option("09:00"),
        option("09:20"),
        option("12:00"),
        option("12:20"),
      ]),
    ).toEqual([
      [480, ["08:00", "08:20", "08:40", "09:00"]],
      [560, ["09:20"]],
      [720, ["12:00", "12:20"]],
    ]);
  });

  test("options with an end and picks are not chips", () => {
    expect(
      rows([
        { start: "08:00", end: "08:30", kind: "option" },
        { start: "08:10", kind: "pick" },
      ]),
    ).toEqual([]);
  });
});

describe("the live single-day case", () => {
  const live = timelineDays([
    day(
      "2026-10-12",
      [
        ...["08:00", "08:20", "08:40", "12:00", "12:20", "12:40"].map((start) => ({
          start,
          kind: "option",
        })),
        { ...busy("10:00", "10:30"), label: "Busy" },
        { ...busy("14:30", "15:00"), label: "Busy" },
      ],
      "All six starts are free",
    ),
  ]);

  test("the window runs from the first start to the last end, with half an hour for chips", () => {
    expect(weekLayout(live).window).toEqual({ start: 8 * 60, end: 15 * 60 });
    expect(sharedWindow([live[0]!])).toEqual({ start: 8 * 60, end: 15 * 60 });
  });

  test("chips at the end of the day extend the window by half an hour", () => {
    const late = timelineDays([day("2026-10-12", [{ start: "16:40", kind: "option" }])]);
    expect(sharedWindow([late[0]!])).toEqual({
      start: 16 * 60,
      end: 17 * 60 + 60,
    });
  });

  test("a block that ends off the hour ends the window on the next hour line", () => {
    const evening = timelineDays([
      day("2026-10-30", [{ start: "20:30", end: "22:30", kind: "pick" }]),
    ]);
    expect(weekLayout(evening).window).toEqual({
      start: 20 * 60,
      end: 23 * 60,
    });
  });

  test("chips form two rows", () => {
    expect(chipRows(live[0]!.items).map((row) => row.chips.length)).toEqual([3, 3]);
  });
});

describe("dayNote", () => {
  const noted = (items: unknown[], note?: string) =>
    dayNote(timelineDays([day("2026-10-12", items, note)])[0]!);
  const pick = { start: "17:25", end: "17:55", kind: "pick" };
  const option = { start: "16:30", kind: "option" };

  test("is only the note without a pick, even with options", () => {
    expect(noted([option], "All free")).toBe("All free");
    expect(noted([option])).toBeUndefined();
  });

  test("adds the other starts when there is a pick and the note does not list them", () => {
    expect(noted([pick, option], "55 min after your finish")).toBe(
      "55 min after your finish · also 16:30",
    );
  });

  test("does not repeat starts the note already lists", () => {
    expect(noted([pick, option], "Better than 16:30")).toBe("Better than 16:30");
  });
});

describe("proposalsAreTappable", () => {
  const tappable = (items: unknown[]) =>
    proposalsAreTappable(timelineDays([day("2026-10-30", items)])[0]!);

  test("is true when every pick and option has an ask, and busy time needs none", () => {
    expect(
      tappable([
        { start: "17:00", end: "17:30", kind: "busy", label: "Call" },
        { start: "19:00", end: "21:00", kind: "pick", ask: "Book 19:00" },
        { start: "20:30", end: "22:30", kind: "option", ask: "Book 20:30" },
      ]),
    ).toBe(true);
  });

  test("is false when one proposed time has no ask", () => {
    expect(
      tappable([
        { start: "19:00", end: "21:00", kind: "pick", ask: "Book 19:00" },
        { start: "20:30", kind: "option" },
      ]),
    ).toBe(false);
  });

  test("is false for a day with only busy time", () => {
    expect(tappable([{ start: "17:00", end: "17:30", kind: "busy" }])).toBe(false);
  });
});

describe("timelineDayLine", () => {
  test("lists options when there is no pick", () => {
    const [view] = timelineDays([day("2026-10-27", [{ start: "15:15", kind: "option" }])]);
    expect(timelineDayLine(view!)).toBe("Tue 27 Oct: options 15:15");
  });
});
