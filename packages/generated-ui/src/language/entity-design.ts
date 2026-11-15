import { z } from "zod";
import { maxScaleColors, safeColor } from "./scale";

export const statusIcons = ["delivery", "stock", "date", "none"] as const;
export const statusTones = ["positive", "normal", "muted", "warning"] as const;
export type StatusIcon = (typeof statusIcons)[number];
export type StatusTone = (typeof statusTones)[number];

/** The most statuses an Entity footer holds: one on the left and one on the right. */
const maxStatuses = 2;
/** The longest brand mark, in letters. */
const maxMarkLetters = 3;

export const gaugeSchema = z.object({
  /** What the bar measures, such as "Roast". */
  label: z.string(),
  /** Where this option sits, from 0 to 100. Leave it out when the source does not say. */
  at: z.number().nullish(),
  /** 2 to 5 hex colours from the start to the end of the bar. */
  colors: z.array(z.string()).max(maxScaleColors).optional(),
});

export const statusSchema = z.object({
  icon: z.enum(statusIcons).default("none"),
  /** One short fact, such as "HU €18" or "Order by 20 Nov". */
  text: z.string(),
  /** warning is amber and draws a "!" instead of the icon. */
  tone: z.enum(statusTones).default("normal"),
});

/** One status, or two for a footer with a fact on each side. */
export const statusesSchema = z.union([statusSchema, z.array(statusSchema)]);

export const swatchStyles = ["dots", "strip"] as const;
/** product is a photo card with the price in a row; bundle puts the total beside the name. */
export const entityVariants = ["product", "bundle"] as const;

export const defaultGaugeColors = ["#e9d8b4", "#c49a62", "#8a5a33", "#3b2416"];
const markFallbackColor = "#1d1d1f";

type GaugeInput = z.input<typeof gaugeSchema>;
export type StatusInput = z.input<typeof statusesSchema>;

export type GaugeView = {
  readonly label: string;
  /** 0 to 100, clamped, or undefined when the source gave no position: the bar is faded. */
  readonly at: number | undefined;
  readonly colors: readonly string[];
};

/** A bar with a marker, or undefined without a label. */
export function gaugeView(gauge: GaugeInput | null | undefined): GaugeView | undefined {
  const parsed = gaugeSchema.safeParse(gauge).data;
  const label = parsed?.label.trim();
  if (!parsed || !label) return undefined;
  const colors = (parsed.colors ?? []).flatMap((color) => safeColor(color) ?? []);
  const at =
    parsed.at != null && Number.isFinite(parsed.at)
      ? Math.min(100, Math.max(0, parsed.at))
      : undefined;
  return { label, at, colors: colors.length >= 2 ? colors : defaultGaugeColors };
}

export type StatusView = {
  readonly icon: StatusIcon;
  readonly text: string;
  readonly tone: StatusTone;
};

/** The statuses worth drawing: named, at most two. */
export function statusViews(status: StatusInput | null | undefined): StatusView[] {
  const parsed = statusesSchema.safeParse(status).data;
  if (parsed === undefined) return [];
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .flatMap((item) => {
      const text = item.text.trim();
      return text ? [{ icon: item.icon, text, tone: item.tone }] : [];
    })
    .slice(0, maxStatuses);
}

export type MarkView = { readonly text: string; readonly color: string };

/** The brand tile letters and colour: up to three letters on a safe colour or near-black. */
export function markView(
  mark: string | null | undefined,
  color: string | null | undefined,
): MarkView | undefined {
  const text = mark?.trim().slice(0, maxMarkLetters).toUpperCase();
  return text ? { text, color: safeColor(color) ?? markFallbackColor } : undefined;
}

const brandTileDark = "#171717";
/** How much of the card shows the mark colour in the tile: 14%, as the alpha byte "24". */
const brandTileTint = "24";
/** A mark colour this light has too little contrast on its own tint, so the letters go dark. */
const lightMarkLuminance = 0.4;

/** The letters of a brand tile are this share of the tile's width. */
export const brandTileLetterRatio = 0.18;

export type BrandTileView = {
  readonly text: string;
  /** The mark colour at a low alpha over the card, or a warm grey one when it has none. */
  readonly background: string;
  /** The mark colour, or a dark neutral when that colour is too light to read on its own tint. */
  readonly foreground: string;
};

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function sixDigits(hex: string): string {
  const digits = hex.slice(1);
  return digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
}

/** WCAG relative luminance of a safe 3 or 6 digit hex colour. */
function luminance(hex: string): number {
  const full = sixDigits(hex);
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) =>
    channelLuminance(Number.parseInt(full.slice(at, at + 2), 16)),
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** Muted colours a brand tile takes when its brand gave none, or only a grey. */
const brandTilePalette = [
  "#b45309",
  "#0f766e",
  "#7c3aed",
  "#be123c",
  "#1d4ed8",
  "#4d7c0f",
  "#a16207",
  "#0e7490",
] as const;

/** One palette colour per name, the same every time. */
function paletteColor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return brandTilePalette[hash % brandTilePalette.length] ?? brandTilePalette[0];
}

