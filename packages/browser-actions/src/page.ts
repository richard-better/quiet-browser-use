/**
 * What a browser helper's page tools share with the model: how an action's outcome and the
 * page after it read, how an action is described for Jev and approval, and which actions a site
 * might keep. Every action result ends with the page's snapshot, and only the newest snapshot is
 * sent to the model.
 */
import { findSnapshotRef, type AriaElement } from "@quietlabs/browser-contract";
import { z } from "zod";
import type { BrowserAction, Snapshot } from "./actions";

/** Separates an action's outcome from the page snapshot after it in a tool result. */
export const SNAPSHOT_MARKER = "\n--- page snapshot ---\n";
/** What an older snapshot is cut down to, so the model sees one page at a time. */
export const SUPERSEDED =
  "[Older page snapshot removed; the latest one is further down. Refs from removed snapshots remain valid as evidenceRefs.]";

const MUTATIONS = new Set<BrowserAction["type"]>(["click", "click_at", "type", "select", "check"]);

/**
 * Whether the site might keep what `action` does: a click (by ref or at a point), typing, a
 * choice, Enter, or accepting a dialog, which is how a page asks to confirm a step it keeps.
 */
export function mayCommit(action: BrowserAction) {
  return (
    MUTATIONS.has(action.type) ||
    (action.type === "press" && action.key === "Enter") ||
    (action.type === "dialog" && action.accept)
  );
}

/**
 * Controls whose click changes only what the page shows or what a form holds: following a link,
 * switching a tab, or picking an option. Submitting is a button's or Enter's job.
 */
const VIEW_ROLES = new Set([
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
  "radio",
  "checkbox",
  "switch",
  "combobox",
  "searchbox",
  "textbox",
  "spinbutton",
  "slider",
]);

/**
 * Labels of controls that commit something: buying, booking, sending, signing up or in, posting,
 * deleting. English and Hungarian, the languages of the sites the owner uses most.
 */
const COMMITS =
  /\b(buy|order|checkout|check out|pay|purchase|book|reserve|rent|subscribe|sign ?up|register|log ?in|sign ?in|submit|send|post|publish|confirm|delete|remove|cancel|donate|apply|vote|rate|review|comment|share|follow|join|save|upload|add to)\b|kosár|vásárl|megrendel|rendel|fizet|foglal|küld|regisztr|feliratkoz|bejelentkez|belép|törl|jelentkez|vásárol|lefoglal/iu;

/**
 * Labels of cookie and consent banner controls. A consent choice is stored on the visitor's own
 * browser and commits nothing on the site, even when its label says "Save settings".
 */
const CONSENT =
  /\b(cookies?|consent|gdpr|tracking)\b|\b(save|confirm|apply|accept)\b[\w ]{0,20}\b(settings|preferences|choices|selection)\b|süti/iu;

/**
 * Fields a search goes into, judged by role or by name: what to find, where, and when, as a
 * travel search's departure date (Enter there took a check of its own on every Google Flights
 * run, about 1.5 s).
 */
const SEARCH_FIELD =
  /search|find|query|keyword|where|destination|location|\b(?:when|dates?|depart(?:ure|ing)?|returning|arrival|check[- ]?in|check[- ]?out)\b|keres|hol|úti ?cél|indulás|érkezés|dátum/iu;

/**
 * Whether `action` plainly keeps nothing on the site: filling a field without submitting it,
 * choosing an option, running a search, or clicking one of the {@link VIEW_ROLES} controls or a
 * button whose label commits nothing ("Search", "Show more", "Next", "Accept cookies"). Only a
 * public helper, which holds nothing of the owner's, skips the step check on this.
 */
export function keepsNothing(action: BrowserAction, element?: AriaElement) {
  switch (action.type) {
    case "type":
      return (
        !action.submit ||
        (element !== undefined &&
          (element.role === "searchbox" ||
            ((element.role === "combobox" || element.role === "textbox") &&
              SEARCH_FIELD.test(element.name))))
      );
    case "select":
    case "check":
      return true;
    case "click":
      return (
        element !== undefined &&
        (VIEW_ROLES.has(element.role) ||
          (element.name.trim() !== "" &&
            (CONSENT.test(element.name) || !COMMITS.test(element.name))))
      );
    default:
      return false;
  }
}

