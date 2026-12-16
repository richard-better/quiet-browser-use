/**
 * Why an element could not be acted on, read from Playwright's call log, and where a click on a
 * covered link would have gone. Most failures are items in a closed menu or under a banner:
 * saying so lets the model open the menu, and a link can simply be followed.
 */
import type { ElementHandle, Page } from "patchright";

/**
 * Whether the element went away under the call, before anything reached it: the page re-rendered
 * or loaded anew, or the handle was let go.
 */
export function elementGone(error: Error) {
  // Patchright can lose the handle while checking a field on a live page.
  // Only a named step in the same document can resolve it again before input.
  if (/waitForElementState: Target page, context or browser has been closed/i.test(error.message))
    return true;
  return /JSHandle is disposed|Execution context was destroyed|Element is not attached to the DOM|Frame was detached|Could not find object with given id/i.test(
    error.message,
  );
}

/** Playwright's error for an element that left the page before its action sent any input. */
export function detachedBeforeInput(error: Error) {
  // Scrolling the element into view comes before any input; its object gone means it went away.
  return /Element is not attached to the DOM|DOM\.scrollIntoViewIfNeeded\): Could not find object/.test(
    error.message,
  );
}

/** What Playwright's call log says kept a timed-out element action from happening. */
export function blockedBy(error: Error) {
  if (error.name !== "TimeoutError") return undefined;
  const log = error.message.split("\n").slice(1);
  const seen = (text: string) => log.some((line) => line.includes(text));
  if (seen("intercepts pointer events")) return "covered";
  if (seen("element is not visible")) return "hidden";
  if (seen("element is outside of the viewport")) return "offscreen";
  if (seen("element is not enabled")) return "disabled";
  if (seen("element is not editable")) return "readonly";
  return "unusable";
}

/**
 * Whether what covers the element takes the click for it, so a click can go to the element
 * itself: a canvas or grid painted over a control, or the control's own label. A label and its
 * control are one control, and sites style a custom checkbox, radio or swatch by laying one over
 * the other; a click on either sets the control.
 */
export async function interceptorActsForTarget(element: ElementHandle, error?: Error) {
  return await element.evaluate(
    (node, cover) => {
      if (!(node instanceof HTMLElement)) return false;
      const labels = "labels" in node && node.labels instanceof NodeList ? [...node.labels] : [];
      if (cover?.startsWith("<label")) {
        const id = cover.match(/for=["']([^"']+)["']/)?.[1];
        if (
          id &&
          labels.some((label) => (label instanceof Element && label.getAttribute("for")) === id)
        )
          return true;
        if (node.closest("label")) return true;
      }
      const rect = node.getBoundingClientRect();
      const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
      const interceptor = node.ownerDocument.elementFromPoint(x, y);
      if (interceptor === null || interceptor === node || node.contains(interceptor)) return false;
      if (interceptor.tagName === "CANVAS" || interceptor.getAttribute("role") === "grid")
        return true;
      if (labels.some((label) => label.contains(interceptor))) return true;
      const label = node.closest("label");
      return label !== null && (label.control === interceptor || label.contains(interceptor));
    },
    error ? coveringElement(error) : undefined,
  );
}

/**
 * Whether what covers a text field is the field's own decoration: an element with no behaviour of
 * its own, such as an icon, inside a wrapper about the field's size. Typing reaches the field
 * without a pointer, so the icon is no reason to refuse; a dialog or banner over the field is
 * never inside such a wrapper. Picsart's URL box on imgur sits shrunk under its link icon until
 * that icon is clicked (live comparison 2026-11-21T20-05-59.929Z, run 020).
 */
export async function coverDecoratesField(element: ElementHandle) {
  return await element.evaluate((node) => {
    if (!(node instanceof HTMLElement)) return false;
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
    const cover = node.ownerDocument.elementFromPoint(x, y);
    if (cover === null || cover === node || node.contains(cover)) return false;
    // A wrapper of the field's own: its parent or grandparent, at most twice its size each way.
    let wrapper: Element | null = node.parentElement;
    for (let depth = 0; wrapper && depth < 2 && !wrapper.contains(cover); depth++)
      wrapper = wrapper.parentElement;
    if (!wrapper?.contains(cover)) return false;
    const box = wrapper.getBoundingClientRect();
    if (box.width > rect.width * 2 + 16 || box.height > rect.height * 2 + 16) return false;
    // The cover and what holds it up to the wrapper do nothing themselves. (No named helper
    // here: esbuild's keepNames would wrap it in `__name`, which the page does not define.)
    const acting =
      'a[href],button,input,select,textarea,label,[onclick],[role="button"],[role="link"],[role="dialog"],[tabindex]';
    for (let at: Element | null = cover; at && at !== wrapper; at = at.parentElement)
      if (at.matches(acting)) return false;
    return true;
  });
}

