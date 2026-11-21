/**
 * The spend ledgers' tables, kept as the formatter (oxfmt) writes Markdown tables: every column
 * padded to its widest cell, so a row the runner appends leaves the file formatted.
 */
import { readFile, writeFile } from "node:fs/promises";

const isRow = (line: string) => line.startsWith("|") && line.trimEnd().endsWith("|");
const cellsOf = (line: string) =>
  line
    .trim()
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());

/** The text with each of its Markdown tables aligned; everything else is unchanged. */
export function alignTables(text: string) {
  const lines = text.split("\n");
  for (let start = 0; start < lines.length; start++) {
    if (!isRow(lines[start]!)) continue;
    let end = start;
    while (end < lines.length && isRow(lines[end]!)) end++;
    const rows = lines.slice(start, end).map(cellsOf);
    const widths = rows[0]!.map((_, column) =>
      Math.max(3, ...rows.map((row, index) => (index === 1 ? 0 : (row[column] ?? "").length))),
    );
    lines.splice(
      start,
      end - start,
      ...rows.map(
        (row, index) =>
          `| ${widths
            .map((width, column) =>
              index === 1 ? "-".repeat(width) : (row[column] ?? "").padEnd(width),
            )
            .join(" | ")} |`,
      ),
    );
    start = end;
  }
  return lines.join("\n");
}

/**
 * Appends a row to a spend ledger (`evals/ledger.md`, `evals/ledger-opencode-go.md`): when, what
 * spent (a batch or a fork, as `label`), how many runs, its spend and the ledger's running total.
 */
export async function appendLedgerRow(
  path: string,
  row: { label: string; runs: number; spent: number },
) {
  const text = await readFile(path, "utf8");
  const totals = [...text.matchAll(/^\|[^|]+\|[^|]+\|[^|]+\|[^|]+\|\s*\$([\d.]+)\s*\|$/gm)];
  const previous = Number(totals.at(-1)?.[1] ?? 0);
  const line = `| ${new Date().toISOString().slice(0, 16).replace("T", " ")} | ${row.label} | ${row.runs} | $${row.spent.toFixed(4)} | $${(previous + row.spent).toFixed(4)} |\n`;
  await writeFile(path, alignTables(text.replace(/\n*$/u, "\n") + line));
}
