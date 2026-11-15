/** The info string word that marks a fenced block as OpenUI Lang. */
export const openUiFenceLanguage = "openui-lang";

export type OpenUiFenceAttributes = {
  /** The id of the block this fence edits: it holds only the statements that change. */
  readonly extends?: string | undefined;
};

export type TextSegment = {
  readonly kind: "text";
  readonly text: string;
  readonly start: number;
  readonly end: number;
};

export type OpenUiSegment = {
  readonly kind: "openui";
  /** Zero-based position among the OpenUI fences of the text. */
  readonly ordinal: number;
  readonly attributes: OpenUiFenceAttributes;
  /** The lines between the fences, without the final line break. */
  readonly source: string;
  /** False when the closing fence is missing (the reply is still streaming or was cut off). */
  readonly complete: boolean;
  /** Offsets of the whole fence, opening line through closing line, in the scanned text. */
  readonly start: number;
  readonly end: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
};

export type MarkdownSegment = TextSegment | OpenUiSegment;

type Line = { readonly text: string; readonly start: number; readonly end: number };

function splitLines(markdown: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < markdown.length) {
    const newline = markdown.indexOf("\n", start);
    const end = newline === -1 ? markdown.length : newline + 1;
    let text = markdown.slice(start, newline === -1 ? end : newline);
    if (text.endsWith("\r")) text = text.slice(0, -1);
    lines.push({ text, start, end });
    start = end;
  }
  return lines;
}

const openingFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function parseOpening(line: string): { marker: string; info: string } | undefined {
  const match = openingFence.exec(line);
  if (!match) return undefined;
  const marker = match[1] ?? "";
  const info = (match[2] ?? "").trim();
  // A backtick fence's info string cannot contain a backtick: "```code```" is inline code.
  if (marker.startsWith("`") && info.includes("`")) return undefined;
  return { marker, info };
}

function closesFence(line: string, marker: string): boolean {
  const char = marker[0] ?? "`";
  const match = new RegExp(`^ {0,3}(${char === "`" ? "`" : "~"}{${marker.length},})[ \\t]*$`).exec(
    line,
  );
  return match !== null;
}

function parseAttributes(rest: string): OpenUiFenceAttributes {
  let extendsId: string | undefined;
  for (const match of rest.matchAll(/([a-z][a-z0-9-]*)="([^"]*)"/g)) {
    if (match[1] === "extends" && match[2]) extendsId = match[2];
  }
  return { extends: extendsId };
}

function isOpenUiInfo(info: string): { rest: string } | undefined {
  const [word = "", ...others] = info.split(/\s+/);
  if (word !== openUiFenceLanguage) return undefined;
  return { rest: others.join(" ") };
}

/**
 * Splits Markdown into prose and top-level OpenUI fences. Other fenced code keeps its text, and a
 * longer outer fence protects OpenUI fences written inside it.
 */
export function scanOpenUiFences(markdown: string): MarkdownSegment[] {
  const lines = splitLines(markdown);
  const segments: MarkdownSegment[] = [];
  let textStart = 0;
  let ordinal = 0;
  let index = 0;

  const flushText = (end: number) => {
    if (end > textStart) {
      segments.push({
        kind: "text",
        text: markdown.slice(textStart, end),
        start: textStart,
        end,
      });
    }
  };

  while (index < lines.length) {
    const line = lines[index];
    if (!line) break;
    const opening = parseOpening(line.text);
    if (!opening) {
      index += 1;
      continue;
    }
    let closing = index + 1;
    while (closing < lines.length && !closesFence(lines[closing]?.text ?? "", opening.marker)) {
      closing += 1;
    }
    const complete = closing < lines.length;
    const lastLine = complete ? lines[closing] : lines[lines.length - 1];
    const openUi = isOpenUiInfo(opening.info);
    if (openUi && lastLine) {
      flushText(line.start);
      const sourceStart = line.end;
      const bodyEnd = complete ? (lines[closing]?.start ?? markdown.length) : markdown.length;
      let sourceEnd = bodyEnd;
      if (complete && sourceEnd > sourceStart) {
        sourceEnd -= markdown.slice(0, sourceEnd).endsWith("\r\n") ? 2 : 1;
      }
      segments.push({
        kind: "openui",
        ordinal,
        attributes: parseAttributes(openUi.rest),
        source: markdown.slice(sourceStart, Math.max(sourceStart, sourceEnd)),
        complete,
        start: line.start,
        end: complete ? lastLine.end : markdown.length,
        sourceStart,
        sourceEnd: Math.max(sourceStart, sourceEnd),
      });
      ordinal += 1;
      textStart = complete ? lastLine.end : markdown.length;
    }
    index = complete ? closing + 1 : lines.length;
  }
  flushText(markdown.length);
  return segments;
}
