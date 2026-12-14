/**
 * Takes icon-font glyphs out of the page's text, as Stagehand's snapshot does.
 *
 * An icon font draws its icons as characters from Unicode's private use areas, which mean nothing
 * outside that font: Font Awesome's cart is U+F07A, Material's close U+E5CD. Playwright keeps them
 * in names and text, so a button read as the glyph and " Cart", and a select's option as the
 * glyph and "Round trip", and a model that typed the name it read without the invisible glyph
 * named nothing. A glyph goes as a space would, and a control named by nothing but a glyph
 * reads as unnamed. Playwright already writes non-breaking and narrow spaces as plain ones and
 * drops zero-width characters; any that reach here are made plain too.
 */
import { parseAriaLine } from "@quietlabs/browser-contract";

const GLYPH = /\p{Co}/u;

/** `text` without private-use glyphs or the spacing they leave, and every space a plain one. */
export function plainText(text: string) {
  return text
    .replace(/\p{Co}/gu, " ")
    .replace(/[\u200b\u00ad]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The snapshot with glyphs taken out of its names, values and text. */
export function withoutGlyphs(snapshot: string) {
  if (!GLYPH.test(snapshot)) return snapshot;
  return snapshot
    .split("\n")
    .flatMap((raw) => {
      if (!GLYPH.test(raw) || /^\s*- \/url:/u.test(raw)) return [raw];
      const parsed = parseAriaLine(raw);
      const indent = raw.search(/\S/);
      if (!parsed) return [`${" ".repeat(indent)}${plainText(raw)}`];
      const name = parsed.name === undefined ? undefined : plainText(parsed.name) || undefined;
      const value = parsed.value === undefined ? undefined : plainText(parsed.value) || undefined;
      // A line of text that was nothing but glyphs says nothing.
      if (parsed.role === "text" && value === undefined) return [];
      let suffix = raw.endsWith(":") ? ":" : "";
      if (value !== undefined) suffix = `: ${JSON.stringify(value)}`;
      return [
        `${" ".repeat(indent)}- ${parsed.role}${name === undefined ? "" : ` ${JSON.stringify(name)}`}${parsed.attrs.map((attr) => ` [${attr}]`).join("")}${suffix}`,
      ];
    })
    .join("\n");
}
