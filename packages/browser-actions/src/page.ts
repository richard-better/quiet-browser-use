/**
 * What a browser helper's page tools share with the model: how an action's outcome and the
 * page after it read, how an action is described for Jev and approval, and which actions a site
 * might keep. Every action result ends with the page's snapshot, and only the newest snapshot is
 * sent to the model.
 */
import {
  findSnapshotRef,
  keepsNothing as keepsNothingOn,
  type AriaElement,
} from "@quietlabs/browser-contract";
import { z } from "zod";
import type { BrowserAction, Download, Snapshot } from "./actions";

/** Separates an action's outcome from the page snapshot after it in a tool result. */
export const SNAPSHOT_MARKER = "\n--- page snapshot ---\n";
/** What an older snapshot is cut down to, so the model sees one page at a time. */
export const SUPERSEDED =
  "[Older page snapshot removed; the latest one is further down. Refs from removed snapshots remain valid as evidenceRefs.]";

const MUTATIONS = new Set<BrowserAction["type"]>([
  "click",
  "click_at",
  "drag",
  "type",
  "select",
  "check",
]);

/**
 * Whether the site might keep what `action` does: a click (by ref or at a point), a drag, typing,
 * a choice, Enter, or accepting a dialog, which is how a page asks to confirm a step it keeps.
 */
export function mayCommit(action: BrowserAction) {
  return (
    MUTATIONS.has(action.type) ||
    (action.type === "press" && action.key === "Enter") ||
    (action.type === "dialog" && action.accept)
  );
}

/**
 * Whether `action` plainly keeps nothing on the site (`keepsNothing` in the browser contract, which
 * the browser applies to a batch step sent without a check). Only a public helper, which holds
 * nothing of the owner's, skips the step check on this.
 */
export function keepsNothing(action: BrowserAction, element?: AriaElement) {
  // A click at a point is judged by the element there, as its check would be; a link there is
  // not, since a link followed by a point opens a page without the owner's rules for it.
  if (action.type === "click_at")
    return (
      element !== undefined && element.role !== "link" && keepsNothingOn({ type: "click" }, element)
    );
  return keepsNothingOn(
    { type: action.type, ...(action.type === "type" && action.submit ? { submit: true } : {}) },
    element,
  );
}

/**
 * The action in words: `click button "Place order"`, `type "77449" into textbox "From ZIP"`.
 * `dialog` is the dialog the page shows, which an answer to it is about; `drop` is the element a
 * drag ends on.
 */
export function describeBrowserAction(
  action: BrowserAction,
  element?: AriaElement,
  dialog?: { type: string; message: string },
  drop?: AriaElement,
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
    case "drag":
      return `drag ${target} onto ${drop ? `${drop.role} "${drop.name}"` : action.to}`;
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

/**
 * What an action's result says in place of the page when the page is the one last shown with only
 * the listed changes. It carries no snapshot marker, so the snapshot last shown stays the latest.
 */
export const SAME_PAGE =
  "[The rest of the page is as in the latest page snapshot above; only the changes listed here differ.]";

/**
 * An action's outcome as the model reads it: what happened, the page and tabs, then the page, or,
 * with `sameAsShown`, `SAME_PAGE` in place of a page the model already holds.
 */
export function renderActResult(
  result: { ok: boolean; message?: string; snapshot: Snapshot; downloads?: Download[] },
  sameAsShown = false,
) {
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
    ...(result.downloads?.length ? [renderDownloads(result.downloads)] : []),
    ...(result.snapshot.effect ? [renderEffect(result.snapshot.effect)] : []),
    `Page: ${result.snapshot.title} <${result.snapshot.url}>`,
    `Tabs:\n${tabs}`,
    ...(result.snapshot.dialog
      ? [
          `The page shows a ${result.snapshot.dialog.type} dialog and takes no other input until it is answered: ${JSON.stringify(result.snapshot.dialog.message)}`,
        ]
      : []),
    ...(result.snapshot.fileChooser?.origin
      ? [
          `A frame from ${result.snapshot.fileChooser.origin}, not the page's own site, opened a file chooser; task files are never uploaded into it.`,
        ]
      : result.snapshot.fileChooser
        ? [
            `The page opened a file chooser for ${result.snapshot.fileChooser.multiple ? "one or more files" : "one file"} and waits on it: fill it with page_upload and a task artifact, without a ref.`,
          ]
        : []),
    ...(result.snapshot.pending
      ? [
          `The page was still loading when it was read${result.snapshot.pending.length ? ` (waiting on ${result.snapshot.pending.join(", ")})` : ""}, so what is missing may still come: wait for text it will show before deciding it is not there.`,
        ]
      : []),
    ...(result.snapshot.failedRequests?.length
      ? [
          `The site's own requests for this page failed, so missing content may not mean it is empty:\n${result.snapshot.failedRequests.map((line) => `- ${line}`).join("\n")}`,
        ]
      : []),
  ]
    .join("\n")
    .concat(sameAsShown ? `\n${SAME_PAGE}` : `${SNAPSHOT_MARKER}${result.snapshot.text}`);
}

/**
 * The files an action downloaded, which the browser saved as task artifacts. Said so the model
 * knows the download worked: one it never heard of, it starts again, and gets a second copy.
 */
function renderDownloads(downloads: Download[]) {
  return [
    "Downloaded, and saved as task artifacts; do not download these again:",
    ...downloads.map(
      ({ id, name, size }) => `- ${JSON.stringify(name)}, ${size} bytes [artifact=${id}]`,
    ),
  ].join("\n");
}

const ARIA_REF_MARK = / ?\[ref=[^\]]+\]/g;

/** Text with refs removed and whitespace collapsed, for comparing a quote with the page. */
export function squeeze(text: string) {
  return text.replace(ARIA_REF_MARK, "").replace(/\s+/g, " ").trim();
}
