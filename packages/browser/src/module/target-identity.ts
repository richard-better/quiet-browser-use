import { ariaElements, COUNTED_ROLES } from "@quietlabs/browser-contract";
import type { ElementHandle, Page } from "patchright";
import { ariaSubtree, pageSnapshot } from "./observation/aria-observation";

/**
 * Live values such as a fare or loading state may change while a control keeps its meaning.
 * Preserve the rest of the accessible name comparison so recycled controls remain detectable.
 */
export function sameObservedIdentity(
  observed: { role: string; name: string },
  current: { role: string; name: string },
) {
  if (observed.role !== current.role) return false;
  if (stableName(observed.name) === stableName(current.name)) return true;
  const was = observed.name.trim().toLocaleLowerCase();
  const now = current.name.trim().toLocaleLowerCase();
  // A text field's name comes and goes as its overlay input opens and closes; typing into the same
  // node still types into that field. A field renamed outright ("Email" to "Password") may not be.
  if (TEXT_FIELDS.has(current.role) && (was === "" || now === "")) return true;
  // A control whose name gained a live value, as a date cell does when its fare arrives, still
  // names what was seen. A recycled control names something else instead, and a suffix in words
  // could change what the control does ("Continue" to "Continue and pay"). Only the suffix's words
  // count toward its length, not the live values in it: Google Flights' "Done." became "Done.
  // Search for one-way flights, departing on January 20, 2027" once a date was chosen.
  const suffix = now.slice(was.length);
  // A filter choice whose result count loaded straight after its name ("Is Hiring" became
  // "Is Hiring1466" on YC's directory) is the same choice.
  if (COUNTED_ROLES.has(current.role) && was !== "" && now.startsWith(was) && /^\d+$/u.test(suffix))
    return true;
  return (
    was !== "" &&
    now.startsWith(was) &&
    /^[^\p{L}\p{N}]/u.test(suffix) &&
    stableName(suffix).length <= 48 &&
    /\d/.test(suffix)
  );
}

const TEXT_FIELDS = new Set(["textbox", "combobox", "searchbox", "spinbutton"]);

/**
 * The role and name the observation would give the element now: its entry in a fresh snapshot of
 * the page, read by the parser that read the observed one (an unnamed element is named by the
 * text it contains). Playwright's own name for the element is not used: it leaves a generic
 * element unnamed, where the observation shows its text. The snapshot is of the whole page, as
 * one of a single element would leave only that element's refs resolvable. Null when the element
 * is not in it.
 */
export async function currentObservedIdentity(page: Page, element: ElementHandle) {
  const snapshot = await pageSnapshot(page);
  const ref = await element.evaluate((node) => {
    // SAFETY: Playwright's injected script stores `_ariaRef` on every element it names; it is read
    // defensively and a missing value rejects the target.
    return (node as { _ariaRef?: { ref?: string } })._ariaRef?.ref ?? null;
  });
  const subtree = ref === null ? undefined : ariaSubtree(snapshot, ref);
  const current = subtree === undefined ? undefined : ariaElements(subtree)[0];
  return current && current.ref === ref ? { role: current.role, name: current.name } : null;
}

function stableName(name: string) {
  return name
    .toLocaleLowerCase()
    .replace(
      /\b(?:selected|expanded|collapsed|checked|unchecked|active|current|loading(?:\s+results?)?|fetching(?:\s+results?)?)\b/g,
      " ",
    )
    .replace(
      /\b\d[\d,.]*\s*(?:passengers?|travellers?|travelers?|stops?|results?|flights?|options?|items?|adults?|children?|nights?|days?|weeks?|months?|years?|seats?|bags?|people|guests?)\b/g,
      " ",
    )
    .replace(/\b(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?\b/g, " ")
    .replace(
      /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:[a-z]+)?\s+\d{1,2}(?:,?\s+\d{4})?\b/g,
      " ",
    )
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(
      /(?:[$€£¥]\s*\d[\d,.]*(?:\s*(?:usd|eur|gbp|jpy|dollars?|euros?|pounds?|yen))?|\d[\d,.]*\s*(?:usd|eur|gbp|jpy|dollars?|euros?|pounds?|yen))/gi,
      " ",
    )
    .replace(/\b\d+\s*(?:hours?|hrs?|h)\b(?:\s*\d+\s*(?:minutes?|mins?|m)\b)?/g, " ")
    .replace(/\b\d+\s*(?:minutes?|mins?)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
