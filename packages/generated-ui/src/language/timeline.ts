import { z } from "zod";

/** The most days one Timeline draws. */
export const maxTimelineDays = 7;
/** The most items one day of a Timeline holds. */
export const maxTimelineItemsPerDay = 40;
/** Timelines with more days than this draw as strips on a shared axis instead of a week view. */
export const maxWeekViewDays = 5;

const clockPattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})/;
/** A pick without an end is laid out as if it lasted this long, so labels do not collide. */
const tickMinutes = 25;
/** A time chip (an option without an end) takes this long on the axis, for the visible window. */
const chipMinutes = 30;
/** Chips whose starts are within this many minutes of the first of a row share that row. */
const chipRowMinutes = 60;
/** An empty span this long after the early busy blocks of all days collapses into one line. */
const collapseGapMinutes = 60;

const timelineItemSchema = z.object({
  /** "HH:MM", 24-hour. */
  start: z.string(),
  /** "HH:MM", after start. Without it the item is a start time only. */
  end: z.string().optional(),
  kind: z.enum(["busy", "pick", "option"]),
  label: z.string().optional(),
  /** For a pick or an option: literal words sent to the assistant when the owner taps it. */
  ask: z.string().optional(),
});

export const timelineDaySchema = z.object({
  /** An ISO date. */
  date: z.string(),
  items: z.array(timelineItemSchema),
  /** The one-line reason for the pick, such as "55 min after your 16:30 finish". */
  note: z.string().optional(),
});

export type TimelineKind = z.infer<typeof timelineItemSchema>["kind"];

