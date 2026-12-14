import { parseAriaLine } from "@quietlabs/browser-contract";
import type { ElementHandle } from "patchright";
import { BrowserFailure } from "./task";
import { blockedBy, blockedReason } from "./actionability";

export class ActionRefused extends BrowserFailure {}

/** Section editors expose spinbuttons rather than a fillable input. */
export async function keyboardField(target: ElementHandle) {
  const handle = await target.evaluateHandle((node) => {
    if (!(node instanceof HTMLElement)) return null;
    if (node.isContentEditable || node.getAttribute("role") === "spinbutton") return node;
    const wrapper = node.parentElement;
    if (!wrapper || wrapper === node.ownerDocument.body) return null;
    const box = node.getBoundingClientRect();
    const hit = node.ownerDocument.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    const editor = wrapper.querySelector<HTMLElement>('[contenteditable="true"]');
    return editor && hit && editor.contains(hit) ? editor : null;
  });
  const element = handle.asElement();
  if (!element) await handle.dispose();
  return element;
}

type NativeOption = { label: string; value: string; disabled: boolean };

/**
 * Models often write an option the way they read it ("united states" for "United States of
 * America"), so an exact value or label wins, then a label or value equal up to case and
 * whitespace, then the one enabled label that starts with it. Several equally good matches are
 * returned as a list so the caller can refuse rather than pick one.
 */
export function matchNativeOption(
  options: NativeOption[],
  want: string,
): NativeOption | NativeOption[] | undefined {
  const exact =
    options.find((option) => option.value === want) ??
    options.find((option) => option.label === want);
  if (exact) return exact;
  const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = normal(want);
  if (!wanted) return undefined;
  const equal = options.filter(
    (option) => normal(option.label) === wanted || normal(option.value) === wanted,
  );
  if (equal.length) return equal.length === 1 ? equal[0] : equal;
  const prefixed = options.filter(
    (option) => !option.disabled && normal(option.label).startsWith(wanted),
  );
  if (prefixed.length) return prefixed.length === 1 ? prefixed[0] : prefixed;
  return undefined;
}

export async function selectValues(target: ElementHandle, values: string[]) {
  if (await target.evaluate((node) => node instanceof HTMLSelectElement)) {
    const options = await target.evaluate((node) =>
      node instanceof HTMLSelectElement
        ? [...node.options].map((option) => ({
            label: option.label,
            value: option.value,
            disabled:
              option.disabled ||
              (option.parentElement instanceof HTMLOptGroupElement &&
                option.parentElement.disabled),
          }))
        : [],
    );
    const describe = (list: NativeOption[]) =>
      list
        .map(
          (option) =>
            `${JSON.stringify(option.label)} (value=${JSON.stringify(option.value)}${option.disabled ? ", disabled" : ""})`,
        )
        .join(", ") || "(none)";
    const choices = values.map((value) => {
      const match = matchNativeOption(options, value);
      if (Array.isArray(match))
        throw new ActionRefused(
          `Option ${JSON.stringify(value)} matches several options: ${describe(match)}. Give its full label or value.`,
        );
      if (!match || match.disabled)
        throw new ActionRefused(
          `Option was not found or is disabled. Available options: ${describe(options)}.`,
        );
      return match;
    });
    await target.selectOption(choices.map((option) => ({ value: option.value })));
    return;
  }
  try {
    await target.click({ noWaitAfter: true });
  } catch (error) {
    if (error instanceof Error && blockedBy(error)) throw new ActionRefused(blockedReason(error));
    throw error;
  }
  const frame = await target.ownerFrame();
  if (!frame) throw new ActionRefused("The selection control left the page. Observe again.");
  const controls = await target.getAttribute("aria-controls");
  const scope = controls
    ? frame.locator(`[id=${JSON.stringify(controls)}]`)
    : frame.locator("body");
  const options = scope.getByRole("option").filter({ visible: true });
  await options
    .first()
    .waitFor({ state: "visible", timeout: 1500 })
    .catch(() => {});
  for (const value of values) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exact = scope.getByRole("option", { name: new RegExp(`^${escaped}$`, "i") });
    const contains = scope.getByRole("option", { name: new RegExp(escaped, "i") });
    const choice = (await exact.count()) ? exact : contains;
    if (!(await choice.count())) {
      const names = await Promise.all(
        (await options.all()).map(
          async (option) =>
            parseAriaLine((await option.ariaSnapshot()).split("\n")[0] ?? "")?.name ?? "(unnamed)",
        ),
      );
      throw new ActionRefused(
        `Option "${value}" was not found. Available options: ${names.join(", ") || "(none)"}. Click it, then click the option.`,
      );
    }
    if ((await choice.count()) > 1) {
      const previews = await Promise.all(
        (await choice.all()).slice(0, 5).map((option) => option.ariaSnapshot()),
      );
      throw new ActionRefused(
        `Option ${JSON.stringify(value)} is ambiguous. Matching options: ${previews.join("; ")}. Observe and choose its ref.`,
      );
    }
    await choice.click({ noWaitAfter: true });
  }
}

export async function waitForSuggestions(target: ElementHandle) {
  const autocomplete = await target.evaluate(
    (node) =>
      node instanceof Element &&
      (node.hasAttribute("aria-autocomplete") ||
        node.getAttribute("aria-haspopup") === "listbox" ||
        node.getAttribute("role") === "combobox" ||
        (node.getAttribute("aria-controls") ?? "")
          .split(/\s+/)
          .some((id) => node.ownerDocument.getElementById(id)?.getAttribute("role") === "listbox")),
  );
  if (!autocomplete) return;
  const frame = await target.ownerFrame();
  await frame
    ?.locator('[role="option"],[role="listbox"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 1500 })
    .catch(() => {});
}

/** Only errors that prove the driver refused input are safe to report as failures. */
export function refusedInput(error: Error) {
  if (/not a checkbox or radio button/i.test(error.message))
    return "The element is not a checkbox or radio button. Use click for this control.";
  if (/not a <select>/i.test(error.message))
    return "The element is not a native select. Click it, then click the option.";
  if (
    /not (?:an? )?(?:<input>|editable)|cannot fill|does not have a role allowing/i.test(
      error.message,
    )
  )
    return "The element is not editable. Click it and type with keys.";
  return undefined;
}

/** Use pointer-based human typing only when its initial click can reach the field. */
export async function pointerReachesField(target: ElementHandle) {
  return await target.evaluate((node) => {
    if (!(node instanceof Element)) return false;
    const box = node.getBoundingClientRect();
    const hit = node.ownerDocument.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    return hit !== null && node.contains(hit);
  });
}
