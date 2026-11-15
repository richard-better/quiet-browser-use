/**
 * Column labels for snapshot elements that a model would otherwise place in the wrong column.
 *
 * An aria snapshot is a tree in document order with no geometry, and it drops elements with no
 * content. A week calendar whose Monday column holds no times therefore reads as if Tuesday's
 * times were Monday's, and a CSS grid that places only its filled cells (`grid-column: 3`)
 * reads the same way. Where the page lays such cells out under a header row, or in a row with
 * empty cells, and reading them in order would name the wrong column, each cell's topmost
 * element gets a `[column=3/7 "09.30 Sze"]` attribute after its ref. Rows that read correctly
 * in order get nothing, so ordinary pages keep their snapshot unchanged.
 */
import type { Page } from "patchright";
import { z } from "zod";

/** Elements scanned per page, so a huge document costs a bounded amount of layout reads. */
const MAX_ELEMENTS = 30_000;
const LABEL_CHARACTERS = 40;
const REF = /\[ref=([^\]\s]+)\]/;
const columnLabelsSchema = z.record(z.string(), z.string());

/** The snapshot with column attributes added; unchanged when the page cannot be read. */
export async function annotateColumns(page: Page, snapshot: string): Promise<string> {
  const refs = [...snapshot.matchAll(new RegExp(REF, "g"))].map((match) => match[1]!);
  if (!refs.length) return snapshot;
  const input = { refs, maxElements: MAX_ELEMENTS, labelCharacters: LABEL_CHARACTERS };
  // Sent as source: esbuild's keepNames, which tsx uses, wraps named functions in `__name`,
  // which the page does not define.
  const program = `(() => { const __name = (f) => f; return (${columnLabels})(${JSON.stringify(input)}); })()`;
  let labels: Record<string, string>;
  try {
    // Playwright keeps each element's snapshot ref on the element in its isolated world, where
    // patchright evaluates when asked to: the main world cannot see them.
    labels = columnLabelsSchema.parse(await page.evaluate(program, undefined, undefined, true));
  } catch {
    return snapshot;
  }
  if (!Object.keys(labels).length) return snapshot;
  return snapshot
    .split("\n")
    .map((line) => {
      const ref = REF.exec(line)?.[1];
      const label = ref === undefined ? undefined : labels[ref];
      return label === undefined
        ? line
        : line.replace(`[ref=${ref}]`, `[ref=${ref}] [column=${label}]`);
    })
    .join("\n");
}

