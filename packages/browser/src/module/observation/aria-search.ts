/**
 * A search of the page's snapshot: the lines that match, each in the element around it, under
 * the ancestors that say where on the page it is, and a table row with its table's header row,
 * whose cells name the row's values. Keeping the header follows OpenCode Browse's `find`
 * (`rust/crates/browse-page/src/snapshot.rs`, MIT).
 */
import { Worker } from "node:worker_threads";
import { parseAriaLine, snapshotSearch } from "@quietlabs/browser-contract";

const SEARCH_HITS = 30;
const SEARCH_BLOCK_LINES = 30;
/** How long a regular expression may search the page. */
const REGEX_MILLISECONDS = 2_000;
/** Lines of a header row shown with a matched row: the row and its cells. */
const HEADER_LINES = 12;
/** A wrapper that says nothing about where on the page a line is. */
const BARE_WRAPPER = /^- (generic|group|none|presentation)( \[ref=[^\]]*\])?:?$/u;
const TABLES = new Set(["table", "grid", "treegrid"]);

const indentOf = (line: string) => line.search(/\S/);
const roleOf = (line: string) => parseAriaLine(line)?.role;

/**
 * Lines that match `query`, each shown in the largest element around it of at most
 * `SEARCH_BLOCK_LINES`, such as a listing's whole card, so one search reads what goes with a
 * match. A line in an element larger than that shows with the line before and after.
 */
export async function searchSnapshot(snapshot: string, query: string) {
  const lines = snapshot.split("\n");
  const search = snapshotSearch(query);
  const matched =
    "text" in search
      ? new Set(
          range(0, lines.length).filter((at) => lines[at]!.toLowerCase().includes(search.text)),
        )
      : await regexMatches(lines, search.source, search.flags);
  if (matched === undefined)
    return `Searching for ${search.shown} took too long. Search for text or a simpler pattern.`;
  const hits: string[] = [];
  let shown = -1;
  for (let index = 0; index < lines.length && hits.length < SEARCH_HITS; index++) {
    if (index <= shown || !matched.has(index)) continue;
    const [start, end] = searchBlock(lines, index, shown);
    const shownLines = new Set([
      ...ancestors(lines, start),
      ...headerRow(lines, index, start),
      ...range(start, end),
    ]);
    hits.push(
      [...shownLines]
        .sort((a, b) => a - b)
        .map((at) => lines[at]!)
        .join("\n"),
    );
    shown = end - 1;
  }
  return hits.length ? hits.join("\n---\n") : `No line matches ${search.shown}.`;
}

/**
 * The lines a model's regular expression matches, found in a worker that is stopped after
 * `REGEX_MILLISECONDS`: a pattern such as `/(a+)+$/` backtracks for longer than any page is
 * worth, and on the service's own thread it would hold up every task. Undefined when stopped.
 */
async function regexMatches(lines: string[], source: string, flags: string) {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
const pattern = new RegExp(workerData.source, workerData.flags);
parentPort.postMessage(workerData.lines.flatMap((line, at) => (pattern.test(line) ? [at] : [])));`,
    { eval: true, workerData: { lines, source, flags } },
  );
  const stopped = AbortSignal.timeout(REGEX_MILLISECONDS);
  try {
    return await new Promise<Set<number> | undefined>((resolve, reject) => {
      worker.once("message", (found: number[]) => resolve(new Set(found)));
      worker.once("error", reject);
      stopped.addEventListener("abort", () => resolve(undefined), { once: true });
    });
  } finally {
    await worker.terminate();
  }
}

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from) }, (_, offset) => from + offset);

/** The lines of the largest element around line `at` that fits, starting after line `shown`. */
function searchBlock(lines: string[], at: number, shown: number): [number, number] {
  let block: [number, number] | undefined;
  let indent = Infinity;
  for (let index = at; index > shown; index--) {
    const own = indentOf(lines[index]!);
    if (own >= indent) continue;
    indent = own;
    let end = index + 1;
    while (end < lines.length && indentOf(lines[end]!) > own) end++;
    if (end - index > SEARCH_BLOCK_LINES) break;
    block = [index, end];
  }
  return block ?? [Math.max(shown + 1, at - 1), Math.min(lines.length, at + 2)];
}

/** The lines `at` sits under that say where it is: its dialog, form, table or section. */
function ancestors(lines: string[], at: number) {
  const found: number[] = [];
  let indent = indentOf(lines[at]!);
  for (let index = at - 1; index >= 0 && indent > 0; index--) {
    const own = indentOf(lines[index]!);
    if (own >= indent) continue;
    indent = own;
    if (!BARE_WRAPPER.test(lines[index]!.trim())) found.unshift(index);
  }
  return found;
}

/**
 * For a line in a table row that does not show the table's header, the header row: the first
 * row of the table with a column header, and its cells.
 */
function headerRow(lines: string[], at: number, start: number) {
  let row: number | undefined;
  let table: number | undefined;
  let indent = indentOf(lines[at]!) + 1;
  for (let index = at; index >= 0 && indent > 0; index--) {
    const own = indentOf(lines[index]!);
    if (own >= indent) continue;
    indent = own;
    const role = roleOf(lines[index]!);
    if (role === "row" && row === undefined) row = index;
    if (role !== undefined && TABLES.has(role)) {
      table = index;
      break;
    }
  }
  if (row === undefined || table === undefined) return [];
  const tableIndent = indentOf(lines[table]!);
  for (let index = table + 1; index < row; index++) {
    const own = indentOf(lines[index]!);
    if (own <= tableIndent) break;
    if (roleOf(lines[index]!) !== "row") continue;
    let end = index + 1;
    while (end < lines.length && indentOf(lines[end]!) > own) end++;
    const header = range(index, end);
    if (!header.some((line) => roleOf(lines[line]!) === "columnheader")) continue;
    // A header the shown block already holds needs no second showing.
    if (index >= start) return [];
    return header.slice(0, HEADER_LINES);
  }
  return [];
}
