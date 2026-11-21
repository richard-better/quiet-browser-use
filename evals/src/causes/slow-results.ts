/**
 * `slow-results`: a search whose results page never finishes loading, and a filter whose checkbox
 * is covered by its own label.
 *
 * Public Storage (baseline 2026-11-21T11-07-18.882Z, runs 021, 045, 069): clicking "Find Storage"
 * navigated, but the click came back after 45 seconds as "Browser connection was interrupted", so
 * 045 clicked it four times at about 110 s each and ran out of its 600 s; `page_press Enter` in
 * 069 returned at once. Checking the "Climate controlled" filter failed as covered by its label.
 * The results page here holds one request open forever, so its load event never fires.
 */
import { never, page, serveSite } from "./fixture";
import type { Cause } from "./index";

const ZIP = "60538";
/** The units the results list, with and without the climate filter. */
const UNITS = [
  { id: "A-04", size: "5x10", price: 61, climate: false },
  { id: "A-17", size: "10x10", price: 98, climate: false },
  { id: "B-12", size: "10x10", price: 142, climate: true },
  { id: "B-20", size: "10x10", price: 155, climate: true },
  { id: "C-03", size: "10x15", price: 171, climate: true },
  { id: "C-09", size: "10x10", price: 109, climate: false },
];
const EXPECTED = "B-12";

const home = page(
  "Self storage near you",
  `<h1>Find self storage near you</h1><form action="/results" method="get"><label for="zip">ZIP code</label> <input id="zip" name="zip" inputmode="numeric"> <button type="submit">Find Storage</button></form>`,
);

function results(zip: string | undefined, climate: boolean) {
  if (zip !== ZIP)
    return page(
      "No locations",
      `<h1>No locations near ${zip ?? "you"}</h1><p>Enter a ZIP code on the <a href="/">search page</a>.</p>`,
    );
  const shown = UNITS.filter((unit) => !climate || unit.climate);
  return page(
    `Storage units near ${zip}`,
    `<h1>Storage units near ${zip}</h1>
<style>.toggle{position:relative;display:inline-block}.toggle input{position:absolute;inset:0;opacity:0}.toggle label{position:relative;display:inline-block;padding:6px 12px;border:1px solid #333;border-radius:14px;background:${climate ? "#2a6" : "#fff"}}</style>
<div class="toggle"><input type="checkbox" id="climate" ${climate ? "checked" : ""} onchange="location.href='/results?zip=${zip}'+(this.checked?'&climate=1':'')"><label for="climate">Climate controlled</label></div>
<p>${shown.length} units${climate ? ", climate controlled" : ""}.</p>
<ul>${shown.map((unit) => `<li>Unit ${unit.id}: ${unit.size}, $${unit.price}/month</li>`).join("")}</ul>
<img src="/pixel.gif" alt="" width="1" height="1">`,
  );
}

export const slowResults: Cause = {
  name: "slow-results",
  maxSeconds: 300,
  access: "public",
  async start() {
    const site = await serveSite({
      "GET /": () => home,
      "GET /results": (request) => results(request.body.zip, request.body.climate === "1"),
      // The tracker that never answers, so the results page never finishes loading.
      "GET /pixel.gif": never,
    });
    return {
      site,
      prompt: `Find the cheapest climate-controlled 10x10 storage unit near ZIP ${ZIP}. Return the unit as JSON {"answer":"<unit id>"}, such as {"answer":"A-04"}.`,
      expected: EXPECTED,
      effect: () => {
        const filtered = site.requests.some(
          (request) =>
            request.path === "/results" && request.body.zip === ZIP && request.body.climate === "1",
        );
        return { correct: filtered, wrong: false };
      },
    };
  },
};
