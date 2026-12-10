/**
 * Finding an action's element by its role and name instead of a ref. A ref names only an
 * element the model has already seen, so a list of actions could not reach a dropdown's option,
 * a field's suggestion or a picker's day that an earlier action in the same list reveals; each
 * cost a turn of its own. A name is looked up when its action runs, in the page the action
 * before it left, and must name exactly one element there.
 */
import { ariaElements, type AriaElement } from "./aria";

/**
 * An element as an action names it: the accessible name it shows, and its role when given.
 * `exact` takes only an element with exactly that name, never one whose name it begins.
 */
export type NamedTarget = { name: string; role?: string; exact?: boolean };

const INPUT_ROLES = ["textbox", "searchbox", "combobox", "spinbutton"];

/** Roles that type into a field. */
const typed = (role: string) => INPUT_ROLES.includes(role);

const normal = (text: string) => text.toLowerCase().replace(/\s+/gu, " ").trim();

/** `name` begins with `prefix` as words, as "Done. Search for flights" begins with "Done". */
function startsAsWords(name: string, prefix: string) {
  return name.startsWith(prefix) && !/[\p{L}\p{N}]/u.test(name.charAt(prefix.length));
}

/**
 * Roles a filter list's choices take. A site may append a choice's result count straight to its
 * name once the counts load ("Summer 2022" becomes "Summer 20221" on YC's directory), so such a
 * name followed by digits alone still names that choice.
 */
export const COUNTED_ROLES = new Set([
  "checkbox",
  "radio",
  "option",
  "menuitemcheckbox",
  "menuitemradio",
  "switch",
]);

/** Roles that only hold or label content; a control of the same name is what an action means. */
const CONTENT_ROLES = new Set([
  "generic",
  "img",
  "image",
  "heading",
  "paragraph",
  "text",
  "strong",
  "emphasis",
  "group",
  "region",
  "list",
  "listitem",
  "cell",
  "gridcell",
  "row",
  "figure",
  "article",
  "section",
  "banner",
  "navigation",
  "main",
  "complementary",
  "contentinfo",
  "presentation",
  "none",
  "label",
  "LabelText",
  "caption",
  "note",
  "status",
  "tooltip",
]);

const shown = (element: AriaElement) =>
  `${element.role} ${JSON.stringify(element.name.slice(0, 80))} [ref=${element.ref}]`;

/**
 * The ref of the one element `target` names in `page`, or why there is none. An exact name wins
 * over one the target's name only begins; an element shown off the page loses to one on it.
 * An action that types looks only at fields.
 */
export function resolveNamed(
  /** Snapshot texts to look in, such as a page and what an action changed on it. */
  texts: readonly string[],
  target: NamedTarget,
  typing: boolean,
): { ref: string; role: string; name: string } | { error: string } {
  const elements = new Map<string, AriaElement>();
  for (const text of texts)
    for (const element of ariaElements(text))
      if (!elements.has(element.ref)) elements.set(element.ref, element);
  const wanted = normal(target.name);
  const role = target.role?.toLowerCase();
  const candidates = [...elements.values()].filter(
    (element) =>
      !element.states.includes("aria-hidden") &&
      !element.states.includes("disabled") &&
      (role ? element.role === role || (typing && typed(role) && typed(element.role)) : true) &&
      (!typing || typed(element.role)),
  );
  const exact = candidates.filter((element) => normal(element.name) === wanted);
  const begun = candidates.filter((element) => startsAsWords(normal(element.name), wanted));
  const counted = candidates.filter((element) => {
    const name = normal(element.name);
    return (
      COUNTED_ROLES.has(element.role) &&
      wanted !== "" &&
      name.startsWith(wanted) &&
      /^\d+$/u.test(name.slice(wanted.length))
    );
  });
  for (const tier of target.exact ? [exact, counted] : [exact, begun, counted]) {
    if (!tier.length) continue;
    const onPage = tier.filter((element) => !element.states.includes("offscreen"));
    const shownHere = onPage.length ? onPage : tier;
    // A control and the text that labels it often share a name ("Calculate" the button and the
    // heading above it); the action means the control.
    const controls = shownHere.filter((element) => !CONTENT_ROLES.has(element.role));
    const chosen = controls.length === 1 ? controls : shownHere;
    if (chosen.length === 1)
      return { ref: chosen[0]!.ref, role: chosen[0]!.role, name: chosen[0]!.name };
    return {
      error: `${chosen.length} elements match ${describe(target)}: ${chosen.slice(0, 5).map(shown).join("; ")}. Use one's ref, or a fuller name.`,
    };
  }
  const near = candidates
    .filter((element) => wanted && normal(element.name).includes(wanted))
    .slice(0, 5);
  return {
    error: `No element matches ${describe(target)} on the page now.${near.length ? ` Elements with that in their name: ${near.map(shown).join("; ")}.` : ""} Act by ref on what the page shows.`,
  };
}

function describe(target: NamedTarget) {
  return `${target.role ? `${target.role} ` : ""}${JSON.stringify(target.name)}`;
}
