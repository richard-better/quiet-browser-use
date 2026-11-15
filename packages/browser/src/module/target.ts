import type { ElementHandle } from "patchright";

/** Detect recycled nodes and changed meaning, even without document navigation. */
export async function targetFingerprint(element: ElementHandle, expectedFill?: string) {
  return await element.evaluate((node, expectedFill) => {
    if (!(node instanceof Element) || !node.isConnected) return null;
    return JSON.stringify([
      node.tagName,
      expectedFill !== undefined && node instanceof HTMLElement && node.isContentEditable
        ? expectedFill
        : node.textContent,
      node.getAttribute("href"),
      node.getAttribute("type"),
      node.getAttribute("role"),
      node.getAttribute("aria-label"),
      node.getAttribute("aria-labelledby"),
      node.getAttribute("aria-checked"),
      node.getAttribute("aria-expanded"),
      node.hasAttribute("disabled"),
      node.hasAttribute("readonly"),
      node instanceof HTMLInputElement ||
      node instanceof HTMLTextAreaElement ||
      node instanceof HTMLSelectElement
        ? (expectedFill ?? node.value)
        : null,
    ]);
  }, expectedFill);
}
