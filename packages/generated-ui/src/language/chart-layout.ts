import { chartValueFormat } from "./chart-values";

/**
 * The geometry of a generated Chart, shared by Quiet Web and the iOS app so both draw the same
 * scale, highlighted values and "no data" marks. Everything is in points (CSS pixels on the web)
 * at the width the chart is given, so labels keep one size at any width.
 */

type ChartSeries = { name: string; values: (number | null)[] };

export type ChartInput = {
  categories: string[];
  series: ChartSeries[];
  kind: "bar" | "line";
  title?: string;
  /** Read-only emphasis on one category: all its series stay strong and the others recede. */
  highlight?: { category: string; series: string };
  /** What the values count: an ISO currency code such as "USD", or a unit such as "kg". */
  unit?: string;
};

/** The height of the plot and its axis labels, before any band of highlighted values. */
const HEIGHT = 210;
const PLOT = { left: 34, right: 10, top: 10, bottom: 29 };
/** The width of one character of the 12pt tabular labels, to fit the scale and the value labels. */
const CHARACTER_WIDTH = 7;
/** The line height of the highlighted category's value labels, stacked one per series. */
const VALUE_LINE = 14;
/** The space between the highlighted values' band and the plot below it. */
const VALUE_BAND_GAP = 8;
/** The series swatch beside a labelled value, and the space after it. */
export const CHART_SWATCH = 8;
const SWATCH_GAP = 4;
/** The space between a labelled value's series name and the value. */
const NAME_GAP = 10;
/** The shortest line worth drawing from the highlighted values down to their marks. */
const LEADER_MIN = 8;
/** The narrowest category that fits "no data" across; a narrower one writes it on two lines. */
const EMPTY_TEXT_WIDTH = 46;
/** How far the middle of "no data" sits above the axis: its 12pt line plus a clear gap. */
const EMPTY_TEXT_RISE = 16;
/** The width of "data", the wider of the two short lines, in the 10pt type they use. */
const EMPTY_STACK_WIDTH = 24;
/** The distance between the middles of the two short lines. */
const EMPTY_STACK_LINE = 11;
/** How far the middle of the lower short line sits above the axis. */
const EMPTY_STACK_RISE = 9;
/** The clear space kept between the two short lines and a neighbouring bar or mark. */
const EMPTY_STACK_CLEARANCE = 4;
/** The space between two bars of one category, so a pair reads as two bars. */
const BAR_GAP = 4;
/** Lines past the first are dashed, so they part without colour. */
const SERIES_DASH = [undefined, "8 4", "3 4", "13 4 3 4"] as const;

type ChartLayout = {
  width: number;
  height: number;
  /** The plot's left and right edges, where gridlines start and end. */
  plotLeft: number;
  plotRight: number;
  /** One gridline per labelled value, the zero line among them. */
  ticks: { value: number; y: number; label: string }[];
  /** Category names under the plot, centred on their column. */
  categories: { text: string; x: number; y: number; highlighted: boolean }[];
  bars: {
    seriesIndex: number;
    categoryIndex: number;
    x: number;
    y: number;
    width: number;
    height: number;
    highlighted: boolean;
    /** A category around a highlighted one takes its series' lighter tone. */
    receded: boolean;
  }[];
  /** Consecutive points of a line series; a gap in the data breaks the line. */
  lines: { seriesIndex: number; points: [number, number][]; dash: string | undefined }[];
  /** A lone point of a line series, between two gaps. */
  dots: { seriesIndex: number; x: number; y: number }[];
  /** Each line series' mark at the highlighted category. */
  highlightMarks: { seriesIndex: number; x: number; y: number }[];
  /** Categories where no series has a value, so they do not read as zero. */
  empty: (
    | { stacked: false; x: number; y: number }
    | { stacked: true; x: number; lines: [{ text: "no"; y: number }, { text: "data"; y: number }] }
  )[];
  /** The highlighted category's values in a band of their own above the plot. */
  band: ChartBand | undefined;
  /** Whether a legend keys the series: the band does when it names every series. */
  legend: boolean;
  /** The chart's values as one sentence, for assistive technology. */
  summary: string;
};

type ChartBand = {
  category: { text: string; x: number; y: number; anchor: "start" | "end" };
  /** With more than one series each value is named beside its swatch. */
  named: boolean;
  rows: {
    seriesIndex: number;
    name: string;
    text: string;
    baseline: number;
    swatchX: number;
    nameX: number;
    /** The right edge the value is aligned to. */
    valueX: number;
  }[];
  leader: { x: number; y1: number; y2: number } | undefined;
};

/** A step of 1, 2, 2.5 or 5 times a power of ten that splits `span` into at most three parts. */
function niceStep(span: number) {
  const raw = span / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= raw) ?? 10;
  return step * magnitude;
}

