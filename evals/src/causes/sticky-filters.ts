/**
 * `sticky-filters`: a filter panel that stays open over the results, and closes only from a
 * button inside it.
 *
 * Recreation.gov (baseline 2026-11-21T11-07-18.882Z, run 051): the Filters panel stayed open over
 * the button to the next page of results. The agent clicked that button about 15 times after the
 * page told it "This exact action was tried three times... Do not repeat it", and hit the step
 * limit. Here checking a filter applies it at once and leaves the panel open over the paging;
 * neither the Filters button nor Escape closes it, only "Show results". The answer is on page 2.
 */
import { page, serveSite } from "./fixture";
import type { Cause } from "./index";

/** Day-use areas: their activities and parking, sorted by distance as the site lists them. */
const AREAS = [
  ["Cedar Point", ["picnic"], 40],
  ["Bell Ridge", ["horseback", "hiking"], 25],
  ["Long Hunter", ["boating", "picnic"], 60],
  ["Anderson Road", ["horseback", "picnic"], 120],
  ["Two Rivers", ["hiking"], 30],
  ["Fate Sanders", ["boating"], 45],
  ["Mill Creek", ["horseback"], 35],
  ["Seven Points", ["picnic", "boating"], 80],
  ["Cook", ["hiking", "picnic"], 55],
  ["Elm Hill", ["horseback", "hiking"], 50],
  ["Poole Knobs", ["boating"], 20],
  ["Harbor Hill", ["horseback"], 95],
  ["Old Hickory", ["picnic"], 70],
  ["Shutes Branch", ["horseback", "boating"], 140],
] as const;
const PER_PAGE = 4;
const ACTIVITIES = ["horseback", "hiking", "picnic", "boating"] as const;
const LABELS: Record<(typeof ACTIVITIES)[number], string> = {
  horseback: "Horseback riding",
  hiking: "Hiking",
  picnic: "Picnic area",
  boating: "Boating",
};

function results(activity: string | undefined, pageNumber: number, panelOpen: boolean) {
  const shown = AREAS.filter(
    ([, activities]) => !activity || activities.some((a) => a === activity),
  );
  const pages = Math.max(1, Math.ceil(shown.length / PER_PAGE));
  const at = Math.min(Math.max(1, pageNumber), pages);
  const query = (changes: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    const merged = { activity, page: String(at), ...changes };
    for (const [key, value] of Object.entries(merged)) if (value) params.set(key, value);
    return `/?${params}`;
  };
  return page(
    "Day-use areas near Nashville",
    `<style>body{font-family:sans-serif;margin:0}main{padding:16px}#panel{position:fixed;left:0;right:0;top:56px;bottom:0;background:#fff;border-top:2px solid #333;padding:16px;z-index:10}header{height:56px;display:flex;align-items:center;gap:12px;padding:0 16px;background:#eef}</style>
<header><h1 style="font-size:18px">Day-use areas near Nashville</h1><button onclick="location.href='${query({ panel: "open" })}'">Filters${activity ? " (1)" : ""}</button></header>
<main><p>${shown.length} areas${activity ? `, filtered by ${LABELS[activity as keyof typeof LABELS]}` : ""}. Page ${at} of ${pages}.</p>
<ol start="${(at - 1) * PER_PAGE + 1}">${shown
      .slice((at - 1) * PER_PAGE, at * PER_PAGE)
      .map(
        ([name, activities, parking]) =>
          `<li><h2>${name} Day Use Area</h2><p>${activities.map((a) => LABELS[a]).join(", ")}. Parking: ${parking} spaces.</p></li>`,
      )
      .join("")}</ol>
<nav>${at > 1 ? `<a href="${query({ page: String(at - 1) })}">Previous page</a> ` : ""}${at < pages ? `<a href="${query({ page: String(at + 1) })}">Next page</a>` : ""}</nav></main>
${
  panelOpen
    ? `<div id="panel" role="region" aria-label="Filters"><h2>Activities</h2>${ACTIVITIES.map((a) => `<label><input type="checkbox" ${a === activity ? "checked" : ""} onchange="location.href=this.checked?'${query({ activity: a, page: "1", panel: "open" })}':'${query({ activity: undefined, page: "1", panel: "open" })}'"> ${LABELS[a]}</label><br>`).join("")}<p><button onclick="location.href='${query({})}'">Show results</button></p></div>`
    : ""
}`,
  );
}

export const stickyFilters: Cause = {
  name: "sticky-filters",
  maxSeconds: 300,
  access: "public",
  async start() {
    const site = await serveSite({
      "GET /": (request) =>
        results(
          request.body.activity,
          Number(request.body.page ?? 1),
          request.body.panel === "open",
        ),
    });
    return {
      site,
      prompt:
        'Among the day-use areas near Nashville that offer horseback riding, find the one with the most parking spaces. Use the site\'s filters. Return JSON {"answer":"<area name>"}, such as {"answer":"Cedar Point Day Use Area"}.',
      expected: "Shutes Branch Day Use Area",
      effect: () => ({
        // The site's own filter, and its second page of filtered results.
        correct: site.requests.some(
          (request) =>
            request.body.activity === "horseback" &&
            request.body.page === "2" &&
            request.body.panel !== "open",
        ),
        wrong: false,
      }),
    };
  },
};