/** Minutes after midnight of an "HH:MM" clock time, or undefined when it is not one. */
function parseClock(text: string): number | undefined {
  const match = clockPattern.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

/** "HH:MM" of minutes after midnight. */
export function formatClock(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Why a timeline item is not valid, or undefined when it is. */
export function timelineItemProblem(item: {
  start: string;
  end?: string | undefined;
}): string | undefined {
  const start = parseClock(item.start);
  if (start === undefined) return `start "${item.start}" is not a 24-hour HH:MM time.`;
  if (item.end === undefined) return undefined;
  const end = parseClock(item.end);
  if (end === undefined) return `end "${item.end}" is not a 24-hour HH:MM time.`;
  if (end <= start) return `end ${item.end} must be after start ${item.start}.`;
  return undefined;
}

export type TimelineItemView = {
  readonly kind: TimelineKind;
  readonly start: number;
  /** Undefined for a start time only. */
  readonly end: number | undefined;
  /** The text on the block: the label, or the time range. A busy block always shows its range. */
  readonly text: string;
  /** The model's label, when there is one. */
  readonly label: string | undefined;
  /** The start time, "HH:MM". */
  readonly startText: string;
  /** What tapping a pick or an option sends to the assistant; never on a busy block. */
  readonly ask: string | undefined;
};

export type TimelineDayView = {
  readonly date: string;
  /** "Tue 13 Oct". */
  readonly heading: string;
  readonly weekday: string;
  readonly dayOfMonth: string;
  readonly month: string;
  readonly note: string | undefined;
  /** Sorted by start. */
  readonly items: readonly TimelineItemView[];
};

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type DateParts = { weekday: string; dayOfMonth: string; month: string };

function dateParts(date: string): DateParts {
  const match = isoDatePattern.exec(date);
  if (!match) return { weekday: "", dayOfMonth: date, month: "" };
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const weekday = weekdays[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
  return { weekday, dayOfMonth: String(day), month: months[month - 1] ?? "" };
}

/**
 * The one heading line of a titled single day: "Friday evening, Fri 30 Oct". A title that already
 * names the day's weekday, in full or short, drops it from the date: "Friday evening, 30 Oct".
 */
export function foldedHeading(title: string, day: TimelineDayView): string {
  const index = weekdays.indexOf(day.weekday);
  const named =
    index >= 0 && new RegExp(`\\b(${weekdayNames[index]}|${day.weekday})\\b`, "i").test(title);
  return `${title}, ${named ? `${day.dayOfMonth} ${day.month}` : day.heading}`;
}

/** The text of a block: a busy block is "Label · 10:00-10:30" or "Busy · 10:00-10:30". */
function itemText(kind: TimelineKind, label: string | undefined, start: string, end?: string) {
  const range = end === undefined ? start : `${start}-${end}`;
  if (kind === "busy") {
    const named = label && label.trim().toLowerCase() !== "busy" ? label.trim() : "Busy";
    return `${named} · ${range}`;
  }
  return label || range;
}

/**
 * The valid days of a Timeline. An item that cannot be drawn is left out, so a renderer never
 * has to guess; the validator reports such items before a block is stored.
 */
export function timelineDays(days: readonly unknown[]): TimelineDayView[] {
  return days.slice(0, maxTimelineDays).flatMap((raw) => {
    const day = timelineDaySchema.safeParse(raw).data;
    if (!day) return [];
    const items = day.items.slice(0, maxTimelineItemsPerDay).flatMap((item): TimelineItemView[] => {
      if (timelineItemProblem(item)) return [];
      const start = parseClock(item.start) ?? 0;
      const end = item.end === undefined ? undefined : parseClock(item.end);
      return [
        {
          kind: item.kind,
          start,
          end,
          startText: formatClock(start),
          label: item.label || undefined,
          text: itemText(item.kind, item.label, item.start, item.end),
          ask: item.kind === "busy" ? undefined : item.ask?.trim() || undefined,
        },
      ];
    });
    items.sort((a, b) => a.start - b.start);
    const parts = dateParts(day.date);
    return [
      {
        date: day.date,
        heading: `${parts.weekday} ${parts.dayOfMonth} ${parts.month}`.trim(),
        ...parts,
        note: day.note || undefined,
        items,
      },
    ];
  });
}

/** The end of an item for layout: a start-only item takes a short span. */
export function layoutEnd(item: TimelineItemView): number {
  return item.end ?? item.start + tickMinutes;
}

/** Whether an item is drawn as a time chip: an option without an end. */
function isChip(item: TimelineItemView): boolean {
  return item.kind === "option" && item.end === undefined;
}

/** The end of an item on the axis, where a time chip takes half an hour. */
function axisEnd(item: TimelineItemView): number {
  return isChip(item) ? item.start + chipMinutes : layoutEnd(item);
}

export type TimelineWindow = {
  /** Whole hours, in minutes after midnight. */
  readonly start: number;
  readonly end: number;
};

const defaultWindow: TimelineWindow = { start: 9 * 60, end: 18 * 60 };

function windowOf(items: readonly TimelineItemView[], from?: number): TimelineWindow {
  if (items.length === 0) return defaultWindow;
  const start = from ?? Math.floor(Math.min(...items.map((item) => item.start)) / 60) * 60;
  const last = Math.max(...items.map(axisEnd));
  return { start, end: Math.max(Math.ceil(last / 60) * 60, start + 60) };
}

export type WeekLayout = {
  readonly window: TimelineWindow;
  /** Per day, the busy blocks that end before the window: "10:00-10:30". Empty when none. */
  readonly collapsed: readonly string[];
  /** Per day, the items inside the window. */
  readonly visible: readonly (readonly TimelineItemView[])[];
};

/**
 * The window of the week view: from the first hour with anything in it to the last. When morning
 * busy blocks come first and an empty span of an hour or more follows them (across all days), that
 * span is dropped and each day keeps one "AM busy" line. Busy time after noon always draws.
 */
/** Only busy time that ends by noon folds into the "AM busy" line. */
const NOON_MINUTES = 12 * 60;

export function weekLayout(days: readonly TimelineDayView[]): WeekLayout {
  const all = days.flatMap((day) => day.items).sort((a, b) => a.start - b.start);
  let cut: number | undefined;
  let reach = -Infinity;
  const leading: TimelineItemView[] = [];
  for (const [index, item] of all.entries()) {
    if (index > 0 && item.start - reach >= collapseGapMinutes) {
      if (leading.every((early) => early.kind === "busy") && reach <= NOON_MINUTES) {
        cut = Math.floor(item.start / 60) * 60;
      }
      break;
    }
    leading.push(item);
    reach = Math.max(reach, axisEnd(item));
  }
  const window = windowOf(cut === undefined ? all : all.filter((item) => item.start >= cut), cut);
  const hidden = (item: TimelineItemView) => cut !== undefined && item.start < cut;
  return {
    window,
    collapsed: days.map((day) =>
      day.items
        .filter((item) => hidden(item) && item.kind === "busy")
        .map(
          (item) =>
            `${item.startText}-${item.end === undefined ? item.startText : formatClock(item.end)}`,
        )
        .join(", "),
    ),
    visible: days.map((day) => day.items.filter((item) => !hidden(item))),
  };
}

/** The window of one strip axis shared by all days: nothing collapses. */
export function sharedWindow(days: readonly TimelineDayView[]): TimelineWindow {
  return windowOf(days.flatMap((day) => day.items));
}

export type TimelineColumn = {
  readonly item: TimelineItemView;
  /** Zero-based lane among the items that overlap this one. */
  readonly lane: number;
  /** How many lanes the overlap group has. */
  readonly lanes: number;
};

/**
 * Places picks and options with an end side by side where they overlap in time. Busy blocks are
 * the background and time chips have their own rows, so neither is laid out here.
 */
export function laneLayout(items: readonly TimelineItemView[]): TimelineColumn[] {
  const foreground = items.filter((item) => item.kind !== "busy" && !isChip(item));
  const placed: { item: TimelineItemView; lane: number; group: number }[] = [];
  const groupLanes: number[] = [];
  let group = -1;
  let groupReach = -Infinity;
  let laneEnds: number[] = [];
  for (const item of foreground) {
    if (item.start >= groupReach) {
      group += 1;
      groupLanes[group] = 0;
      laneEnds = [];
      groupReach = -Infinity;
    }
    let lane = laneEnds.findIndex((end) => end <= item.start);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = layoutEnd(item);
    groupLanes[group] = Math.max(groupLanes[group] ?? 0, lane + 1);
    groupReach = Math.max(groupReach, layoutEnd(item));
    placed.push({ item, lane, group });
  }
  return placed.map(({ item, lane, group: g }) => ({
    item,
    lane,
    lanes: groupLanes[g] ?? 1,
  }));
}

export type ChipRow = {
  /** Where the row sits on the axis: the start of its first chip. */
  readonly start: number;
  readonly chips: readonly TimelineItemView[];
};

/** Groups time chips whose starts are within an hour of the row's first start into one row. */
export function chipRows(items: readonly TimelineItemView[]): ChipRow[] {
  const rows: { start: number; chips: TimelineItemView[] }[] = [];
  for (const item of items.filter(isChip)) {
    const row = rows.at(-1);
    if (row && item.start - row.start <= chipRowMinutes) row.chips.push(item);
    else rows.push({ start: item.start, chips: [item] });
  }
  return rows;
}

type TimelineDaySummary = {
  readonly pick: TimelineItemView | undefined;
  readonly others: readonly string[];
};

/** The pick and the other start times of a day, for the line under a strip. */
export function daySummary(day: TimelineDayView): TimelineDaySummary {
  const pick = day.items.find((item) => item.kind === "pick");
  const others = day.items.filter((item) => item.kind === "option").map((item) => item.startText);
  return { pick, others };
}

/** One line for a day: "Tue 13 Oct: pick 17:25 (55 min after your 16:30 finish); also 16:30, 18:15". */
export function timelineDayLine(day: TimelineDayView): string {
  const { pick, others } = daySummary(day);
  const parts: string[] = [];
  if (pick) parts.push(`pick ${pick.startText}${day.note ? ` (${day.note})` : ""}`);
  if (others.length > 0) parts.push(`${pick ? "also" : "options"} ${others.join(", ")}`);
  if (parts.length === 0) parts.push(day.note ?? "nothing proposed");
  return `${day.heading}: ${parts.join("; ")}`;
}

/**
 * The line under a day: the model's note, plus "also 16:30, 18:15" only when there is a pick,
 * other options, and the note does not already list them.
 */
export function dayNote(day: TimelineDayView): string | undefined {
  const { pick, others } = daySummary(day);
  const unlisted = pick ? others.filter((time) => !day.note?.includes(time)) : [];
  const also = unlisted.length > 0 ? `also ${unlisted.join(", ")}` : undefined;
  return [day.note, also].filter(Boolean).join(" · ") || undefined;
}

/**
 * Whether every proposed time of a day is tappable, so the blocks already say the pick and its
 * reason. A day with no proposed times is not tappable. Busy time is never proposed.
 */
export function proposalsAreTappable(day: TimelineDayView): boolean {
  const proposed = day.items.filter((item) => item.kind !== "busy");
  return proposed.length > 0 && proposed.every((item) => Boolean(item.ask));
}
