import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";
import type { AccountRecord, CredentialAccess } from "../module";

/** Synthetic accounts and server-side outcome evidence for browser qualification. */
export async function createBrowserFixture() {
  const accounts = [
    {
      id: "work-account",
      label: "Richard - work",
      username: "work@example.test",
      password: "fixture-work-9x",
    },
    {
      id: "personal-account",
      label: "Richard - personal",
      username: "personal@example.test",
      password: "fixture-personal-7z",
    },
  ];
  const submissions: { title: string; category: string; message: string }[] = [];
  const sessions = new Map<string, string>();
  const events: { account: string; action: string; document: string }[] = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture");
    const sessionId = request.headers.cookie?.match(/fixture_session=([^;]+)/)?.[1];
    const account = sessionId ? sessions.get(sessionId) : undefined;
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (path.pathname === "/login" && request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = new URLSearchParams(Buffer.concat(chunks).toString());
      const selected = accounts.find(
        (item) =>
          item.username === input.get("username") && item.password === input.get("password"),
      );
      if (!selected) {
        response.statusCode = 401;
        response.end("Invalid account");
        return;
      }
      const id = randomUUID();
      sessions.set(id, selected.username);
      response.setHeader(
        "set-cookie",
        `fixture_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
      );
      response.writeHead(303, { location: "/documents" });
      response.end();
      return;
    }
    if (path.pathname === "/ticket") {
      response.end(
        '<!doctype html><title>Support</title><h1>Contact support</h1><a href="/ticket-help" target="_blank">Read submission guide</a><iframe title="Ticket form" src="/ticket-form"></iframe>',
      );
      return;
    }
    if (path.pathname === "/ticket-help") {
      response.end(
        "<!doctype html><title>Submission guide</title><h1>Billing support</h1><p>For invoice amount questions choose Billing and include reference BILL-42 in the message.</p>",
      );
      return;
    }
    if (path.pathname === "/ticket-form") {
      response.end(
        '<!doctype html><form method="POST" action="/ticket-save"><label>Title<input name="title" required></label><label>Category<select name="category"><option value="general">General</option><option value="billing">Billing</option></select></label><label>Message<textarea name="message" required></textarea></label><button type="submit">Submit ticket</button></form>',
      );
      return;
    }
    if (path.pathname === "/ticket-save" && request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = new URLSearchParams(Buffer.concat(chunks).toString());
      submissions.push({
        title: input.get("title") ?? "",
        category: input.get("category") ?? "",
        message: input.get("message") ?? "",
      });
      response.end(
        "<!doctype html><title>Submitted</title><h1>Ticket received</h1><p>Ticket number SUP-1042</p>",
      );
      return;
    }
    if (path.pathname === "/documents") {
      if (!account) {
        response.writeHead(302, { location: "/" });
        response.end();
        return;
      }
      response.end(
        `<!doctype html><title>Documents</title><p>Signed in as <span id="account">${account}</span></p><h1>Invoices</h1><a href="/download?month=August">August invoice</a><br><a href="/download?month=September">September invoice</a><br><a target="_blank" href="/help">Open help</a>`,
      );
      return;
    }
    if (path.pathname === "/download") {
      if (!account) {
        response.statusCode = 401;
        response.end("Sign in required");
        return;
      }
      const month = path.searchParams.get("month") ?? "";
      events.push({ account, action: "download", document: month });
      response.setHeader("content-type", "text/csv");
      response.setHeader("content-disposition", 'attachment; filename="invoice.csv"');
      response.end(`account,month,total\n${account},${month},42\n`);
      return;
    }
    if (path.pathname === "/controls") {
      response.end(
        '<!doctype html><title>Controls</title><label>Message<input id="message"></label><label>Editor<div contenteditable="true" role="textbox" aria-label="Editor">before</div></label><input aria-label="Readonly" readonly><input aria-label="Disabled" disabled><a href="/help" target="_blank">Open help</a>',
      );
      return;
    }
    if (path.pathname === "/payment") {
      response.end(
        '<!doctype html><title>Checkout</title><form><label>Card number<input autocomplete="cc-number"></label><label>Expiry<input autocomplete="cc-exp"></label><label>CVC<input autocomplete="cc-csc"></label><label>Name<input autocomplete="cc-name"></label><label>Postal<input autocomplete="postal-code"></label></form>',
      );
      return;
    }
    if (path.pathname === "/covered") {
      response.end(
        '<!doctype html><title>Covered</title><input id="intended" aria-label="Intended"><input id="overlay" aria-label="Overlay" style="position:absolute;left:0;top:0;width:600px;height:200px;z-index:5">',
      );
      return;
    }
    if (path.pathname === "/nested") {
      response.end('<!doctype html><iframe src="/middle"></iframe>');
      return;
    }
    if (path.pathname === "/middle") {
      response.end('<!doctype html><iframe src="/controls"></iframe>');
      return;
    }
    if (path.pathname === "/delayed-request") {
      response.end(`<!doctype html><title>Delayed request</title>
        <button onclick="const o=document.querySelector('output');o.textContent='Saving';setTimeout(()=>fetch('/receipt').then(r=>r.text()).then(t=>o.textContent=t),60)">Save</button>
        <output></output>`);
      return;
    }
    if (path.pathname === "/late-receipt") {
      // The receipt arrives after the click returns, as it does when a save goes over the network;
      // `/hold` is a request that never answers, like a long poll opened before the click.
      response.end(
        "<!doctype html><title>Late receipt</title><button onclick=\"fetch('/receipt').then((r) => r.text()).then((t) => { document.querySelector('output').textContent = t; })\">Save</button><output></output><script>void fetch(\"/hold\")</script>",
      );
      return;
    }
    if (path.pathname === "/polling") {
      response.end(`<!doctype html><title>Polling</title>
        <button onclick="document.querySelector('output').textContent='Shown'">Show</button>
        <button onclick="fetch('/receipt').then(r=>r.text()).then(t=>document.querySelector('output').textContent=t)">Save</button>
        <output></output><script>setInterval(()=>fetch('/ping').then(r=>r.text()),60)</script>`);
      return;
    }
    if (path.pathname === "/ping") {
      response.end("OK");
      return;
    }
    if (path.pathname === "/local-toggle") {
      // A click that changes the page without a request.
      response.end(
        "<!doctype html><title>Local toggle</title><button onclick=\"document.querySelector('output').textContent = 'Shown'\">Show</button><output></output>",
      );
      return;
    }
    if (path.pathname === "/chunked-results") {
      // Results drawn in chunks after their fetch, as a list that renders a few rows a frame does.
      response.end(`<!doctype html><title>Chunked results</title>
        <button onclick="fetch('/receipt').then(r=>r.text()).then(()=>{let n=0;const add=()=>{const li=document.createElement('li');li.textContent='Result '+(++n);document.querySelector('ul').append(li);if(n<6)setTimeout(add,50)};add()})">Search</button>
        <ul></ul>`);
      return;
    }
    if (path.pathname === "/timer-render") {
      // A click that shows a placeholder at once and its content on a timer, with no request.
      response.end(`<!doctype html><title>Timer render</title>
        <button onclick="const o=document.querySelector('output');o.textContent='Loading';setTimeout(()=>{o.textContent='Loaded details'},60)">Details</button>
        <output></output>`);
      return;
    }
    if (path.pathname === "/spinner") {
      // A spinner that never stops: a CSS animation and a script rewriting its class every frame.
      response.end(`<!doctype html><title>Spinner</title>
        <style>@keyframes spin{to{transform:rotate(360deg)}}.spin{width:20px;height:20px;border:2px solid;animation:spin 1s linear infinite}</style>
        <div class="spin" id="spin"></div>
        <button onclick="document.querySelector('output').textContent='Shown'">Show</button>
        <output></output>
        <script>let f=0;(function tick(){document.getElementById('spin').className='spin frame'+(f++%8);requestAnimationFrame(tick)})()</script>`);
      return;
    }
    if (path.pathname === "/scrolling") {
      // Scrolls the document animation lists do not show: smooth, script-driven and endless.
      response.end(`<!doctype html><title>Scrolling</title>
        <button onclick="document.getElementById('end').scrollIntoView({behavior:'smooth'})">Smooth</button>
        <button onclick="let n=0;(function step(){document.scrollingElement.scrollTop=++n*40;if(n<30)requestAnimationFrame(step)})()">Scripted</button>
        <button onclick="const box=document.getElementById('ticker');(function step(){box.scrollLeft=(box.scrollLeft+2)%400;requestAnimationFrame(step)})()">Ticker</button>
        <button onclick="document.querySelector('output').textContent='Noted'">Note</button>
        <output></output>
        <div id="ticker" style="width:200px;overflow:hidden;white-space:nowrap"><span style="display:inline-block;width:1200px">Ticker</span></div>
        <div style="height:4000px"></div><h2 id="end">End</h2>`);
      return;
    }
    if (path.pathname === "/script-navigation") {
      // A click whose script navigates a moment later, as a router does after its own checks.
      response.end(`<!doctype html><title>Script navigation</title>
        <button onclick="setTimeout(()=>{location.href='/help'},${Number(path.searchParams.get("delay") ?? 60)})">Help</button>`);
      return;
    }
    if (path.pathname === "/slow-receipt") {
      // Longer than a wait's still window, so only a pending request keeps the wait going.
      await new Promise((resolve) => setTimeout(resolve, 6_500));
      response.end("Saved as REF-711");
      return;
    }
    if (path.pathname === "/receipt") {
      await new Promise((resolve) => setTimeout(resolve, 300));
      response.end("Saved as REF-710");
      return;
    }
    if (path.pathname === "/hold") return;
    if (path.pathname === "/article") {
      // Longer than one observation, so scrolling moves the viewport without changing its text.
      const sections = Array.from(
        { length: 80 },
        (_, index) =>
          `<h2>Section ${index + 1}</h2>` +
          `<p>${`Paragraph ${index + 1} describes the city in detail. `.repeat(40)}</p>`,
      ).join("");
      response.end(`<!doctype html><title>Article</title><h1>Article</h1>${sections}`);
      return;
    }
    if (path.pathname === "/counter") {
      // Any click in the viewport lands on the button, so an owner click needs no layout.
      response.end(
        '<!doctype html><title>Counter</title><button style="position:fixed;inset:0;width:100vw;height:100vh" onclick="this.textContent = `Clicks ${++window.clicks}`">Clicks 0</button><script>window.clicks = 0</script>',
      );
      return;
    }
    if (path.pathname === "/help") {
      response.end("<!doctype html><title>Help</title><h1>Invoice help</h1>");
      return;
    }
    response.end(
      '<!doctype html><title>Account sign in</title><h1>Sign in</h1><form action="/login" method="POST"><label>Email<input name="username" type="email" autocomplete="username"></label><label>Password<input name="password" type="password" autocomplete="current-password"></label><button type="submit">Sign in</button></form>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = z.object({ port: z.number() }).parse(server.address());
  const origin = `http://127.0.0.1:${address.port}`;
  let loginRevision = "r1";
  const credentials: CredentialAccess = {
    async list(_task, identity, site) {
      return identity === "owner" && site === origin
        ? accounts.map(({ id, label, username }) => ({
            id,
            label,
            username,
            access: "review" as const,
            revision: loginRevision,
          }))
        : [];
    },
    async read(_task, identity, site, id, revision): Promise<AccountRecord> {
      const account = accounts.find((item) => item.id === id);
      if (!account || identity !== "owner" || site !== origin)
        throw new Error("Account is not granted.");
      return {
        ...account,
        access: "review",
        revision,
        origin,
        login: {
          username: '[name="username"]',
          password: '[name="password"]',
          submit: 'button[type="submit"]',
        },
        verification: { selector: "#account", text: account.username },
      };
    },
  };
  return {
    origin,
    /** Stands in for the owner changing a login, which moves its revision. */
    setLoginRevision(revision: string) {
      loginRevision = revision;
    },
    credentials,
    events,
    submissions,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
