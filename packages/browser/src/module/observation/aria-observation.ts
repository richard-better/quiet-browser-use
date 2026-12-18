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
  parseAriaLine,
  ariaElements,
  type AriaElement,
  type BrowserObservation,
  type BrowserObserveOptions,
} from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { snapshotReads } from "./isolated";
import { readColumns } from "./aria-columns";
import { compactAria, CONTROL_ROLES, scrollingRefs } from "./aria-compact";
import { readHints } from "./aria-hints";
import { withoutGlyphs } from "./aria-glyphs";
import { contentImageSources } from "./aria-images";
import { linkDestinations } from "./aria-links";
import { readModals, modalFirst } from "./aria-modal";
import { readOffscreen } from "./aria-offscreen";
import { searchSnapshot } from "./aria-search";
import { transparentRefs, withoutTransparent } from "./aria-transparent";
import { detectVerification, EMPTY_VERIFICATION, type VerificationElement } from "./verification";

/**
 * One page of snapshot text; a longer snapshot continues on `nextPage`. A model's request takes
 * longer and costs more the more it carries (a median 1.8 s under 8,000 tokens, 3.0 s over 30,000
 * on Google Flights), and a page's first part holds what a task acts on first, so parts are short.
 * At 16,000 characters January 20 once fell out of the date picker's first part, when the agent
 * picked days by clicking; it now types dates, and a part is sent twice at the end of a task, to
 * the model and to the finish check.
 */
export const ARIA_PAGE_CHARACTERS = 12_000;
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
 * element's refs resolvable. Every reader of a page's names reads them here: the observation and
 * the check that an element still has the role and name it was seen with.
 */
export async function pageSnapshot(page: Page) {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT;
  const body = page.locator("body");
  // The caller has given the document time to be parsed; a body can exist before that, and a
  // document that never finishes parsing is read as it stands.
  await body.waitFor({ state: "attached", timeout: Math.max(1, deadline - Date.now()) });
  // Without icon-font glyphs, so the names an action is checked against are the ones shown.
  return withoutGlyphs(
    await body.ariaSnapshot({ mode: "ai", timeout: Math.max(1, deadline - Date.now()) }),
  );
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

/** Render the independent reads in a stable order, preserving YAML quoting and children. */
export function annotateSnapshot(
  snapshot: string,
  marks: {
    columns?: ReadonlyMap<string, string>;
    offscreen?: ReadonlySet<string>;
    hints?: ReadonlyMap<string, string>;
    scrolling?: ReadonlySet<string>;
    modal?: ReadonlySet<string>;
    links?: ReadonlyMap<string, string>;
    images?: ReadonlyMap<string, string>;
  },
) {
  if (!Object.values(marks).some((values) => values.size)) return snapshot;
  return snapshot
    .split("\n")
    .map((line) => {
      const parsed = parseAriaLine(line);
      const ref = parsed?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
      if (!parsed || !ref) return line;
      const column = marks.columns?.get(ref);
      const hint = marks.hints?.get(ref);
      let attrs = "";
      if (marks.modal?.has(ref)) attrs += " [modal]";
      if (marks.scrolling?.has(ref)) attrs += " [scrollable]";
      if (hint !== undefined) attrs += ` [hint=${JSON.stringify(hint)}]`;
      if (marks.offscreen?.has(ref)) attrs += " [offscreen]";
      if (column !== undefined) attrs += ` [column=${column}]`;
      if (attrs) {
        if (/^\s*- '/u.test(line)) attrs = attrs.replaceAll("'", "''");
        // Skip any ref-like text in the accessible name, even a copy of this exact ref.
        const prefix = /^\s*- '?[a-z]+(?: "(?:[^"\\]|\\.)*")?/u.exec(line)![0];
        const marker = `[ref=${ref}]`;
        const end = line.indexOf(marker, prefix.length) + marker.length;
        line = line.slice(0, end) + attrs + line.slice(end);
      }
      const href = marks.links?.get(ref);
      const source = marks.images?.get(ref);
      if (href === undefined && source === undefined) return line;
      const indent = " ".repeat(parsed.indent + 2);
      let parent = line.endsWith(":") || parsed.value !== undefined ? line : `${line}:`;
      if (source !== undefined) parent += `\n${indent}- /src: ${JSON.stringify(source)}`;
      if (href !== undefined) parent += `\n${indent}- /url: ${JSON.stringify(href)}`;
      return parent;
    })
    .join("\n");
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
  const base = await pageSnapshot(page);
  const elements = ariaElements(base);
  const ids = elements.map((element) => element.ref);
  const reads = snapshotReads(page);
  const [columns, offscreen, links, images, hints, scrolling, modals, hidden] = await Promise.all([
    readColumns(reads, ids),
    readOffscreen(reads, ids),
    linkDestinations(reads, elements),
    contentImageSources(reads, elements),
    readHints(reads, elements, redact),
    scrollingRefs(reads, ids),
    readModals(reads, ids),
    transparentRefs(reads, ids),
  ]);
  const blocking = new Set(modals.filter((entry) => entry.blocking).map((entry) => entry.ref));
  const read = annotateSnapshot(base, {
    columns,
    offscreen,
    links,
    images,
    hints,
    scrolling,
    modal: new Set(modals.map((entry) => entry.ref)),
  });
  // A subtree read is of one element; a verification widget belongs to the page.
  const verification = root === undefined ? await detectVerification(page) : EMPTY_VERIFICATION;
  const raw = [read, ...verification.lines].join("\n");
  const rawRefs = raw === base ? elements : ariaElements(raw);
  const snapshot = redactAria(raw, redact);
  const all = snapshot === raw ? rawRefs : ariaElements(snapshot);
  // The compact page is what the model reads and what an action's effect is read from; a read of
  // one element keeps that element's line.
  const keep = new Set(scrolling);
  if (root !== undefined) keep.add(root);
  const origin = new URL(page.url()).origin;
  const compact = modalFirst(
    compactAria(withoutTransparent(snapshot, hidden), {
      keep,
      origin: origin === "null" ? undefined : origin,
    }),
    blocking,
    verification.lines,
    ARIA_PAGE_CHARACTERS,
  );
  const view = options.full ? snapshot : compact;
  const scoped = root === undefined ? view : ariaSubtree(view, root);
  if (scoped === undefined) throw new Error("The target is no longer on the page.");
  const text = options.search ? await searchSnapshot(scoped, options.search) : scoped;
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