/** The element Playwright's call log says receives the pointer events instead, as a short tag. */
function coveringElement(error: Error) {
  const line = error.message.split("\n").find((text) => text.includes("intercepts pointer events"));
  const tag = line?.match(/<[a-z][^\n]*>/i)?.[0];
  return tag && tag.length > 160 ? `${tag.slice(0, 157)}...>` : tag;
}

/** What blocked an element action, and what to try next. */
export function blockedReason(error: Error) {
  switch (blockedBy(error)) {
    case undefined:
      return error.message.split("\n")[0] ?? "The element could not be used.";
    case "covered": {
      const cover = coveringElement(error);
      return `The element is covered by ${cover ?? "another element"}, usually a cookie or consent banner, a dialog or a closed menu. Accept or close it first, or open the menu that contains the element, observe the page again, then retry. A link can be navigated to instead. Do not click unrelated links.`;
    }
    case "hidden":
      return "The element is hidden. Open the menu or section that contains it (hover or click its parent), scroll to it, or navigate to its link.";
    case "offscreen":
      return "The element lies outside the page, where a closed drawer, filter sheet or menu keeps its items, and scrolling does not reach it. Open the control that shows it (a Filters, Menu or More button), observe again, then retry; or navigate to its link.";
    case "disabled":
      return "The element is disabled. Fill in or choose what it depends on first.";
    case "readonly":
      return "The element cannot be typed into.";
    case "unusable":
      return "The element never became usable; try another element or approach.";
  }
}

/** The address of the link an element is or sits in, unless it only points into this page. */
export async function linkOf(element: ElementHandle, pageUrl: string) {
  const href = await element
    .evaluate((node) =>
      node instanceof Element
        ? ((node.closest("a[href]") ?? node.querySelector("a[href]"))?.getAttribute("href") ?? null)
        : null,
    )
    .catch(() => null);
  if (!href) return undefined;
  const url = new URL(href, pageUrl);
  const here = new URL(pageUrl);
  if (!/^https?:$/.test(url.protocol)) return undefined;
  if (url.origin + url.pathname + url.search === here.origin + here.pathname + here.search)
    return undefined;
  return url.href;
}

/** A small empty sibling can paint a control without owning an interaction. */
export async function passiveCoverPoint(element: ElementHandle) {
  return await element.evaluate((node) => {
    if (!(node instanceof HTMLElement)) return undefined;
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const cover = node.ownerDocument.elementFromPoint(x, y);
    if (!cover || cover === node || node.contains(cover)) return undefined;
    const acting =
      "a[href],button,input,select,textarea,label,[role],[tabindex],[contenteditable],[onclick]";
    if (cover.matches(acting) || cover.querySelector(acting) || cover.textContent?.trim())
      return undefined;
    const box = cover.getBoundingClientRect();
    const inside =
      box.left >= rect.left - 2 &&
      box.top >= rect.top - 2 &&
      box.right <= rect.right + 2 &&
      box.bottom <= rect.bottom + 2;
    const equal = Math.abs(box.width - rect.width) <= 4 && Math.abs(box.height - rect.height) <= 4;
    if (!inside && !equal) return undefined;
    return { x, y };
  });
}

/** A real pointer click, recording the event target before a site's click handler removes it. */
export async function clickCoveredCentre(page: Page, target: ElementHandle, guard: () => void) {
  const box = await target.boundingBox();
  if (!box) throw new Error("The covered target has no visible box.");
  const receipt = await target.evaluateHandle((node) => {
    if (!(node instanceof Element)) throw new Error("The click target is not an element.");
    const document = node.ownerDocument;
    let finish: ((recipient: string) => void) | undefined;
    const received = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const state = {
      received,
      capture(event: Event) {
        const hit = event.composedPath()[0];
        if (!(hit instanceof Element)) return;
        const tag = hit.tagName.toLowerCase();
        const name = hit.getAttribute("aria-label");
        finish?.(name ? `${tag} ${JSON.stringify(name)}` : tag);
      },
      cleanup() {
        document.removeEventListener("click", state.capture, true);
        finish?.("no element (no click event)");
      },
    };
    document.addEventListener("click", state.capture, { capture: true, once: true });
    return state;
  });
  // Receive the click during capture, before its handler can navigate away from this document.
  const received = receipt.evaluate((state) => state.received).catch(() => undefined);
  try {
    guard();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  } finally {
    await receipt.evaluate((state) => state.cleanup()).catch(() => {});
    await receipt.dispose().catch(() => {});
  }
  return (await received) ?? "an element whose document navigated before its click could be read";
}
