/**
 * The longest text after a reply's last block that stays visible as a muted caption. Anything
 * longer, or with more than one sentence or paragraph, folds behind a "Details" disclosure so the
 * reply reads as a verdict and its cards. Web and mobile share this number.
 */
export const maxTrailingCaptionLength = 90;

/** What follows a reply's last block: a visible caption, or text folded behind "Details". */
export type TrailingText =
  | { readonly kind: "none" }
  | { readonly kind: "caption"; readonly text: string }
  | {
      readonly kind: "details";
      readonly text: string;
      /**
       * The opening sentence, shown in place when it is short and plain, such as an outfit's total
       * after its cards; `rest` is what folds behind "Details". Absent when the whole text folds.
       */
      readonly lead?: { readonly text: string; readonly rest: string };
    };

const startsBlockMarkdown = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|`{3,}|~{3,}|\||::)/u;
const sentenceBreak = /[.!?…]["')\]]*\s+\S/u;

/** The longest opening sentence of folded text that still shows in place, as the reply's last word. */
const maxTrailingLeadLength = 140;

/** The opening sentence of `text` and what follows it, when it is short, plain and not alone. */
function leadOf(text: string): { text: string; rest: string } | undefined {
  if (startsBlockMarkdown.test(text)) return undefined;
  const firstParagraph = text.split(/\n\s*\n/u, 1)[0]!;
  const brk = sentenceBreak.exec(firstParagraph);
  const end = brk ? brk.index + brk[0].length - 1 : firstParagraph.length;
  const lead = text.slice(0, end).trim();
  const rest = text.slice(end).trim();
  if (!rest || lead.includes("\n") || lead.length > maxTrailingLeadLength) return undefined;
  return { text: lead, rest };
}

/**
 * Decides how the text after a reply's last block shows. One plain sentence of at most
 * `maxTrailingCaptionLength` characters is a caption; any other non-blank text is details, kept
 * exactly as written so expanding it shows everything the reply said. Whether the reply has a
 * block to fold under is the caller's decision.
 */
export function trailingText(text: string): TrailingText {
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "none" };
  const caption =
    trimmed.length <= maxTrailingCaptionLength &&
    !trimmed.includes("\n") &&
    !startsBlockMarkdown.test(trimmed) &&
    !sentenceBreak.test(trimmed);
  if (caption) return { kind: "caption", text: trimmed };
  const lead = leadOf(trimmed);
  return lead ? { kind: "details", text, lead } : { kind: "details", text };
}
