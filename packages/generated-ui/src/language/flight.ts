import { z } from "zod";

/** The most legs one Flight shows: a multi-city trip, not a list of fares. */
export const maxFlightLegs = 6;
/** The most bag and extra-cost lines one Flight shows. */
export const maxFlightExtras = 6;

export const flightTones = ["normal", "positive", "warning"] as const;
export const flightExtraKinds = ["included", "excluded", "extra", "unknown"] as const;
export type FlightTone = (typeof flightTones)[number];
export type FlightExtraKind = (typeof flightExtraKinds)[number];

const flightStopSchema = z.object({
  /** The airport code, such as "KEF". */
  airport: z.string(),
  /** The owner collects bags and checks in again: a missed connection is not protected. */
  selfTransfer: z.boolean().default(false),
  /** The airport the next flight leaves from when the owner must change airports, such as "LTN". */
  changeTo: z.string().optional(),
});

export const flightLegSchema = z.object({
  /** What the leg is, such as "Out" or "Return". */
  label: z.string(),
  /** Airport codes, such as "BUD" and "YYC". */
  from: z.string(),
  to: z.string(),
  /** When, as the source wrote it, such as "Sun 16 May → Mon 17 May". */
  when: z.string().optional(),
  /** The airlines that fly it, such as "Wizz Air, WestJet". */
  carriers: z.string().optional(),
  /** Door to door, such as "26h 30m". */
  duration: z.string().optional(),
  /** positive for the clearly fastest option, warning for a long one. */
  durationTone: z.enum(flightTones).default("normal"),
  /** "Direct", "1 stop" or "1 stop + airport change". */
  stops: z.string().optional(),
  /** Where it stops and how, such as "KEF · self-transfer". */
  stopsDetail: z.string().optional(),
  /** The connection is a risk, such as a self-transfer or an airport change. */
  warning: z.boolean().default(false),
  /** Each stop in order. A self-transfer or an airport change draws in amber. */
  via: z.array(flightStopSchema).optional(),
});

export const flightExtraSchema = z.object({
  text: z.string(),
  /** included, excluded (not in the fare), extra (costs more) or unknown (not verified). */
  kind: z.enum(flightExtraKinds).default("unknown"),
  /** It changes the real price or the risk, such as no cabin bag on a budget fare. */
  warning: z.boolean().default(false),
});

export type FlightLegView = {
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly when: string | undefined;
  /** The day of `when` without a year or clock times, such as "4 Mar". */
  readonly date: string | undefined;
  /** The clock times and arrival day of `when`, such as "16:34–19:50". */
  readonly time: string | undefined;
  readonly carriers: string | undefined;
  /** The flight numbers in `carriers`, such as "OS 51" from "Austrian OS 51". */
  readonly flightNumbers: string | undefined;
  readonly duration: string | undefined;
  readonly durationTone: FlightTone;
  readonly stops: string | undefined;
  readonly stopsDetail: string | undefined;
  readonly warning: boolean;
  /** The source gave its duration or stops. An unverified leg shows as visibly empty. */
  readonly verified: boolean;
  /** The stops and their detail on one line, such as "1 stop · KEF · self-transfer". */
  readonly stopsLine: string;
  /** The stops to draw on the route, such as "KEF" or "LHR⇢LTN", with the risky ones flagged. */
  readonly via: readonly FlightStopView[];
  /** The duration in minutes, to draw the leg to scale. */
  readonly minutes: number | undefined;
};

export type FlightStopView = {
  readonly label: string;
  readonly warning: boolean;
  readonly airport: string;
  readonly changeTo: string | undefined;
};

export type FlightExtraView = z.infer<typeof flightExtraSchema>;

export type FlightView = {
  readonly legs: readonly FlightLegView[];
  readonly extras: readonly FlightExtraView[];
  /** Every extra on one line, for a narrow card: "No cabin bag · Bags not verified". */
  readonly extrasLine: string;
  /** Some extra is a warning, so the one-line form reads as one too. */
  readonly extrasWarning: boolean;
  /** Some leg needs a self-transfer or an airport change. */
  readonly selfTransfer: boolean;
  /** The longest leg in minutes, so the legs share one scale. */
  readonly longestMinutes: number | undefined;
};

/** Shown in place of what the source did not give. */
export const notVerified = "Not verified";

/** The symbol drawn before an extra. */
export const flightExtraIcons = {
  included: "✓",
  excluded: "×",
  extra: "+",
  unknown: "?",
} satisfies Record<FlightExtraKind, string>;

