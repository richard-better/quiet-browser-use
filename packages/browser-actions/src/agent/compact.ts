import { SNAPSHOT_MARKER } from "../page";

/** Keep every named control, value, link and row in order. Only the model view changes. */
export function leanObservation(text: string) {
  const pos = text.indexOf(SNAPSHOT_MARKER);
  if (pos < 0) return text;
  const start = pos + SNAPSHOT_MARKER.length;
  const body = text
    .slice(start)
    .split("\n")
    .filter((line) => !/^ *- generic \[ref=[^\]]+\]:? *$/u.test(line))
    .map((line) => line.replace(/^( +)/u, (spaces) => " ".repeat(Math.ceil(spaces.length / 2))))
    .join("\n");
  return body.trim() ? text.slice(0, start) + body : text;
}

const LIMIT = 5200;
const terms = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
const STOP = new Set(
  "and the for from this that with what find page open show search site you your start https www com".split(
    " ",
  ),
);

/** A model-facing excerpt only. Actions and evidence checks still use the original snapshot. */
export function compactObservation(text: string, task: string) {
  const pos = text.indexOf(SNAPSHOT_MARKER);
  if (pos < 0 || text.length - pos <= LIMIT) return text;
  const start = pos + SNAPSHOT_MARKER.length;
  const wanted = new Set(terms(task).filter((word) => !STOP.has(word)));
  const lines = text
    .slice(start)
    .split("\n")
    .filter(
      (line) =>
        !/^\s*- (?:generic|list|listitem|group) \[ref=[^\]]+\]:?\s*$/u.test(line) &&
        !/^\s*- \/src:/u.test(line),
    )
    .map((line) => line.replace(/^( +)/u, (spaces) => " ".repeat(Math.ceil(spaces.length / 2))));
  const ranked = lines.map((line, index) => {
    const matches = terms(line.replace(/\[ref=[^\]]+\]/gu, "")).filter((word) => wanted.has(word));
    let score = Math.min(3, new Set(matches).size) * 5;
    if (/^\s*\[/u.test(line) || /^\s*- (?:alert|dialog|status)\b/u.test(line)) score += 50;
    if (/\[(?:checked|selected|expanded|pressed|invalid)\]/u.test(line)) score += 25;
    if (
      /^\s*- (?:textbox|searchbox|combobox|spinbutton|button|checkbox|radio|heading|option|menuitem)\b/u.test(
        line,
      )
    )
      score += 4;
    if (/^\s*- link\b/u.test(line)) score += 1;
    return { index, score };
  });
  const kept = new Set<number>();
  let left = LIMIT;
  function keep(index: number) {
    const line = lines[index];
    if (!line || kept.has(index) || line.length + 1 > left) return;
    kept.add(index);
    left -= line.length + 1;
  }
  for (const { index, score } of ranked.sort((a, b) => b.score - a.score)) {
    keep(index);
    if (score >= 5 && kept.has(index)) {
      keep(index - 1);
      keep(index + 1);
    }
  }
  const excerpt = lines
    .flatMap((line, index) => (kept.has(index) ? [line] : kept.has(index - 1) ? ["…"] : []))
    .join("\n");
  if (!excerpt) return text;
  return (
    text.slice(0, start) +
    "[Compact view in page order. Some lines omitted. Use page.read() for the complete part.]\n" +
    excerpt
  );
}
