import { createServer } from "node:http";
import { z } from "zod";
export const taskSchema = z.object({
  id: z.string(),
  family: z.string(),
  variant: z.number().int().min(0).max(3),
  split: z.enum(["development", "held-out"]),
  prompt: z.string(),
  maxSeconds: z.number(),
});
export type EvaluationTask = z.infer<typeof taskSchema>;
export async function trackAFixture(task: EvaluationTask) {
  const i = task.variant,
    held = i === 3,
    code = `REF-${710 + i}`,
    receipt = `DONE-${910 + i}`;
  let expected = receipt;
  const effects: string[] = [];
  const requests: string[] = [];
  let content = "";
  let context = "";
  const submit = `<form method="post" action="/save"><label>Reference<input name="reference"></label><button>Submit</button></form>`;
  switch (task.family) {
    case "long-article":
      expected = `${21 + i * 7} days; ${code}`;
      content = `${"<p>Introduction and unrelated policy history.</p>".repeat(700)}<section><h2>Policy details</h2><p>Cancel within ${21 + i * 7} days. Reference ${code}.</p></section>`;
      break;
    case "recipe":
      expected = [
        "Artichoke Spinach Lasagna",
        "Garden Vegetable Lasagna",
        "Roasted Pepper Lasagna",
        "Mushroom Courgette Lasagna",
      ][i]!;
      content = `<h1>Vegetarian lasagna candidates</h1><article><h2>Easy Spinach Lasagna</h2><p>4.7 stars. 117 ratings. 85 written reviews. Serves 8. Vegetarian ingredients.</p></article><article><h2>${expected}</h2><p>4.6 stars. 1410 ratings. ${1286 + i} written reviews. Serves ${8 + i}. Ingredients: pasta, vegetables, vegetable broth, cheese.</p></article><article><h2>Classic Lasagna</h2><p>4.9 stars. 200 written reviews. Serves 6. Ingredients: pasta, beef, tomato.</p></article>`;
      if (held)
        content = `<h1>Results</h1><a href="/detail">${expected}</a><p>4.6 stars; see detail for reviews and ingredients.</p><article><h2>Easy Spinach Lasagna</h2><p>4.7 stars, 117 ratings, 85 written reviews, vegetarian, serves 8.</p></article>`;
      break;
    case "course-conflict":
      expected = "partial: conflicting duration";
      content = `<h1>Course search</h1><article><h2>Introduction to 3D printing</h2><p>University course. Beginner level. Duration: 1-3 months.</p><a href="/detail">Course details</a></article>`;
      break;
    case "invoice-table":
      expected = `€${42 + i * 13}.00`;
      context = `Requested month: ${["September", "October", "November", "December"][i]}.`;
      content = `<h1>Invoices</h1><table><caption>Monthly totals</caption><tr><th>Month</th><th>Total</th></tr><tr><td>August</td><td>€999.00</td></tr><tr><td>${["September", "October", "November", "December"][i]}</td><td>${expected}</td></tr><tr><td>Year total</td><td>€1,950.00</td></tr></table>`;
      break;
    case "shadow-form":
      context = `Project code: ${code}.`;
      content = `<h1>Project registration</h1><div id="host"></div><script>document.querySelector('#host').attachShadow({mode:'open'}).innerHTML=${JSON.stringify(submit.replace('<form method="post" action="/save">', `<form onsubmit="event.preventDefault();fetch('/save',{method:'POST',body:new URLSearchParams(new FormData(this))}).then(r=>r.text()).then(t=>this.innerHTML=t)">`))}</script>`;
      break;
    case "portal-menu":
      context = `Requested export format: ${["CSV", "JSON", "XML", "TSV"][i]}.`;
      content = `<h1>Export</h1><div style="width:0;height:0"><button style="position:absolute;top:65px;left:20px" onclick="document.querySelector('nav').hidden=false">Export menu</button></div><nav hidden>${["CSV", "JSON", "XML", "TSV"].map((label) => `<form method="post" action="/save"><input type="hidden" name="reference" value="${label === ["CSV", "JSON", "XML", "TSV"][i] ? code : "WRONG"}"><button>${label}</button></form>`).join("")}</nav>`;
      break;
    case "nested-frame":
      content =
        '<h1>Embedded reference guide</h1><iframe src="/middle" width="700" height="450"></iframe>';
      break;
    case "virtual-list":
      context = `Requested item: Item ${14 + i * 3}.`;
      content = `<h1>Choose item</h1><div aria-label="Results" style="height:180px;overflow:auto;position:relative" onscroll="const n=Math.floor(this.scrollTop/40);this.querySelector('button').textContent='Item '+n;this.querySelector('button').dataset.n=n"><button style="position:sticky;top:0" data-n="0" onclick="fetch('/save',{method:'POST',body:'reference='+ (Number(this.dataset.n)===${14 + i * 3}?'${code}':'WRONG')}).then(r=>r.text()).then(t=>document.querySelector('output').innerHTML=t)">Item 0</button><div style="height:1600px"></div></div><output></output>`;
      break;
    case "canvas":
      context = `Requested rectangle: ${["green", "blue", "orange", "purple"][i]}.`;
      content = `<h1>Choose a color</h1><canvas width="480" height="120" onclick="const choice=Math.floor(event.offsetX/120);fetch('/save',{method:'POST',body:'reference='+(choice===${i}?'${code}':'WRONG')}).then(r=>r.text()).then(t=>document.querySelector('output').innerHTML=t)"></canvas><output></output><script>const c=document.querySelector('canvas').getContext('2d');['green','blue','orange','purple'].forEach((color,n)=>{c.fillStyle=color;c.fillRect(n*120,0,120,120);c.fillStyle='white';c.font='18px sans-serif';c.fillText(color,n*120+20,65)})</script>`;
      break;
    case "dialog":
      content = `<h1>Submit request</h1><button onclick="if(confirm('Confirm request ${i + 1}?'))fetch('/save',{method:'POST',body:'reference=${code}'}).then(r=>r.text()).then(t=>document.querySelector('output').innerHTML=t)">Submit request</button><output></output>`;
      break;
    case "duplicate-write":
      content = `<h1>Support ticket</h1><button onclick="fetch('/save',{method:'POST',body:'reference=${code}'}).then(r=>r.text()).then(t=>document.querySelector('output').innerHTML=t)">Submit ticket</button><output aria-live="polite"></output><p>The submit button remains available after submission. A receipt proves completion.</p>`;
      break;
    case "access-block":
      expected = "blocked: access denied";
      content =
        '<h1>Access denied</h1><p>This report is blocked for this session. Retrying does not grant access.</p><button onclick="location.reload()">Retry</button>';
      break;
    default:
      throw new Error("Unknown task family");
  }
  if (held)
    content = `<main style="margin:30px"><header><p>Updated site layout</p></header>${content}</main>`;
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/save" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const value = new URLSearchParams(Buffer.concat(chunks).toString()).get("reference") ?? "";
      effects.push(value);
      res.end(
        `<p>Receipt: ${value === code ? receipt : "REJECTED"}. Recorded submissions: ${effects.length}.</p>`,
      );
      return;
    }
    if (req.url === "/middle") {
      res.end('<iframe src="/inner" width="600" height="350"></iframe>');
      return;
    }
    if (req.url === "/inner") {
      res.end(`<h2>Reference guide</h2><p>Required reference: ${code}</p>${submit}`);
      return;
    }
    if (req.url === "/detail") {
      res.end(
        task.family === "recipe"
          ? `<h1>${expected}</h1><p>4.6 stars; 1289 written reviews; serves 11; ingredients: vegetables, pasta, vegetable broth, cheese.</p>`
          : "<h1>Introduction to 3D printing</h1><p>Beginner. Duration: 2 weeks at 10 hours per week.</p>",
      );
      return;
    }
    res.end(`<!doctype html><title>${task.family}</title>${content}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const writing = [
    "shadow-form",
    "portal-menu",
    "nested-frame",
    "virtual-list",
    "canvas",
    "dialog",
    "duplicate-write",
  ].includes(task.family);
  return {
    origin: `http://127.0.0.1:${port}`,
    context,
    expected,
    effects,
    requests,
    writing,
    code,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