const flightNumber = /\b([A-Z]{2}|[A-Z]\d|\d[A-Z])\s?(\d{1,4})\b/g;

/** The flight numbers in a carriers text, such as "OS 51, LH 1234", or undefined when it has none. */
export function flightNumbers(carriers: string | undefined): string | undefined {
  const numbers = [...(carriers ?? "").matchAll(flightNumber)].map(
    ([, code, number]) => `${code}\u00a0${number}`,
  );
  return numbers.length > 0 ? numbers.join(", ") : undefined;
}

function optionalText(text: string | undefined): string | undefined {
  return text?.trim() ? text.trim() : undefined;
}

/** "Direct", "1 stop" or "2 stops". */
function stopsLabel(count: number) {
  if (count === 0) return "Direct";
  return `${count} ${count === 1 ? "stop" : "stops"}`;
}

/** The longest price note a card shows beside the price, such as "445,040 Ft". */
const maxPriceNoteLength = 14;

/**
 * The price note when it is short enough to sit under the price. A longer note would be cut off,
 * which reads as broken, so a card leaves it out and the text fallback keeps it.
 */
export function flightPriceNote(note: string | undefined): string | undefined {
  const text = optionalText(note);
  return text !== undefined && text.length <= maxPriceNoteLength ? text : undefined;
}

const clockTime = /\d{1,2}:\d{2}/;
const arrowDay = /→|->/;
const dayAndMonth = /\d{1,2}\s+\p{L}{3,}|\p{L}{3,}\s+\d{1,2}(?!\d|:)/u;
const trailingSeparators = /[\s·,@|–-]+$/u;

function withoutYear(text: string): string {
  return dayAndMonth.test(text) ? text.replace(/,?\s+\d{4}\b/g, "") : text;
}

const monthNames = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/** The day of the year of a text such as "Sun 16 May" or "May 16", in a leap year, or undefined. */
function dayOfYear(text: string): number | undefined {
  const dayFirst = /(\d{1,2})\s+(\p{L}{3,})/u.exec(text);
  const monthFirst = /(\p{L}{3,})\s+(\d{1,2})(?!\d|:)/u.exec(text);
  let day: string | undefined;
  let name: string | undefined;
  if (dayFirst) [day, name] = [dayFirst[1], dayFirst[2]];
  else if (monthFirst) [day, name] = [monthFirst[2], monthFirst[1]];
  const month = monthNames.indexOf((name ?? "").slice(0, 3).toLowerCase());
  if (!day || month < 0) return undefined;
  return Math.round((Date.UTC(2024, month, Number(day)) - Date.UTC(2024, 0, 1)) / 86_400_000);
}

const departureToArrival = /^(\d{1,2}:\d{2})\s*(?:→|->)\s*(.+?)\s+(\d{1,2}:\d{2})$/u;

/**
 * "15:30 → 17 May 10:00" under the date "16 May" is "15:30 → 10:00 +1": a clock time that is
 * wider than its column wraps badly, and the day count says as much as the arrival date.
 * Anything it cannot read as a day or two later stays as written.
 */
function compactArrival(date: string, time: string): string {
  const [, departure, arrivalDay, arrival] = departureToArrival.exec(time) ?? [];
  const from = dayOfYear(date);
  const to = arrivalDay ? dayOfYear(arrivalDay) : undefined;
  if (!departure || !arrival || from === undefined || to === undefined) return time;
  const days = to >= from ? to - from : to - from + 366;
  return days >= 1 && days <= 3 ? `${departure} → ${arrival}\u00a0+${days}` : time;
}

type FlightWhen = {
  readonly date: string | undefined;
  readonly time: string | undefined;
};

/**
 * Splits when into a short date and the clock times. "4 Mar 2027 · 16:34–19:50" is "4 Mar" and
 * "16:34–19:50"; the year goes, and an arrival day after "→" moves to the time line.
 */
export function splitWhen(when: string | undefined): FlightWhen {
  if (!when) return { date: undefined, time: undefined };
  const clock = clockTime.exec(when)?.index;
  const arrow = arrowDay.exec(when)?.index;
  const cut = clock ?? arrow;
  if (cut === undefined) return { date: withoutYear(when), time: undefined };
  const date = withoutYear(when.slice(0, cut).replace(trailingSeparators, "").trim());
  const time = withoutYear(when.slice(cut).trim());
  return date ? { date, time: compactArrival(date, time) } : { date: time, time: undefined };
}

