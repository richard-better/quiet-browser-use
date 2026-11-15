import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { scanOpenUiFences } from "./fences";

/** What a reply shows for a block it cannot draw. */
export const uiUnavailableText = "Interactive content unavailable.";

// Previews show a line or two at most, so a long message only needs its opening parsed.
const PREVIEW_SOURCE_LENGTH = 2000;
const previewDirective = /^[ \t]*::preview(?:\{[^{}]{0,1024}\})?[ \t]*$/gmu;

function blockLines(node: Nodes): string[] {
  switch (node.type) {
    case "root":
    case "blockquote":
    case "list":
    case "listItem":
      return node.children.flatMap(blockLines);
    case "html":
    case "thematicBreak":
    case "definition":
      return [];
    default:
      return toString(node)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
  }
}

/**
 * Quiet's Markdown as plain lines: headings, emphasis, links and code keep their text without the
 * syntax, each block and list item starts a line, and raw HTML and `::preview` directives drop.
 */
export function markdownPlainText(markdown: string): string {
  const tree = fromMarkdown(markdown.slice(0, PREVIEW_SOURCE_LENGTH).replace(previewDirective, ""));
  return blockLines(tree).join("\n");
}

/**
 * A reply as one line of plain text for a list row. Its own words are the
 * preview: OpenUI blocks drop, so a card never reads as a sentence. A reply that is only blocks
 * reads as their fallbacks (or as unavailable when one has none). The Markdown loses its syntax
 * and whitespace collapses. Callers truncate the result themselves.
 */
export function replyPreviewText(markdown: string, blocks: readonly UiReplyBlock[] = []): string {
  const fallbacks = new Map(blocks.map((block) => [block.fenceOrdinal, block.fallback.trim()]));
  const segments = scanOpenUiFences(markdown);
  const oneLine = (parts: string[]) => parts.join("\n").replace(/\s+/gu, " ").trim();
  const prose = oneLine(
    segments.map((segment) => (segment.kind === "text" ? markdownPlainText(segment.text) : "")),
  );
  if (prose) return prose;
  return oneLine(
    segments.map((segment) =>
      segment.kind === "text" ? "" : fallbacks.get(segment.ordinal) || uiUnavailableText,
    ),
  );
}

export type UiReplyBlock = {
  /** The ordinal of the fence in the reply, as `scanOpenUiFences` numbers them. */
  readonly fenceOrdinal: number;
  readonly fallback: string;
};

/**
 * The reply as plain text: the prose stays, and each OpenUI block becomes its fallback text. A
 * block without a stored fallback reads as unavailable.
 */
export function replyTextFallback(markdown: string, blocks: readonly UiReplyBlock[]): string {
  const byOrdinal = new Map(blocks.map((block) => [block.fenceOrdinal, block.fallback]));
  const parts = scanOpenUiFences(markdown).map((segment) =>
    segment.kind === "text"
      ? segment.text
      : `${byOrdinal.get(segment.ordinal) ?? uiUnavailableText}\n`,
  );
  return parts
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
