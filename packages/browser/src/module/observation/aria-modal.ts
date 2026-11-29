/**
 * Marks the dialog or overlay that covers the page, and puts it first.
 *
 * An aria snapshot keeps document order, and a site's consent dialog or location popup is often
 * the last thing in its document. On bbc.com/news the consent dialog, in an iframe, was on the
 * observation's second part, and a search of the first for "Accept" found nothing (council
 * comparison with OpenCode Browse, 2026-11-29); a shop's location popup took an agent about 12
 * actions (`evals/src/causes/cart.ts`). The element that covers the middle of the window, or a
 * modal dialog, gets a `[modal]` attribute after its ref, and the default view starts with it.
 */
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

const REF = /\[ref=([^\]\s]+)\]/;
const MODAL = " [modal]";
const refsSchema = z.array(z.string());

/** The snapshot with the covering dialog or overlay marked; unchanged when the page cannot say. */
export async function annotateModals(page: Page, snapshot: string): Promise<string> {
  const refs = [...snapshot.matchAll(new RegExp(REF, "g"))].map((match) => match[1]!);
  if (!refs.length) return snapshot;
  let modal: Set<string>;
  try {
    modal = new Set(refsSchema.parse(await evaluateIsolated(page.mainFrame(), modalRefs, refs)));
  } catch {
    return snapshot;
  }
  if (!modal.size) return snapshot;
  return snapshot
    .split("\n")
    .map((line) => {
      const ref = REF.exec(line)?.[1];
      return ref !== undefined && modal.has(ref)
        ? line.replace(`[ref=${ref}]`, `[ref=${ref}]${MODAL}`)
        : line;
    })
    .join("\n");
}

/** The snapshot with each marked element's lines moved to the start, in the order they came. */
export function modalFirst(snapshot: string) {
  const lines = snapshot.split("\n");
  const first: string[] = [];
  const rest: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    if (!/^\s*- /u.test(line) || !line.includes(`]${MODAL}`)) {
      rest.push(line);
      continue;
    }
    const indent = line.search(/\S/);
    let end = at + 1;
    while (end < lines.length && lines[end]!.search(/\S/) > indent) end++;
    for (const moved of lines.slice(at, end)) first.push(moved.slice(indent));
    at = end - 1;
  }
  return first.length ? [...first, ...rest].join("\n") : snapshot;
}

/**
 * Runs in the main frame: the shown refs of what blocks the page. A modal dialog, and whatever
 * covers the middle of the window: the dialog it is in, or the fixed layer it is in when the page
 * behind that layer shows at least as many elements, as a consent frame's overlay does and an
 * app laid out in one fixed box does not. Only the outermost of nested ones.
 */
function modalRefs(refs: string[]) {
  const shown = new Set(refs);
  const refOf = (element: Element) => {
    // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
    const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
    return ref !== undefined && shown.has(ref) ? ref : undefined;
  };
  const parentOf = (element: Element) => {
    const parent = element.parentNode;
    return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
  };
  const isDialog = (element: Element) =>
    ["dialog", "alertdialog"].includes(element.getAttribute("role") ?? "") ||
    (element instanceof HTMLDialogElement && element.open);
  const visible = (element: Element) => {
    const box = element.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      box.right > 0 &&
      box.bottom > 0 &&
      box.left < innerWidth &&
      box.top < innerHeight &&
      getComputedStyle(element).visibility !== "hidden"
    );
  };
  const elements: Element[] = [];
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      elements.push(element);
    }
  }
  const found = new Set<Element>();
  for (const element of elements)
    if (
      isDialog(element) &&
      refOf(element) !== undefined &&
      visible(element) &&
      (element.getAttribute("aria-modal") === "true" ||
        element.getAttribute("role") === "alertdialog" ||
        element.matches(":modal"))
    )
      found.add(element);
  // What a click in the middle of the window lands in, through open shadow roots.
  let hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(innerWidth / 2, innerHeight / 2);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const path: Element[] = [];
  for (let element = hit; element; element = parentOf(element)) path.push(element);
  const dialog = path.findLast((element) => isDialog(element) && refOf(element) !== undefined);
  const fixed = path.findLastIndex(
    (element) =>
      element !== document.body &&
      element !== document.documentElement &&
      getComputedStyle(element).position === "fixed",
  );
  const layer = path[fixed];
  const layerShown = path.slice(0, fixed + 1).findLast((element) => refOf(element) !== undefined);
  if (dialog) found.add(dialog);
  else if (layer && layerShown) {
    let inside = 0;
    let outside = 0;
    for (const element of elements)
      if (refOf(element) !== undefined) {
        if (layer.contains(element)) inside++;
        else outside++;
      }
    if (outside >= inside) found.add(layerShown);
  }
  const outermost = [...found].filter(
    (element) =>
      ![...found].some((other) => {
        if (other === element) return false;
        for (let at = parentOf(element); at; at = parentOf(at)) if (at === other) return true;
        return false;
      }),
  );
  return outermost.map((element) => refOf(element)!);
}