/** Minutes in a duration such as "26h 30m", "16 h", "45m" or "1d 2h", or undefined. */
export function durationMinutes(duration: string | undefined): number | undefined {
  const units = new Map([
    ["d", 1440],
    ["h", 60],
    ["m", 1],
  ]);
  const parts = [...(duration ?? "").matchAll(/(\d+(?:[.,]\d+)?)\s*([dhm])/gi)];
  if (parts.length === 0) return undefined;
  return Math.round(
    parts.reduce(
      (total, [, value = "0", unit = "m"]) =>
        total + Number(value.replace(",", ".")) * (units.get(unit.toLowerCase()) ?? 0),
      0,
    ),
  );
}

/**
 * The valid legs and extras of a Flight. A leg or extra that cannot be drawn is left out, so a
 * renderer never has to guess; the validator reports such entries before a block is stored.
 */
export function flightView(
  legs: readonly unknown[] | null | undefined,
  extras?: readonly unknown[] | null,
): FlightView {
  const legViews = (legs ?? []).slice(0, maxFlightLegs).flatMap((raw): FlightLegView[] => {
    const leg = flightLegSchema.safeParse(raw).data;
    if (!leg?.label.trim()) return [];
    const duration = optionalText(leg.duration);
    const via = (leg.via ?? []).flatMap((stop): FlightStopView[] => {
      const airport = stop.airport.trim();
      if (!airport) return [];
      const changeTo = optionalText(stop.changeTo);
      return [
        {
          label: changeTo ? `${airport}⇢${changeTo}` : airport,
          warning: stop.selfTransfer || changeTo !== undefined,
          airport,
          changeTo,
        },
      ];
    });
    const stops =
      optionalText(leg.stops) ?? (leg.via === undefined ? undefined : stopsLabel(via.length));
    const stopsDetail =
      optionalText(leg.stopsDetail) ??
      (via.length
        ? [
            via.map((stop) => stop.label).join(", "),
            via.some((stop) => stop.warning) ? "self-transfer" : undefined,
          ]
            .filter(Boolean)
            .join(" · ")
        : undefined);
    return [
      {
        label: leg.label.trim(),
        from: leg.from.trim(),
        to: leg.to.trim(),
        when: optionalText(leg.when),
        ...splitWhen(optionalText(leg.when)),
        carriers: optionalText(leg.carriers),
        flightNumbers: flightNumbers(leg.carriers),
        duration,
        durationTone: leg.durationTone,
        stops,
        stopsDetail,
        warning: leg.warning || via.some((stop) => stop.warning),
        verified: duration !== undefined || stops !== undefined || leg.via !== undefined,
        stopsLine: [stops, stopsDetail].filter(Boolean).join(" · "),
        via,
        minutes: durationMinutes(duration),
      },
    ];
  });
  const extraViews = (extras ?? []).slice(0, maxFlightExtras).flatMap((raw): FlightExtraView[] => {
    const extra = flightExtraSchema.safeParse(raw).data;
    return extra?.text.trim() ? [{ ...extra, text: extra.text.trim() }] : [];
  });
  return {
    legs: legViews,
    extras: extraViews,
    extrasLine: extraViews.map((extra) => extra.text).join(" · "),
    extrasWarning: extraViews.some((extra) => extra.warning),
    selfTransfer:
      legViews.some((leg) => leg.warning) &&
      !extraViews.some((extra) => /self[\s-]?transfer/i.test(extra.text)),
    longestMinutes: legViews.reduce<number | undefined>(
      (longest, leg) => (leg.minutes === undefined ? longest : Math.max(longest ?? 0, leg.minutes)),
      undefined,
    ),
  };
}

/** The text fallback of a Flight's legs and extras, one line each. */
export function flightLines(view: FlightView): string[] {
  return [
    ...view.legs.map((leg) => {
      const facts = leg.verified
        ? [leg.when, leg.carriers, leg.duration, leg.stopsLine]
        : [leg.when, notVerified.toLowerCase()];
      return `${leg.label} ${leg.from}–${leg.to}: ${facts.filter(Boolean).join(", ")}`;
    }),
    ...(view.extrasLine ? [view.extrasLine] : []),
  ];
}

const flightNodeSchema = z.object({
  typeName: z.literal("Flight"),
  props: z.object({ legs: z.array(z.unknown()) }),
});

/**
 * The longest leg of the Flights among sibling nodes, so options side by side draw their legs on
 * one scale. Undefined when no sibling is a Flight with a duration.
 */
