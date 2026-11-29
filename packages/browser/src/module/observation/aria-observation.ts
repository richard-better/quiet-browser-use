import { redactAria } from "./aria-redaction";
/**
 * What every browser tool reads from a page: Playwright's AI aria snapshot, the same text
 * Playwright MCP shows its model, with refs (`e12`, `f7e42` inside iframes) that act and batch
 * resolve through `aria-ref=` locators. It covers the whole page, iframes inline, and pages
 * through long snapshots instead of cutting them. A model reads it without bare wrappers
 * (`aria-compact.ts`) and with a dialog that covers the page first (`aria-modal.ts`), unless it
 * asks for `full`.
 */
import {
  ariaElements,
  type AriaElement,
  type BrowserObservation,
  type BrowserObserveOptions,
} from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { annotateColumns } from "./aria-columns";
import { compactAria, CONTROL_ROLES, scrollingRefs } from "./aria-compact";
import { annotateImages } from "./aria-images";
import { annotateLinks } from "./aria-links";
import { annotateModals, modalFirst } from "./aria-modal";
import { annotateOffscreen } from "./aria-offscreen";
import { detectVerification, EMPTY_VERIFICATION, type VerificationElement } from "./verification";

/** One page of snapshot text; a longer snapshot continues on `nextPage`. */
export const ARIA_PAGE_CHARACTERS = 40_000;
const SEARCH_HITS = 30;
const SEARCH_BLOCK_LINES = 30;
const SNAPSHOT_TIMEOUT = 8_000;

export type AriaObservation = Pick<
  BrowserObservation,
  "text" | "elements" | "nextPage" | "omitted"
> & {
  /**
   * Every ref in the whole snapshot with the role and name it was read with, so a ref from any
   * page of it stays usable and is checked against what was seen when it is used.
   */
  refs: { ref: string; role: string; name: string }[];
  /** Verification widgets the snapshot cannot show, added to the text with synthetic refs. */
  verification: VerificationElement[];
  /**
   * The whole page's redacted compact snapshot, every part together, which an action's effect is
   * read from.
   */
  whole: string;
  /** The part shown. */
  page: number;
};

/**
 * The whole page's snapshot. Playwright resolves `aria-ref=` against the latest snapshot of a
 * frame, so every snapshot is of the whole page: one of a single element would leave only that
 * element's refs resolvable.
 */
export async function pageSnapshot(page: Page) {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT;
  const body = page.locator("body");
  // The caller has given the document time to be parsed; a body can exist before that, and a
  // document that never finishes parsing is read as it stands.
  await body.waitFor({ state: "attached", timeout: Math.max(1, deadline - Date.now()) });
  return body.ariaSnapshot({ mode: "ai", timeout: Math.max(1, deadline - Date.now()) });
}

/** The element's line and the lines under it, or undefined when the ref is not on the page. */
export function ariaSubtree(snapshot: string, ref: string) {
  const lines = snapshot.split("\n");
  const at = lines.findIndex((line) => line.includes(`[ref=${ref}]`));
  if (at === -1) return undefined;
  const indent = lines[at]!.search(/\S/);
  let end = at + 1;
  while (end < lines.length && lines[end]!.search(/\S/) > indent) end++;
  return lines.slice(at, end).join("\n");
}

