/**
 * Marks the dialog or overlay that covers the page, and puts it first.
 *
 * An aria snapshot keeps document order, and a site's consent dialog or location popup is often
 * the last thing in its document. On bbc.com/news the consent dialog, in an iframe, was on the
 * observation's second part, and a search of the first for "Accept" found nothing (council
 * comparison with OpenCode Browse, 2026-11-29); a shop's location popup took an agent about 12
 * actions (`evals/src/causes/cart.ts`). The element that covers the middle of the window, or a
 * modal dialog, gets a `[modal]` attribute after its ref, and the default view starts with it.
 *
 * A modal dialog (`aria-modal`, an open modal `<dialog>`, an alert dialog) keeps the page behind it
 * from taking input until it closes, and the default view leaves that page out, as Chrome's
 * accessibility tree does: Google Flights' date picker put 40,000 characters of the search page
 * behind it into its snapshot, which pushed the picker's own Done button to the snapshot's second
 * part (batch 2026-12-08T07-53-23.663Z). A layer found only by covering the window stays with the
 * page, which it may not block.
 */
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

const REF = /\[ref=([^\]\s]+)\]/;
const MODAL = " [modal]";
const modalsSchema = z.array(z.object({ ref: z.string(), blocking: z.boolean() }));

/**
 * The snapshot with the covering dialog or overlay marked, and the refs of the modal dialogs among
 * them; unchanged when the page cannot say.
 */
export async function annotateModals(
  page: Page,
  snapshot: string,
): Promise<{ snapshot: string; blocking: Set<string> }> {
  const refs = [...snapshot.matchAll(new RegExp(REF, "g"))].map((match) => match[1]!);
  const none = { snapshot, blocking: new Set<string>() };
  if (!refs.length) return none;
  let modals: z.infer<typeof modalsSchema>;
  try {
    modals = modalsSchema.parse(await evaluateIsolated(page.mainFrame(), modalRefs, refs));
  } catch {
    return none;
  }
  if (!modals.length) return none;
  const modal = new Set(modals.map((found) => found.ref));
  return {
    snapshot: snapshot
      .split("\n")
      .map((line) => {
        const ref = REF.exec(line)?.[1];
        return ref !== undefined && modal.has(ref)
          ? line.replace(`[ref=${ref}]`, `[ref=${ref}]${MODAL}`)
          : line;
      })
      .join("\n"),
    blocking: new Set(modals.filter((found) => found.blocking).map((found) => found.ref)),
  };
}

/** What stands in for the page behind a modal dialog. */
export const BEHIND_MODAL = (lines: number) =>
  `[The page behind the dialog takes no input until the dialog closes; its ${lines} lines are left out. Close the dialog to use it.]`;

/**
 * The snapshot with each marked element's lines moved to the start, in the order they came, and
 * the rest left out when one of them is a modal dialog in `blocking`, but for the `kept` lines,
 * such as a verification widget's, which the page cannot show itself.
 */
export function modalFirst(
  snapshot: string,
  blocking: ReadonlySet<string> = new Set(),
  kept: readonly string[] = [],
  /** The characters of a snapshot's first part, which a long dialog's last lines are moved into. */
  part = Number.POSITIVE_INFINITY,
) {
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
  if (!first.length) return snapshot;
  first.splice(0, first.length, ...endsFirst(first, part));
  const blocked = first.some((line) => {
    const ref = REF.exec(line)?.[1];
    return ref !== undefined && blocking.has(ref) && line.includes(`]${MODAL}`);
  });
  const shown = rest.filter((line) => kept.includes(line));
  const behind = rest.filter((line) => /^\s*- /u.test(line) && !kept.includes(line)).length;
  if (blocked && behind) return [...first, BEHIND_MODAL(behind), ...shown].join("\n");
  return [...first, ...rest].join("\n");
}

/**
 * A dialog's lines with its last ones moved up after its first, when it is longer than a part.
 * A dialog's Done, Apply or Close is usually its last line: Google Flights' date picker, with a
 * fare on every day of twelve months, ran to 43,000 characters, and its Done button was on the
 * second part (batch 2026-12-08T20-47-08.680Z). Browser Use's ultrafast mode keeps a long page's
 * top and its last fifth for the same reason.
 */
function endsFirst(lines: string[], part: number) {
  const size = (some: string[]) => some.reduce((total, line) => total + line.length + 1, 0);
  if (size(lines) <= part) return lines;
  let head = 0;
  for (let used = 0; head < lines.length && used + lines[head]!.length + 1 <= part * 0.7; head++)
    used += lines[head]!.length + 1;
  let tail = lines.length;
  for (let used = 0; tail > head && used + lines[tail - 1]!.length + 1 <= part * 0.2; tail--)
    used += lines[tail - 1]!.length + 1;
  if (tail === lines.length || tail <= head) return lines;
  return [
    ...lines.slice(0, head),
    `[The dialog's last lines follow; ${tail - head} lines from its middle come after them.]`,
    ...lines.slice(tail),
    `[The dialog's middle:]`,
    ...lines.slice(head, tail),
  ];
}

/**
 * Runs in the main frame: the shown refs of what blocks the page, each with whether it is a modal
 * dialog that keeps the page behind it from taking input. A modal dialog, and whatever
 * covers the middle of the window: the dialog it is in, or the fixed layer it is in when the page
 * behind that layer shows at least as many elements, as a consent frame's overlay does and an
 * app laid out in one fixed box does not. Only the outermost of nested ones.
 */
function modalRefs(refs: string[]): { ref: string; blocking: boolean }[] {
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
  const blocking = new Set<Element>();
  for (const element of elements)
    if (
      isDialog(element) &&
      refOf(element) !== undefined &&
      visible(element) &&
      (element.getAttribute("aria-modal") === "true" ||
        element.getAttribute("role") === "alertdialog" ||
        element.matches(":modal"))
    ) {
      found.add(element);
      blocking.add(element);
    }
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
  return outermost.map((element) => ({ ref: refOf(element)!, blocking: blocking.has(element) }));
}