/**
 * The value range widened to whole steps, so the top gridline is labelled and every bar ends
 * below it: a scale that stops short of the tallest bars reads as clipped.
 */
function valueScale(values: number[]) {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  const step = niceStep(span);
  const min = Math.floor(low / step) * step;
  const top = low === high ? low + 1 : high;
  const max = Math.ceil(top / step) * step;
  const ticks: number[] = [];
  for (let index = 0; min + index * step <= max + step / 1e6; index++) {
    ticks.push(Number((min + index * step).toPrecision(12)));
  }
  return { min, max, ticks };
}

/** The chart's values as one sentence, each written in its unit such as "$4,400". */
function chartSummary({ title, categories, series, highlight, unit }: ChartInput): string {
  const format = chartValueFormat(unit);
  const parts = series.map((item) => {
    const points = categories.map((category, index) => {
      const value = item.values[index];
      return `${category} ${value == null ? "no data" : format.exact(value)}`;
    });
    return `${item.name}: ${points.join(", ")}`;
  });
  const highlighted = highlight && categories.includes(highlight.category);
  const emphasis = highlighted ? [`Highlighted: ${highlight.category}`] : [];
  return [title || "Chart", ...parts, ...emphasis].join(". ");
}

/**
 * Lays out a bar or line chart at `width`. A highlighted category is labelled with its values in a
 * band above the plot, so the month that matters carries its figures clear of every bar. A
 * category with no values says so, so it does not read as zero.
 */