/**
 * The action in words: `click button "Place order"`, `type "77449" into textbox "From ZIP"`.
 * `dialog` is the dialog the page shows, which an answer to it is about.
 */
export function describeBrowserAction(
  action: BrowserAction,
  element?: AriaElement,
  dialog?: { type: string; message: string },
) {
  let target = "";
  if (element) target = `${element.role} "${element.name}"`;
  else if ("ref" in action && action.ref) target = action.ref;
  switch (action.type) {
    case "type":
      return `type ${JSON.stringify(action.text)} into ${target}${action.submit ? " and press Enter" : ""}`;
    case "select":
      return `select ${JSON.stringify(action.values.join(", "))} in ${target}`;
    case "check":
      return `${action.checked ? "check" : "uncheck"} ${target}`;
    case "press":
      return `press ${action.key}`;
    case "click_at":
      return `click at (${action.x}, ${action.y}) on the screenshot${target ? `, on ${target}` : ""}`;
    case "dialog":
      return `${action.accept ? "accept" : "dismiss"} the page's ${dialog?.type ?? "dialog"} ${JSON.stringify(dialog?.message ?? "")}${action.text === undefined ? "" : ` answering ${JSON.stringify(action.text)}`}`;
    case "scroll":
      return `scroll ${action.direction}${target ? ` in ${target}` : ""}`;
    default:
      return `${action.type} ${target}`.trim();
  }
}

/**
 * Models copy refs as they appear in the snapshot, `[ref=k3:e12]` or `ref=e12`; take the id,
 * frame prefix (`f7e42`) and tag included.
 */
export const snapshotRef = z.string().transform((value) => findSnapshotRef(value) ?? value);

/** The first line of an action's effect, which also marks a result as an action's in history. */
export const EFFECT_LINES = {
  navigated: "The page loaded a new document.",
  unchanged: "Nothing on the page changed.",
  changed: "Changed on the page:",
} as const;

/** What an action did to the page: the lines it added or altered, under their ancestors. */
export function renderEffect(effect: NonNullable<Snapshot["effect"]>) {
  if (effect.kind !== "changed") return EFFECT_LINES[effect.kind];
  const lines: string[] = [EFFECT_LINES.changed];
  if (effect.changed) lines.push(effect.changed);
  if (effect.more) lines.push(`[${effect.more} more changed lines are in the snapshot below.]`);
  if (effect.removed?.length)
    lines.push(`Gone from the page:\n${effect.removed.map((line) => `  ${line}`).join("\n")}`);
  if (!effect.changed && !effect.removed?.length)
    lines.push("[Too much changed to list; read the snapshot below.]");
  return lines.join("\n");
}

/** An action's outcome as the model reads it: what happened, the page and tabs, then the page. */
export function renderActResult(result: { ok: boolean; message?: string; snapshot: Snapshot }) {
  const tabs = result.snapshot.tabs
    .map((tab) => `${tab.active ? "*" : " "} [${tab.index}] ${tab.title} <${tab.url}>`)
    .join("\n");
  return [
    // A successful action can still say something the model needs, such as that a popup opened.
    result.ok
      ? result.message
        ? `Done. ${result.message}`
        : "Done."
      : `Failed: ${result.message}`,
    ...(result.snapshot.effect ? [renderEffect(result.snapshot.effect)] : []),
    `Page: ${result.snapshot.title} <${result.snapshot.url}>`,
    `Tabs:\n${tabs}`,
    ...(result.snapshot.dialog
      ? [
          `The page shows a ${result.snapshot.dialog.type} dialog and takes no other input until it is answered: ${JSON.stringify(result.snapshot.dialog.message)}`,
        ]
      : []),
    ...(result.snapshot.failedRequests?.length
      ? [
          `The site's own requests for this page failed, so missing content may not mean it is empty:\n${result.snapshot.failedRequests.map((line) => `- ${line}`).join("\n")}`,
        ]
      : []),
  ]
    .join("\n")
    .concat(SNAPSHOT_MARKER, result.snapshot.text);
}

const ARIA_REF_MARK = / ?\[ref=[^\]]+\]/g;

/** Text with refs removed and whitespace collapsed, for comparing a quote with the page. */
export function squeeze(text: string) {
  return text.replace(ARIA_REF_MARK, "").replace(/\s+/g, " ").trim();
}
