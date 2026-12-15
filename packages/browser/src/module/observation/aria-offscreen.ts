/**
 * Marks elements laid out where no one can see or scroll to them.
 *
 * An aria snapshot keeps an element that is rendered but placed outside the page, as a closed
 * drawer, filter sheet or side menu often is (translated left of the page, or right of a page
 * that does not scroll sideways). Such an element reads like any other, a click on it fails, and
 * opening its panel changes nothing the snapshot shows, so the model cannot tell the panel opened.
 * Each such element whose nearest shown ancestor is on the page gets an `[offscreen]` attribute
 * after its ref; its descendants are off the page with it.
 */
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

/** Elements scanned per page, so a huge document costs a bounded amount of layout reads. */
const MAX_ELEMENTS = 30_000;
const offscreenSchema = z.array(z.string());

export async function readOffscreen(page: Page, refs: string[]) {
  if (!refs.length) return new Set<string>();
  const input = { refs, maxElements: MAX_ELEMENTS };
  try {
    const found = offscreenSchema.parse(
      await evaluateIsolated(page.mainFrame(), offscreenRefs, input),
    );
    return new Set(found);
  } catch {
    return new Set<string>();
  }
}

/** Runs in the page: the shown refs laid out entirely outside the area a reader can reach. */
function offscreenRefs(input: { refs: string[]; maxElements: number }) {
  const shown = new Set(input.refs);
  const refOf = (element: Element) => {
    // SAFETY: Playwright's snapshot sets `_ariaRef` to `{ role, name, ref }` on each element it
    // gives a ref; an element it never read has none.
    const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
    return ref !== undefined && shown.has(ref) ? ref : undefined;
  };
  const root = document.scrollingElement ?? document.documentElement;
  const clipsX = (element: Element | null) =>
    element !== null && ["hidden", "clip"].includes(getComputedStyle(element).overflowX);
  // The page scrolls sideways only when it is wider than the window and its root lets it.
  const scrollsX =
    root.scrollWidth > root.clientWidth &&
    !clipsX(document.documentElement) &&
    !clipsX(document.body);
  const right = scrollsX ? root.scrollWidth : root.clientWidth;
  const outside = (element: Element) => {
    const box = element.getBoundingClientRect();
    // An element without a box (display: contents, an empty wrapper) has no position to judge.
    if (box.width === 0 && box.height === 0) return false;
    const left = box.left + scrollX;
    const top = box.top + scrollY;
    // Above or left of the page's start no scroll reaches; below the end a page can still grow,
    // and a page that locks its scroll for a dialog has content below the window.
    return left + box.width <= 0 || top + box.height <= 0 || left >= right;
  };
  const found: string[] = [];
  const off = new Set<Element>();
  /** The nearest ancestor the snapshot shows, across shadow roots. */
  const shownAncestor = (element: Element) => {
    let current: Node | null = element.parentNode;
    while (current) {
      if (current instanceof ShadowRoot) current = current.host;
      if (!(current instanceof Element)) return undefined;
      if (refOf(current) !== undefined) return current;
      current = current.parentNode;
    }
    return undefined;
  };
  let scanned = 0;
  // Parents come before their children, so an ancestor is judged before its descendants.
  const visit = (scope: Document | ShadowRoot) => {
    for (const element of scope.querySelectorAll("*")) {
      if (++scanned > input.maxElements) return;
      const ref = refOf(element);
      if (ref !== undefined && outside(element)) {
        off.add(element);
        const ancestor = shownAncestor(element);
        if (ancestor === undefined || !off.has(ancestor)) found.push(ref);
      }
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return found;
}