export function chartLayout(input: ChartInput, width: number): ChartLayout {
  const { categories, series, kind, highlight } = input;
  const format = chartValueFormat(input.unit);
  const values = series.flatMap((item) => item.values).filter((value) => value !== null);
  const scale = valueScale(values);
  const tickLabels = scale.ticks.map(format.compact);
  const left = Math.max(
    PLOT.left,
    Math.max(...tickLabels.map((tick) => tick.length)) * CHARACTER_WIDTH + 9,
  );
  const highlighted = highlight ? categories.indexOf(highlight.category) : -1;
  const hasHighlight = highlighted !== -1;
  const labelled = hasHighlight
    ? series.flatMap((item, seriesIndex) => {
        const value = item.values[highlighted];
        return value == null
          ? []
          : [{ seriesIndex, value, name: item.name, text: format.exact(value) }];
      })
    : [];
  const highlightedName = hasHighlight ? categories[highlighted]! : "";
  // The highlighted values get a band of their own above the plot, so no bar reaches them. The
  // category's name leads the band, so the figures say which month they belong to.
  const bandHeight = labelled.length ? (labelled.length + 1) * VALUE_LINE + VALUE_BAND_GAP : 0;
  const height = HEIGHT + bandHeight;
  const top = PLOT.top + bandHeight;
  const plotHeight = HEIGHT - PLOT.top - PLOT.bottom;
  const plotRight = width - PLOT.right;
  const y = (value: number) => top + ((scale.max - value) / (scale.max - scale.min)) * plotHeight;
  const slot = (plotRight - left) / Math.max(categories.length, 1);
  const x = (index: number) => left + slot * index + slot / 2;
  const barWidth = (slot * 0.8) / Math.max(series.length, 1);
  const barGap = series.length > 1 ? Math.min(BAR_GAP, barWidth / 4) : 0;
  const recedes = (categoryIndex: number) => hasHighlight && categoryIndex !== highlighted;

  const bars: ChartLayout["bars"] = [];
  const lines: ChartLayout["lines"] = [];
  const dots: ChartLayout["dots"] = [];
  const highlightMarks: ChartLayout["highlightMarks"] = [];
  series.forEach((item, seriesIndex) => {
    if (kind === "bar") {
      item.values.forEach((value, categoryIndex) => {
        if (value === null) return;
        bars.push({
          seriesIndex,
          categoryIndex,
          x:
            x(categoryIndex) - (barWidth * series.length) / 2 + barWidth * seriesIndex + barGap / 2,
          y: Math.min(y(value), y(0)),
          width: Math.max(barWidth - barGap, 0.5),
          height: Math.max(Math.abs(y(value) - y(0)), 0),
          highlighted: categoryIndex === highlighted,
          receded: recedes(categoryIndex),
        });
      });
      return;
    }
    for (const run of lineRuns(item.values)) {
      if (run.length === 1) {
        dots.push({ seriesIndex, x: x(run[0]![0]), y: y(run[0]![1]) });
      } else {
        lines.push({
          seriesIndex,
          points: run.map(([index, value]) => [x(index), y(value)]),
          dash: SERIES_DASH[seriesIndex % SERIES_DASH.length],
        });
      }
    }
    const value = hasHighlight ? item.values[highlighted] : null;
    if (value != null) highlightMarks.push({ seriesIndex, x: x(highlighted), y: y(value) });
  });

  const emptyIndices = categories.flatMap((_, index) =>
    series.every((item) => item.values[index] == null) ? [index] : [],
  );
  const axis = y(Math.min(Math.max(0, scale.min), scale.max));
  // Too narrow to read across, "no data" is written "no" over "data" in small type, centred in its
  // empty column just above the axis. When even "data" is wider than the column's clear space, it
  // overhangs its neighbours above their bars, staying inside the plot.
  const emptyStacked = slot < EMPTY_TEXT_WIDTH;
  const empty: ChartLayout["empty"] = emptyIndices.map((index) => {
    if (!emptyStacked) return { stacked: false, x: x(index), y: axis - EMPTY_TEXT_RISE };
    const half = EMPTY_STACK_WIDTH / 2;
    // The neighbours' bars stand 0.1 of a slot in from the column's edges.
    const overhangs = half + EMPTY_STACK_CLEARANCE > slot * 0.6;
    const neighbours = overhangs ? [index - 1, index + 1] : [];
    const tallest = Math.min(
      axis,
      ...neighbours.flatMap((neighbour) =>
        series.flatMap((item) => {
          const value = item.values[neighbour];
          return value == null ? [] : [y(value)];
        }),
      ),
    );
    // The middle of the "data" line: above the axis and clear of the neighbours' tops, and low
    // enough that "no" stays inside the plot.
    const lower = Math.max(
      Math.min(axis - EMPTY_STACK_RISE, tallest - EMPTY_STACK_CLEARANCE - EMPTY_STACK_LINE / 2),
      top + EMPTY_STACK_LINE * 1.5,
    );
    const centre = Math.min(Math.max(x(index), left + half), plotRight - half);
    return {
      stacked: true,
      x: centre,
      lines: [
        { text: "no", y: lower - EMPTY_STACK_LINE },
        { text: "data", y: lower },
      ],
    };
  });

  let band: ChartBand | undefined;
  if (labelled.length) {
    const named = series.length > 1;
    const nameWidth = named
      ? CHART_SWATCH +
        SWATCH_GAP +
        Math.max(...labelled.map((item) => item.name.length)) * CHARACTER_WIDTH
      : 0;
    const valueWidth = Math.max(...labelled.map((item) => item.text.length)) * CHARACTER_WIDTH;
    const blockWidth = Math.max(
      nameWidth + (named ? NAME_GAP : 0) + valueWidth,
      highlightedName.length * CHARACTER_WIDTH,
    );
    const blockLeft = Math.min(
      Math.max(x(highlighted) - blockWidth / 2, left),
      plotRight - blockWidth,
    );
    const highestLabelled = Math.max(...labelled.map((item) => item.value));
    band = {
      // It leads the swatches when the series are named, else it sits over the value.
      category: {
        text: highlightedName,
        x: named ? blockLeft : blockLeft + blockWidth,
        y: PLOT.top + VALUE_LINE - 3,
        anchor: named ? "start" : "end",
      },
      named,
      rows: labelled.map((item, index) => ({
        seriesIndex: item.seriesIndex,
        name: item.name,
        text: item.text,
        baseline: PLOT.top + (index + 2) * VALUE_LINE - 3,
        swatchX: blockLeft,
        nameX: blockLeft + CHART_SWATCH + SWATCH_GAP,
        valueX: blockLeft + blockWidth,
      })),
      leader:
        y(highestLabelled) - top >= LEADER_MIN
          ? { x: x(highlighted), y1: top - VALUE_BAND_GAP / 2, y2: y(highestLabelled) - 3 }
          : undefined,
    };
  }

  return {
    width,
    height,
    plotLeft: left,
    plotRight,
    ticks: scale.ticks.map((value, index) => ({ value, y: y(value), label: tickLabels[index]! })),
    categories: categories.map((text, index) => ({
      text,
      x: x(index),
      y: height - 8,
      highlighted: index === highlighted,
    })),
    bars,
    lines,
    dots,
    highlightMarks,
    empty,
    band,
    // When the band names every series beside its swatch, it is the chart's key and a legend
    // would repeat it. Without a band, or with a series missing from it, the legend keys them.
    legend: series.length > 1 && labelled.length < series.length,
    summary: chartSummary(input),
  };
}

/** Consecutive points; a null value ends a run, so a gap stays a gap. */
function lineRuns(values: (number | null)[]) {
  const runs: [number, number][][] = [];
  let run: [number, number][] = [];
  values.forEach((value, index) => {
    if (value === null) {
      if (run.length) runs.push(run);
      run = [];
    } else run.push([index, value]);
  });
  if (run.length) runs.push(run);
  return runs;
}
