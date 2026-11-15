import { z } from "zod";

/** The most marks one Scale shows. More would collide on a phone. */
export const maxScaleMarks = 6;
/** The most colours a Scale track or a row of swatches takes. */
export const maxScaleColors = 5;
export const maxSwatches = 5;

export const scaleMarkTones = ["pick", "normal", "warning"] as const;
export type ScaleMarkTone = (typeof scaleMarkTones)[number];

export const scaleMarkSchema = z.object({
  /** What sits there, such as "KaffeBox · light filter". */
  label: z.string(),
  /** Where it sits, from 0 (the start of the scale) to 100 (the end). */
  at: z.number(),
  /** pick for the recommended option, warning for one that misses what the owner wants. */
  tone: z.enum(scaleMarkTones).default("normal"),
});

export const swatchSchema = z.object({
  /** The note, such as "Raspberry". */
  text: z.string(),
  /** A hex colour that evokes it, such as "#d94a6a". */
  color: z.string().optional(),
});

const hexColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A hex colour the renderer may paint, or undefined for anything else. */
export function safeColor(color: string | null | undefined): string | undefined {
  const trimmed = color?.trim();
  return trimmed && hexColor.test(trimmed) ? trimmed : undefined;
}

export type SwatchView = {
  readonly text: string;
  readonly color: string | undefined;
};

/** The swatches worth drawing: named, at most five, with only colours that are safe to paint. */
export function swatchViews(swatches: readonly unknown[] | null | undefined): SwatchView[] {
  return (swatches ?? [])
    .flatMap((raw) => {
      const swatch = swatchSchema.safeParse(raw).data;
      const text = swatch?.text.trim();
      return text ? [{ text, color: safeColor(swatch?.color) }] : [];
    })
    .slice(0, maxSwatches);
}

export type ScaleMarkView = {
  readonly label: string;
  /** 0 to 100, clamped. The label slides by the same share of its width, so it stays inside. */
  readonly at: number;
  readonly tone: ScaleMarkTone;
  /** Each mark has a line of its own below the track, from the start of the scale down. */
  readonly row: number;
};

export type ScaleView = {
  readonly marks: readonly ScaleMarkView[];
  /** The track colours from start to end. Neutral when the model gave none that are safe. */
  readonly colors: readonly string[];
};

const neutralTrack = ["#e5e5ea", "#8a8a8e"];

/** Marks sorted along the scale, with their label alignment and tick row worked out. */
export function scaleView(
  marks: readonly unknown[] | null | undefined,
  colors?: readonly string[] | null,
): ScaleView | undefined {
  const parsed = (marks ?? [])
    .flatMap((raw) => {
      const mark = scaleMarkSchema.safeParse(raw).data;
      const label = mark?.label.trim();
      if (!mark || !label || !Number.isFinite(mark.at)) return [];
      return [{ label, at: Math.min(100, Math.max(0, mark.at)), tone: mark.tone }];
    })
    .slice(0, maxScaleMarks)
    .sort((a, b) => a.at - b.at);
  if (parsed.length === 0) return undefined;
  const track = (colors ?? []).flatMap((color) => safeColor(color) ?? []).slice(0, maxScaleColors);
  return {
    marks: parsed.map((mark, row) => ({ ...mark, row })),
    colors: track.length >= 2 ? track : neutralTrack,
  };
}

/** "Roast: KaffeBox · light filter (pick), The Barn · omni, from Ultralight to Dark". */
export function scaleLine(
  view: ScaleView,
  title: string | undefined,
  from: string | undefined,
  to: string | undefined,
): string {
  const marks = view.marks
    .map((mark) => (mark.tone === "pick" ? `${mark.label} (pick)` : mark.label))
    .join(", ");
  const range = from && to ? `, from ${from} to ${to}` : "";
  return `${title ? `${title}: ` : ""}${marks}${range}`;
}