export async function ariaObservation(
  page: Page,
  options: BrowserObserveOptions,
  /** The aria ref of an element to read only the subtree of. */
  root: string | undefined,
  redact: (value: string) => string,
  /**
   * Which part to show instead of `options.page`, given the whole snapshot and its parts' first
   * line numbers: an action's result shows the part where it changed the page.
   */
  choose?: (whole: string, starts: number[]) => number,
): Promise<AriaObservation> {
  const read = await annotateModals(
    page,
    await annotateImages(
      page,
      await annotateLinks(
        page,
        await annotateOffscreen(page, await annotateColumns(page, await pageSnapshot(page))),
      ),
    ),
  );
  // A subtree read is of one element; a verification widget belongs to the page.
  const verification = root === undefined ? await detectVerification(page) : EMPTY_VERIFICATION;
  const raw = [read, ...verification.lines].join("\n");
  const rawRefs = ariaElements(raw);
  const snapshot = redactAria(raw, redact);
  const all = ariaElements(snapshot);
  // The compact page is what the model reads and what an action's effect is read from; a read of
  // one element keeps that element's line.
  const keep = await scrollingRefs(
    page,
    rawRefs.map((element) => element.ref),
  );
  if (root !== undefined) keep.add(root);
  const origin = new URL(page.url()).origin;
  const compact = modalFirst(
    compactAria(snapshot, { keep, origin: origin === "null" ? undefined : origin }),
  );
  const view = options.full ? snapshot : compact;
  const scoped = root === undefined ? view : ariaSubtree(view, root);
  if (scoped === undefined) throw new Error("The target is no longer on the page.");
  const text = options.search ? search(scoped, options.search) : scoped;
  const pages = paginate(text);
  // An action's result is a whole compact read, whose parts are the compact page's.
  const whole = !options.search && root === undefined && !options.full;
  const wanted = choose && whole ? choose(compact, starts(pages)) : options.page;
  const index = Math.min(Math.max(0, wanted), pages.length - 1);
  const shown = pages[index] ?? "";
  const refs = new Set(ariaElements(shown).map((element) => element.ref));
  return {
    text: shown,
    // The controls on the shown page; labels and text carry refs too but are not acted on.
    elements: all
      .filter((element) => refs.has(element.ref) && isControl(element))
      .map(({ ref, role, name, options }) => {
        const element: AriaObservation["elements"][number] = { ref, role, name };
        if (options.length) element.options = options.slice(0, 100);
        return element;
      }),
    nextPage: index + 1 < pages.length ? index + 1 : undefined,
    omitted:
      index + 1 < pages.length
        ? {
            pages: pages.length - index - 1,
            recovery: `The page continues: observe with page:${index + 1}, or search for what you need.`,
          }
        : undefined,
    refs: rawRefs.map(({ ref, role, name }) => ({ ref, role, name })),
    verification: verification.elements,
    // A search reads the whole page too, so the next action's effect is read against it.
    whole: root === undefined ? compact : "",
    page: index,
  };
}

/** The line number each part starts at. */
function starts(pages: string[]) {
  const first: number[] = [];
  let line = 0;
  for (const page of pages) {
    first.push(line);
    line += page.split("\n").length;
  }
  return first;
}

function isControl(element: AriaElement) {
  return CONTROL_ROLES.has(element.role);
}

/**
 * Lines that contain the text, each shown in the largest element around it of at most
 * `SEARCH_BLOCK_LINES`, such as a listing's whole card, so one search reads what goes with a
 * match. A line in an element larger than that shows with the line before and after.
 */
function search(snapshot: string, text: string) {
  const lines = snapshot.split("\n");
  const needle = text.toLowerCase();
  const hits: string[] = [];
  let shown = -1;
  for (let index = 0; index < lines.length && hits.length < SEARCH_HITS; index++) {
    if (index <= shown || !lines[index]!.toLowerCase().includes(needle)) continue;
    const [start, end] = searchBlock(lines, index, shown);
    hits.push(lines.slice(start, end).join("\n"));
    shown = end - 1;
  }
  return hits.length ? hits.join("\n---\n") : `No line contains "${text}".`;
}

/** The lines of the largest element around line `at` that fits, starting after line `shown`. */
function searchBlock(lines: string[], at: number, shown: number): [number, number] {
  let block: [number, number] | undefined;
  let indent = Infinity;
  for (let index = at; index > shown; index--) {
    const own = lines[index]!.search(/\S/);
    if (own >= indent) continue;
    indent = own;
    let end = index + 1;
    while (end < lines.length && lines[end]!.search(/\S/) > own) end++;
    if (end - index > SEARCH_BLOCK_LINES) break;
    block = [index, end];
  }
  return block ?? [Math.max(shown + 1, at - 1), Math.min(lines.length, at + 2)];
}

/** Splits at line boundaries so a page never cuts a line, and so never a ref, in half. */
function paginate(text: string) {
  const pages: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of text.split("\n")) {
    if (size + line.length + 1 > ARIA_PAGE_CHARACTERS && current.length) {
      pages.push(current.join("\n"));
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  pages.push(current.join("\n"));
  return pages;
}
