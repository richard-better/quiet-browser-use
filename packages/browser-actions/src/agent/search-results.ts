import { ariaElements } from "@quietlabs/browser-contract";
import type { ActResult, BatchStep } from "../actions";

const count = /\b[1-9][\d,]* (?:search )?(?:results?|matches|items?|listings?)\b/i;
const failed =
  /\b(?:something went wrong|failed to load|unable to load|could(?:n[’']t| not) load|network error)\b/i;
const empty = /\b(?:no|0) (?:search )?(?:results?|matches|items?|listings?)\b/i;
const visible = (text: string) =>
  ariaElements(text).filter(
    (e) => !e.states.some((s) => ["aria-hidden", "offscreen", "disabled"].includes(s)),
  );

/** Only a required action can establish that a search was submitted. */
export function searchSubmission(steps: BatchStep[], fields: string[]) {
  const last = steps.at(-1);
  return (
    fields.length > 0 &&
    last?.action.type === "click" &&
    !last.named?.optional &&
    /^(?:search|find|show results)$/i.test(last.named?.name ?? "")
  );
}

/** Never repeat the original form submission or follow a retry link. */
export function searchRetry(from: string | undefined, result: ActResult) {
  const source = from && URL.parse(from);
  const page = result.snapshot;
  if (
    !source ||
    source.protocol !== "https:" ||
    URL.parse(page.url)?.origin !== source.origin ||
    !result.ok ||
    result.ended ||
    result.downloads?.length ||
    page.dialog ||
    page.fileChooser
  )
    return;
  const elements = visible(page.full);
  const buttons = elements.filter(
    (e) => e.role === "button" && /^(reload|retry|try again)$/i.test(e.name),
  );
  if (buttons.length !== 1) return;
  // Ignore unrelated retry controls elsewhere on the page.
  const at = elements.indexOf(buttons[0]!);
  const before = elements.slice(Math.max(0, at - 8), at);
  const panel = before.slice(before.findLastIndex((e) => ["button", "link"].includes(e.role)) + 1);
  const text = panel
    .filter((e) => ["generic", "alert", "paragraph", "status", "heading", "text"].includes(e.role))
    .map((e) => e.name)
    .join("\n");
  if (failed.test(text) && empty.test(text) && !count.test(page.full)) return buttons[0]?.ref;
}

/** For tasks that end at a visible result set, let the finish checker judge
 * the observed count and search fields directly. It still checks the full goal. */
export function searchReport(task: string, result: ActResult, names: string[]) {
  if (
    !/\b(?:stop|finish|end) (?:when|once|as soon as) [^.!?]{1,120}\b(?:visible|shown|displayed|appear|loaded)(?:[.!?]|$)/i.test(
      task,
    )
  )
    return;
  const page = result.snapshot;
  if (
    !result.ok ||
    result.ended ||
    result.downloads?.length ||
    page.dialog ||
    page.fileChooser ||
    failed.test(page.full)
  )
    return;
  const elements = visible(page.full);
  const summary = elements.find(
    (e) =>
      ["status", "generic", "heading", "paragraph", "text"].includes(e.role) &&
      e.name.length < 160 &&
      count.test(e.name),
  );
  if (!summary) return;
  const fields = elements
    .filter(
      (e) =>
        ["searchbox", "textbox", "combobox"].includes(e.role) && e.value && names.includes(e.name),
    )
    .slice(0, 5);
  if (!fields.length) return;
  const whenShown = summary.name;
  return {
    whenShown,
    answer: [whenShown, ...fields.map((e) => e.name + " " + e.value)].join(" · "),
    evidenceRefs: [summary.ref, ...fields.map((e) => e.ref)],
  };
}