/** Runs in the page: the column label of each shown ref that reading in order would misplace. */
function columnLabels(input: { refs: string[]; maxElements: number; labelCharacters: number }) {
  const shown = new Set(input.refs);
  const labels: Record<string, string> = {};
  type Cell = { element: Element; left: number; right: number; top: number; bottom: number };
  type Row = {
    container: Element;
    cells: Cell[];
    top: number;
    bottom: number;
    header: string[] | undefined;
  };
  const refOf = (element: Element) => {
    // SAFETY: Playwright's snapshot sets `_ariaRef` to `{ role, name, ref }` on each element it
    // gives a ref; an element it never read has none.
    const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
    return ref !== undefined && shown.has(ref) ? ref : undefined;
  };
  // The cell's topmost shown elements: itself, or the highest descendants the snapshot kept.
  const topRefs = (element: Element, found: string[]) => {
    const ref = refOf(element);
    if (ref !== undefined) found.push(ref);
    else {
      for (const child of element.children) topRefs(child, found);
      if (element.shadowRoot)
        for (const child of element.shadowRoot.children) topRefs(child, found);
    }
    return found;
  };
  const interactive = "a[href],button,input,select,textarea,[role=button],[role=link],[tabindex]";
  // Tables name their rows and columns in the snapshot already.
  const table = "table,tr,td,th,[role=row],[role=cell],[role=gridcell],[role=columnheader]";
  const clean = (text: string) =>
    text
      .replace(/\s+/g, " ")
      .replace(/["'[\]\\]/g, "")
      .trim()
      .slice(0, input.labelCharacters);
  const headerText = (cells: Cell[]) => {
    if (cells.length < 3) return undefined;
    const texts: string[] = [];
    for (const { element } of cells) {
      const text = clean(element.textContent ?? "");
      if (!text || element.matches(interactive) || element.querySelector(interactive))
        return undefined;
      texts.push(text);
    }
    return texts;
  };

  // A row is a set of sibling cells side by side on one line; one container can hold several
  // rows, as a CSS grid holds its header and its body.
  const rows: Row[] = [];
  const elements = document.body.querySelectorAll("*");
  for (let index = 0; index < Math.min(elements.length, input.maxElements); index++) {
    const container = elements[index]!;
    if (container.childElementCount < 2 || container.matches(table)) continue;
    const cells: Cell[] = [];
    for (const element of container.children) {
      const box = element.getBoundingClientRect();
      if (box.width > 0 && !element.matches(table))
        cells.push({ element, left: box.left, right: box.right, top: box.top, bottom: box.bottom });
    }
    if (cells.length < 2) continue;
    const bands: Cell[][] = [];
    for (const cell of [...cells].sort((a, b) => a.top - b.top)) {
      const band = bands.at(-1);
      const first = band?.[0];
      if (band && first && cell.top < Math.max(first.bottom, first.top + 1)) band.push(cell);
      else bands.push([cell]);
    }
    for (const band of bands) {
      if (band.length < 2) continue;
      const byX = [...band].sort((a, b) => a.left - b.left);
      if (byX.some((cell, at) => at > 0 && cell.left < byX[at - 1]!.right - 1)) continue;
      // Inline elements side by side are a line of text, not columns.
      if (band.some((cell) => getComputedStyle(cell.element).display.startsWith("inline")))
        continue;
      rows.push({
        container,
        cells: byX,
        top: Math.min(...band.map((cell) => cell.top)),
        bottom: Math.max(...band.map((cell) => cell.bottom)),
        header: headerText(byX),
      });
    }
  }

  // The column whose span holds most of the cell, when one holds more than half of it.
  const columnOf = (cell: Cell, columns: Cell[]) => {
    const width = cell.right - cell.left;
    return columns.findIndex(
      (column) => Math.min(cell.right, column.right) - Math.max(cell.left, column.left) > width / 2,
    );
  };
  const equalColumns = (cells: Cell[]) => {
    const widths = cells.map((cell) => cell.right - cell.left);
    return cells.length >= 3 && Math.max(...widths) <= Math.min(...widths) * 1.1;
  };
  // A header labels the rows in its own container, as a grid holds both, and rows of one cell
  // per column in a sibling of it or a child of such a sibling: not a row that happens to line
  // up with it elsewhere on the page.
  const near = (header: Row, row: Row) => {
    if (header.container === row.container) return true;
    const parent = header.container.parentElement;
    return (
      parent !== null &&
      row.cells.length === header.cells.length &&
      (row.container.parentElement === parent ||
        row.container.parentElement?.parentElement === parent)
    );
  };
  const headers = rows.filter((row) => row.header);
  for (const row of rows) {
    // Cells the snapshot shows, in document order: the order a model reads them in.
    const shownCells = row.cells
      .map((cell) => ({ cell, refs: topRefs(cell.element, []) }))
      .filter((entry) => entry.refs.length)
      .sort((a, b) =>
        a.cell.element.compareDocumentPosition(b.cell.element) & Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1,
      );
    if (!shownCells.length) continue;
    // The nearest header row above whose columns each shown cell falls in, one cell a column.
    let header: { row: Row; columns: number[] } | undefined;
    for (const candidate of headers) {
      if (candidate === row || candidate.bottom > row.top + 1 || !near(candidate, row)) continue;
      if (header && candidate.bottom <= header.row.bottom) continue;
      const columns = shownCells.map(({ cell }) => columnOf(cell, candidate.cells));
      if (columns.includes(-1) || new Set(columns).size !== columns.length) continue;
      header = { row: candidate, columns };
    }
    // Without a header, a row of equal columns with some empty is its own reference; unequal
    // cells are a layout with spacers, not columns.
    let columns = header?.columns;
    if (!header && shownCells.length < row.cells.length && equalColumns(row.cells))
      columns = shownCells.map(({ cell }) => row.cells.indexOf(cell));
    if (!columns || columns.every((column, at) => column === at)) continue;
    const total = header ? header.row.cells.length : row.cells.length;
    shownCells.forEach(({ refs }, at) => {
      const column = columns[at]!;
      const name = header?.row.header?.[column];
      const label = `${column + 1}/${total}` + (name ? ` "${name}"` : "");
      for (const ref of refs) labels[ref] = label;
    });
  }
  return labels;
}