/** A grey, near-black or near-white colour, whose tint would read as an empty tile. */
function colourless(hex: string): boolean {
  const full = sixDigits(hex);
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) =>
    Number.parseInt(full.slice(at, at + 2), 16),
  );
  return Math.max(red, green, blue) - Math.min(red, green, blue) < 40;
}

/** Up to two capitals from the words of a title, for a card whose brand gave no mark. */
function titleInitials(title: string): string {
  return title
    .split(/\s+/)
    .flatMap((word) => word.match(/[\p{L}\p{N}]/u) ?? [])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

/**
 * The brand block that stands where a photo would: the mark's letters in its colour on a light
 * tint of that colour, so it reads as a brand placeholder and not as missing content. A card
 * with no colour, or a grey one, gets a palette colour picked from its name, and one with no mark
 * falls back to its title's initials.
 */
export function brandTileView(entity: {
  readonly mark?: string | null;
  readonly markColor?: string | null;
  readonly title: string;
}): BrandTileView {
  const text = markView(entity.mark, entity.markColor)?.text ?? titleInitials(entity.title);
  const given = safeColor(entity.markColor);
  // A grey or near-black brand colour tints to grey, which reads as missing content.
  const color = given && !colourless(given) ? given : paletteColor(entity.title || text);
  return {
    text,
    background: `#${sixDigits(color)}${brandTileTint}`,
    foreground: luminance(color) > lightMarkLuminance ? brandTileDark : color,
  };
}

/** Whether a source is one a photo can load from, which is what holds the photo slot. */
export const hasPhotoSource = (image: string | null | undefined): boolean =>
  !!image && /^https:\/\//i.test(image.trim());

/**
 * Whether the cards of a row List keep a photo slot. One card with a photo source is enough:
 * the others show their brand tile there. The source decides, not the load, so nothing jumps
 * when a photo arrives or fails.
 */
export function listReservesPhotoSlot(images: readonly (string | null | undefined)[]): boolean {
  return images.some(hasPhotoSource);
}

/** Components that draw their own card, so a List of them is a plain column with no markers. */
const cardLikeComponents: readonly string[] = [
  "Flight",
  "Card",
  "Progress",
  "Timeline",
  "Map",
  "Entity",
];

/** Whether every child of a List draws its own card. */
export const allCardLike = (typeNames: readonly (string | undefined)[]): boolean =>
  typeNames.length > 0 &&
  typeNames.every((name) => name !== undefined && cardLikeComponents.includes(name));

/** Cards a wide row shows side by side before it scrolls sideways like a narrow one. */
export const maxWideColumns = 3;

/**
 * Whether the gauge rows of a List are drawn. A gauge with no position is only a faded bar, so a
 * List where no card has a position leaves every gauge out instead of repeating empty bars.
 */
export function listDrawsGauges(gauges: readonly (GaugeInput | null | undefined)[]): boolean {
  return gauges.some((gauge) => gaugeView(gauge)?.at !== undefined);
}

/** "Roast, 24 on a scale of 100", or just "Roast" when the position is unknown. */
export function gaugeLine(view: GaugeView): string {
  return view.at === undefined
    ? view.label
    : `${view.label}, ${Math.round(view.at)} on a scale of 100`;
}

/** Whether an Entity asks for the design-4 card: a photo-led card on a wide container, a rich row on a narrow one. */
export function usesRichCard(entity: {
  readonly gauge?: unknown;
  readonly status?: unknown;
  readonly mark?: string | null;
  readonly swatchStyle?: string | null;
  readonly image?: string | null;
}): boolean {
  // A photo needs the card that has room for it.
  return Boolean(
    entity.gauge || entity.status || entity.mark || entity.image || entity.swatchStyle === "strip",
  );
}

/** Below this width a product list shows as rows in one frame; its cards need about 36rem side by side. */
export const productRowsBelow = 576;

/** A title's name and its variant after the last " · ", such as "Limitless Oversized Tee" and "Black". */
export function splitTitleVariant(title: string): { name: string; variant: string | undefined } {
  const at = title.lastIndexOf(" · ");
  return at > 0
    ? { name: title.slice(0, at), variant: title.slice(at + 3) }
    : { name: title, variant: undefined };
}

const leadingAmountPattern =
  /^(?:\p{Sc}\s?\d[\d.,\s]*\d|\d[\d.,\s]*\d\s?(?:\p{Sc}|[A-Z][a-z]?|[A-Z]{3})|\d+\s?(?:\p{Sc}|[A-Z][a-z]?|[A-Z]{3}))(?=[\s,.]|$)/u;

/**
 * A caption that opens with an amount, such as a set's total, split so the amount can lead:
 * "18,770 Ft for all three" is "18,770 Ft" and " for all three". Undefined for any other caption.
 */
export function captionTotal(caption: string): { amount: string; rest: string } | undefined {
  const amount = leadingAmountPattern.exec(caption)?.[0];
  return amount ? { amount, rest: caption.slice(amount.length) } : undefined;
}
