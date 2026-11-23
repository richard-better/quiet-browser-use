/**
 * What an action changed on a page, from the whole snapshot before it and after it. Playwright
 * keeps an element's ref while its role and name stay the same, so a line that reads the same
 * is the same element unchanged, and a diff of the lines is a diff of the page.
 */
import type { BrowserEffect } from "@quietlabs/browser-contract";

/** How much of the changed lines a result carries; the snapshot after it has the rest. */
const CHANGED_CHARACTERS = 3_000;
const REMOVED_LINES = 12;
/** Past this many edits the pages share too little for a line list to say more than "changed". */
const MAX_EDITS = 1_000;

/**
 * Which lines of `after` are new or altered, and which lines of `before` went away, by a Myers
 * diff of the lines between the common start and end. Undefined when the two differ too much.
 */
export function lineChanges(before: string[], after: string[]) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  const kept = myers(a, b);
  if (!kept) return undefined;
  const added: number[] = [];
  const removed: number[] = [];
  const keptA = new Set(kept.map(([i]) => i));
  const keptB = new Set(kept.map(([, j]) => j));
  for (let j = 0; j < b.length; j++) if (!keptB.has(j)) added.push(start + j);
  for (let i = 0; i < a.length; i++) if (!keptA.has(i)) removed.push(start + i);
  return { added, removed };
}

/** The pairs of equal lines a shortest edit script keeps, or undefined past `MAX_EDITS`. */
function myers(a: string[], b: string[]): [number, number][] | undefined {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, offset, n, m);
    }
  }
  return undefined;
}

function backtrack(trace: Int32Array[], offset: number, n: number, m: number) {
  const kept: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d]!;
    const k = x - y;
    const previous =
      k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const previousX = d === 0 ? 0 : v[offset + previous]!;
    const previousY = previousX - previous;
    while (x > previousX && y > previousY) {
      x--;
      y--;
      kept.push([x, y]);
    }
    if (d > 0) {
      x = previousX;
      y = previousY;
    }
  }
  return kept.reverse();
}

const indentOf = (line: string) => line.search(/\S/);
const unfocused = (line: string) => line.replace(" [active]", "");

/**
 * The effect of an action on a page that kept its document: `unchanged`, or `changed` with the
 * added and altered lines shown under their ancestors, as the snapshot nests them.
 */
export function ariaEffect(before: string, after: string): BrowserEffect & { first?: number } {
  if (before === after) return { kind: "unchanged" };
  const lines = after.split("\n");
  const old = before.split("\n");
  // Focus moving to the element acted on is no change of the page.
  const changes = lineChanges(old.map(unfocused), lines.map(unfocused));
  if (!changes) return { kind: "changed" };
  const { added, removed } = changes;
  // A line that only moved, as when a list is reordered, did not go away.
  const remaining = new Set(lines.map((line) => unfocused(line).trim()));
  const gone = removed
    .map((index) => unfocused(old[index]!).trim())
    .filter((line) => line && !remaining.has(line));
  if (!added.length && !gone.length) return { kind: "unchanged" };
  const shown = new Set<number>();
  const block: string[] = [];
  let size = 0;
  let more = 0;
  for (const index of added) {
    if (shown.has(index)) continue;
    // The line's ancestors say where on the page it is: in which dialog, list or form.
    const context: number[] = [];
    let indent = indentOf(lines[index]!);
    for (let at = index - 1; at >= 0 && indent > 0; at--) {
      const own = indentOf(lines[at]!);
      if (own < indent) {
        if (!shown.has(at)) context.unshift(at);
        indent = own;
      }
    }
    const piece = [...context, index];
    const length = piece.reduce((total, at) => total + lines[at]!.length + 1, 0);
    if (size + length > CHANGED_CHARACTERS) {
      more++;
      continue;
    }
    for (const at of piece) shown.add(at);
    size += length;
  }
  for (const index of [...shown].sort((x, y) => x - y)) block.push(lines[index]!);
  return {
    kind: "changed",
    ...(block.length ? { changed: block.join("\n") } : {}),
    ...(gone.length ? { removed: gone.slice(0, REMOVED_LINES) } : {}),
    ...(more ? { more } : {}),
    ...(added.length ? { first: added[0] } : {}),
  };
}