export function longestSiblingFlightMinutes(nodes: readonly unknown[]): number | undefined {
  return nodes.reduce<number | undefined>((longest, node) => {
    const flight = flightNodeSchema.safeParse(node).data;
    const minutes = flight ? flightView(flight.props.legs).longestMinutes : undefined;
    return minutes === undefined ? longest : Math.max(longest ?? 0, minutes);
  }, undefined);
}

/** Where a stop's label sits under a leg's bar. */
export type StopLabelPlacement = {
  /** 0 is just under the bar; 1 is the row below, for a label that would touch another. */
  readonly row: 0 | 1;
  /** Which edge of the label sits on the stop; a label near an end of the column hangs inward. */
  readonly align: "start" | "center" | "end";
};

const mono10Width = 6.1;
const labelGap = 4;

/**
 * Where each stop's label goes under a bar, so every label stays inside the column and none
 * touches another: a label that would touch the one before it moves to a second row.
 * `positions` are the stops' places along the column in percent.
 */
export function stopLabelPlacements(
  labels: readonly string[],
  positions: readonly number[],
  columnWidth: number,
): StopLabelPlacement[] {
  const rows: [number, number] = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  return labels.map((label, index): StopLabelPlacement => {
    const position = positions[index] ?? 0;
    const labelWidth = label.length * mono10Width;
    const at = (position / 100) * columnWidth;
    let align: StopLabelPlacement["align"];
    let left: number;
    if (at - labelWidth / 2 < 0) {
      align = "start";
      left = at;
    } else if (at + labelWidth / 2 > columnWidth) {
      align = "end";
      left = at - labelWidth;
    } else {
      align = "center";
      left = at - labelWidth / 2;
    }
    const row = left < rows[0] + labelGap ? 1 : 0;
    rows[row] = left + labelWidth;
    return { row, align };
  });
}

/** A leg as the airports a map draws: flown hops, road transfers and risky stops. */
export type FlightMapLeg = {
  readonly airports: readonly string[];
  readonly ground: readonly (readonly [string, string])[];
  readonly warnings: readonly string[];
  readonly emphasis: "strong" | "faint";
  /** Which option the leg belongs to, when several options share one map. */
  readonly option?: number;
};

/**
 * The legs of a Flight for a route map. The first described leg is drawn strong, the rest faint.
 * A leg without airport codes is left out.
 */
export function flightMapLegs(view: FlightView): FlightMapLeg[] {
  const code = /^[A-Z]{3}$/i;
  return view.legs.flatMap((leg, index): FlightMapLeg[] => {
    const airports = [
      leg.from,
      ...leg.via.flatMap((stop) =>
        stop.changeTo ? [stop.airport, stop.changeTo] : [stop.airport],
      ),
      leg.to,
    ];
    if (!airports.every((airport) => code.test(airport))) return [];
    return [
      {
        airports,
        ground: leg.via.flatMap((stop) =>
          stop.changeTo ? [[stop.airport, stop.changeTo] as const] : [],
        ),
        warnings: leg.via.flatMap((stop) =>
          stop.warning ? [stop.airport, ...(stop.changeTo ? [stop.changeTo] : [])] : [],
        ),
        emphasis: index === 0 && leg.verified ? "strong" : "faint",
      },
    ];
  });
}

/** The options of Flights drawn on one shared route map, and the legs of all of them. */
export type FlightOptionsMap = {
  readonly options: readonly { readonly title: string }[];
  readonly legs: readonly FlightMapLeg[];
};

const flightOptionNodeSchema = z.object({
  typeName: z.literal("Flight"),
  props: z.object({
    title: z.string().default(""),
    legs: z.array(z.unknown()),
    extras: z.array(z.unknown()).nullish(),
  }),
});

/**
 * One map for the Flights among sibling nodes: each option's legs tagged with the option's
 * position, so the map can tell them apart. Undefined unless two or more Flights have a route to
 * draw; a single Flight keeps its own map.
 */
export function siblingFlightsMap(nodes: readonly unknown[]): FlightOptionsMap | undefined {
  const options: { title: string }[] = [];
  const legs: FlightMapLeg[] = [];
  for (const node of nodes) {
    const flight = flightOptionNodeSchema.safeParse(node).data;
    if (!flight) continue;
    const optionLegs = flightMapLegs(flightView(flight.props.legs, flight.props.extras));
    if (optionLegs.length === 0) continue;
    const option = options.length;
    options.push({ title: flight.props.title });
    legs.push(...optionLegs.map((leg) => ({ ...leg, option })));
  }
  return options.length >= 2 ? { options, legs } : undefined;
}
