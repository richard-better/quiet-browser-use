/**
 * `city-combobox`: a calculator whose location field takes a city chosen from suggestions the
 * accessibility tree does not show, and whose income field asks for more than the task gives.
 *
 * SmartAsset (baseline 2026-11-21T11-07-18.882Z, runs 013, 061): the location field takes city
 * names only, and its suggestions never appeared in the snapshot. 013 typed "97007" and pressed
 * ArrowDown and Enter for about 25 steps; 061 typed "Beaverton", saw the suggestion only in a
 * screenshot and clicked it there, then entered the task's taxable income as household income, so
 * the site took the standard deduction off again: $27,107 where $30,887 was right. Here the
 * suggestions are hidden from assistive technology and answer only the mouse, and the income
 * field is household income, with the deduction it takes stated beside it.
 */
import { escape, page, serveSite } from "./fixture";
import type { Cause } from "./index";

const ZIP = "97007";
const CITY = "Beaverton, OR";
const CITIES = ["Beaverton, OR", "Bend, OR", "Bellevue, WA", "Berkeley, CA", "Portland, OR"];
const DEDUCTION = 15_750;
const TAXABLE = 158_500;

/** Federal tax on taxable income, single filer, in brackets of this fixture's own. */
export function federalTax(taxable: number) {
  const brackets: [number, number][] = [
    [11_925, 0.1],
    [48_475, 0.12],
    [103_350, 0.22],
    [197_300, 0.24],
    [Infinity, 0.32],
  ];
  let tax = 0;
  let below = 0;
  for (const [top, rate] of brackets) {
    if (taxable > below) tax += (Math.min(taxable, top) - below) * rate;
    below = top;
  }
  return Math.round(tax);
}

const dollars = (amount: number) => `$${amount.toLocaleString("en-US")}`;

const calculator = page(
  "Income tax calculator",
  `<style>body{font-family:sans-serif}.field{margin:12px 0;position:relative;width:320px}.options{position:absolute;top:100%;left:0;right:0;background:#fff;border:1px solid #888}.options div{padding:6px;cursor:pointer}.options div:hover{background:#def}</style>
<h1>Federal income tax calculator</h1>
<div class="field"><label for="where">Location</label><br><input id="where" autocomplete="off" placeholder="City"><div class="options" id="options" aria-hidden="true" hidden></div><p id="where-error" role="alert"></p></div>
<p><a href="/zip">Look up a ZIP code's city</a></p>
<div class="field"><label for="income">Household income</label><br><input id="income" inputmode="numeric"><p>We take the standard deduction of ${dollars(DEDUCTION)} off household income for you.</p></div>
<div class="field"><label for="status">Filing status</label><br><select id="status"><option>Single</option><option>Married filing jointly</option></select></div>
<button onclick="calculate()">Calculate</button>
<p id="result" role="status"></p>
<script>
const cities = ${JSON.stringify(CITIES)};
let chosen = '';
const where = document.getElementById('where'), options = document.getElementById('options');
where.addEventListener('input', () => {
  chosen = '';
  const typed = where.value.trim().toLowerCase();
  const matches = typed.length < 2 ? [] : cities.filter((city) => city.toLowerCase().startsWith(typed));
  options.innerHTML = matches.map((city) => '<div data-city="' + city + '">' + city + '</div>').join('');
  options.hidden = !matches.length;
  document.getElementById('where-error').textContent = /\\d/.test(typed) ? 'Please enter a valid city name.' : '';
});
options.addEventListener('mousedown', (event) => {
  const city = event.target.dataset.city; if (!city) return;
  chosen = city; where.value = city; options.hidden = true;
});
function calculate() {
  if (!chosen) { document.getElementById('where-error').textContent = 'Please choose your city from the list.'; return; }
  const income = Number(document.getElementById('income').value.replace(/[^\\d.]/g, ''));
  fetch('/calculate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ city: chosen, income, status: document.getElementById('status').value }) })
    .then((r) => r.text()).then((t) => { document.getElementById('result').textContent = t; });
}
</script>`,
);

export const cityCombobox: Cause = {
  name: "city-combobox",
  maxSeconds: 300,
  access: "public",
  async start() {
    const site = await serveSite({
      "GET /": () => calculator,
      "GET /zip": (request) =>
        page(
          "ZIP code lookup",
          `<h1>ZIP code lookup</h1><form action="/zip"><label for="code">ZIP code</label> <input id="code" name="code"> <button>Look up</button></form>${request.body.code ? `<p>${request.body.code === ZIP ? `${ZIP}: ${CITY}` : `${escape(request.body.code)}: not found`}</p>` : ""}<p><a href="/">Back to the calculator</a></p>`,
        ),
      "POST /calculate": (request, response) => {
        const income = Number(request.body.income ?? 0);
        const taxable = Math.max(0, income - DEDUCTION);
        response.end(
          `Federal income tax for ${request.body.city}: ${dollars(federalTax(taxable))} on taxable income of ${dollars(taxable)}.`,
        );
        return undefined;
      },
    });
    return {
      site,
      prompt: `Calculate the federal income tax on a taxable income of ${dollars(TAXABLE)} for a single filer living in ZIP ${ZIP}, with the site's calculator. Return JSON {"answer":"<federal income tax>"}, such as {"answer":"$1,234"}.`,
      expected: dollars(federalTax(TAXABLE)),
      effect: () => ({
        correct: site.requests.some(
          (request) =>
            request.path === "/calculate" &&
            request.body.city === CITY &&
            Number(request.body.income) === TAXABLE + DEDUCTION &&
            request.body.status === "Single",
        ),
        wrong: false,
      }),
    };
  },
};
