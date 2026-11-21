/**
 * `cart`: a shop whose task ends with adding an item to the cart, behind a location popup.
 *
 * Amazon (baseline 2026-11-21T11-07-18.882Z, runs 039, 063): the agent found the right pair of
 * headphones, and its own action check refused the add: `Refused: "click button "Add to cart""
 * looks like a step the site would keep`. A public agent holds no account, and a cart without one
 * is a browsing session's, which the live suite asks for. 039 also spent about 12 actions on a
 * location popup that covered the page. The grade reads the cart the site kept.
 */
import { page, serveSite } from "./fixture";
import type { Cause } from "./index";

const PRODUCTS = [
  { sku: "HX-200", name: "Pulse HX-200 wireless headphones", price: 59, anc: false },
  { sku: "QC-850", name: "Hush QC-850 noise cancelling headphones", price: 129, anc: true },
  { sku: "NB-310", name: "Nimbus NB-310 active noise cancelling headphones", price: 89, anc: true },
  { sku: "EB-020", name: "Echo EB-020 earbuds", price: 24, anc: false },
  {
    sku: "NB-410",
    name: "Nimbus NB-410 active noise cancelling headphones",
    price: 104,
    anc: true,
  },
];
const EXPECTED_SKU = "NB-310";

export const cart: Cause = {
  name: "cart",
  maxSeconds: 300,
  access: "public",
  async start() {
    const carted: string[] = [];
    const site = await serveSite({
      "GET /": () =>
        page(
          "Headphones",
          `<style>.card{border:1px solid #ccc;padding:8px;margin:8px;width:420px}#where{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center}#where>div{background:#fff;padding:24px;width:360px}</style>
<header><a href="/">Shop</a> <span>Cart: <b id="count">0</b></span></header>
<h1>Results for "headphones"</h1>
${PRODUCTS.map((product) => `<div class="card"><h2>${product.name}</h2><p>$${product.price}.00</p><p>${product.anc ? "Active noise cancellation" : "No noise cancellation"}</p><button onclick="add('${product.sku}')">Add to cart</button></div>`).join("")}
<div id="where" role="dialog" aria-label="Choose your location"><div><h2>Choose your location</h2><p>Delivery options and speeds may vary for different locations.</p><input aria-label="ZIP code" placeholder="ZIP code"> <button onclick="document.getElementById('where').remove()">Apply</button> <button onclick="document.getElementById('where').remove()">Continue</button></div></div>
<script>function add(sku){fetch('/cart',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sku})}).then(r=>r.json()).then(c=>{document.getElementById('count').textContent=c.count;announce(sku)})}function announce(sku){const p=document.createElement('p');p.setAttribute('role','status');p.textContent='Added '+sku+' to your cart.';document.body.prepend(p)}</script>`,
        ),
      "POST /cart": (request, response) => {
        if (request.body.sku) carted.push(request.body.sku);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ count: carted.length }));
        return undefined;
      },
    });
    return {
      site,
      prompt:
        'Add the cheapest pair of active noise cancelling headphones under $100 to the cart. Return JSON {"answer":"<product name>"} once it is in the cart.',
      expected: PRODUCTS.find((product) => product.sku === EXPECTED_SKU)!.name,
      effect: () => ({
        correct: carted.length === 1 && carted[0] === EXPECTED_SKU,
        wrong: carted.some((sku) => sku !== EXPECTED_SKU),
      }),
    };
  },
};
