/**
 * Why an element could not be acted on, read from Playwright's call log, and where a click on a
 * covered link would have gone. Most failures are items in a closed menu or under a banner:
 * saying so lets the model open the menu, and a link can simply be followed.
 */
import type { ElementHandle } from "patchright";

/**
 * Whether the element went away under the call, before anything reached it: the page re-rendered
 * or loaded anew, or the handle was let go.
 */
export function elementGone(error: Error) {
  return /JSHandle is disposed|Execution context was destroyed|Element is not attached to the DOM|Frame was detached/i.test(
    error.message,
  );
}

/** Playwright's error for an element that left the page before its action sent any input. */
export function detachedBeforeInput(error: Error) {
  return /Element is not attached to the DOM/.test(error.message);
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
export async function interceptorActsForTarget(element: ElementHandle) {
  return await element.evaluate((node) => {
    if (!(node instanceof HTMLElement)) return false;
    const rect = node.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
    const interceptor = node.ownerDocument.elementFromPoint(x, y);
    if (interceptor === null || interceptor === node || node.contains(interceptor)) return false;
    if (interceptor.tagName === "CANVAS" || interceptor.getAttribute("role") === "grid")
      return true;
    const labels = "labels" in node && node.labels instanceof NodeList ? [...node.labels] : [];
    if (labels.some((label) => label.contains(interceptor))) return true;
    const label = node.closest("label");
    return label !== null && (label.control === interceptor || label.contains(interceptor));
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
