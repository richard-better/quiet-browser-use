import { ariaElements } from "@quietlabs/browser-contract";
import type { ActResult, BatchStep } from "../actions";
import { resolveNamed } from "./named-target";

function resultsPage(result: ActResult) {
  const page = result.snapshot;
  if (!result.ok || result.ended || result.downloads?.length || page.dialog || page.fileChooser)
    return;
  const url = URL.parse(page.url);
  if (
    url?.origin === "https://www.google.com" &&
    url.pathname === "/travel/flights/search" &&
    url.searchParams.get("tfs")
  )
    return page;
}

/** Retry only the failed results panel, never the form submission or a browser reload. */
export function flightResultsRetry(
  from: string | undefined,
  last: BatchStep | undefined,
  result: ActResult,
) {
  if (last?.action.type !== "click" || last.named?.optional || last.named?.name !== "Search")
    return;
  const source = from && URL.parse(from);
  if (
    !source ||
    source.origin !== "https://www.google.com" ||
    source.pathname !== "/travel/flights"
  )
    return;
  const page = resultsPage(result);
  if (
    !page ||
    !page.full.includes("No results returned.") ||
    !page.full.includes("Oops, something went wrong.") ||
    page.full.includes("Flight details.")
  )
    return;
  const reload = resolveNamed(page, { role: "button", name: "Reload", exact: true }, false);
  return "ref" in reload ? reload.ref : undefined;
}

/** Propose a report from observed controls. The regular finish check must still
 * verify the requested filters and the stopping condition. */
export function flightResultsReport(task: string, result: ActResult) {
  if (
    !/\bstop when (?:the )?(?:matching )?(?:flight )?(?:results|flights|listings|options) are (?:visible|shown|displayed)(?:[.!?]|$)/i.test(
      task,
    )
  )
    return;
  const page = resultsPage(result);
  if (!page || page.full.includes("Oops, something went wrong.")) return;
  const elements = ariaElements(page.full).filter(
    (e) => !e.states.includes("aria-hidden") && !e.states.includes("disabled"),
  );
  const field = (name: string) => {
    const matches = elements.filter((e) => e.name === name && e.value);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const from = field("Where from?");
  const to = field("Where to?");
  const departure = field("Departure");
  const row = elements.find(
    (e) => e.role === "button" && e.name.startsWith("Flight details. Leaves "),
  );
  if (!from || !to || !departure || !row) return;
  return {
    whenShown: row.name,
    answer: `Matching flights from ${from.value} to ${to.value} are visible for ${departure.value}.`,
    evidenceRefs: [from.ref, to.ref, departure.ref, row.ref],
  };
}
