import type { ElementHandle } from "patchright";

/**
 * Detect recycled nodes and changed meaning, even without document navigation. `expectedFill` is
 * the text a fill is about to type, which the fingerprint shows in place of the field's current
 * value. It is put in here, never sent to the page, since it may be an owner's value.
 */
export async function targetFingerprint(element: ElementHandle, expectedFill?: string) {
  const read = await element.evaluate((node) => {
    if (!(node instanceof Element) || !node.isConnected) return null;
    const editable = node instanceof HTMLElement && node.isContentEditable;
    const field =
      node instanceof HTMLInputElement ||
      node instanceof HTMLTextAreaElement ||
      node instanceof HTMLSelectElement;
    return {
      editable,
      field,
      parts: [
        node.tagName,
        node.textContent,
        node.getAttribute("href"),
        node.getAttribute("type"),
        node.getAttribute("role"),
        node.getAttribute("aria-label"),
        node.getAttribute("aria-labelledby"),
        node.getAttribute("aria-checked"),
        node.getAttribute("aria-expanded"),
        node.hasAttribute("disabled"),
        node.hasAttribute("readonly"),
        field ? node.value : null,
      ],
    };
  });
  if (!read) return null;
  const parts = [...read.parts];
  if (expectedFill !== undefined) {
    if (read.editable) parts[1] = expectedFill;
    if (read.field) parts[11] = expectedFill;
  }
  return JSON.stringify(parts);
}
