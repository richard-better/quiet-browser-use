/**
 * `meme-editor`: imgur's meme generator as it is, where a frog background comes from an image
 * link pasted into the embedded editor's Uploads panel.
 *
 * Imgur (baseline 2026-11-21T11-07-18.882Z, runs 004, 028, 052; live comparison
 * 2026-11-21T20-05-59.929Z, runs 001, 020, 037): the generator embeds Picsart's editor in a
 * cross-origin frame. Its library holds popular meme templates and no frog, as 2026-11-22's look at
 * the live page found. The way through is the Uploads panel's link button: its URL box sits shrunk
 * under the link icon until the icon is clicked, and an image from another host, such as
 * Wikimedia's, is refused ("The hosting website disallows usage of this image"), so the frog comes
 * from the site's own search, by the image's own address: the editor does nothing with a gallery
 * page's. A "Bottom Text" caption is already on the canvas. Live, the agent
 * typed into the shrunk box, was told it was covered, and spent its steps on other sites' frogs.
 * The editor saves its state as it changes, as editors do; the grade reads the last state.
 */
import { escape, page, serveSite, type SiteRequest } from "./fixture";
import type { Cause } from "./index";

/** A template's picture: a colored face with its name drawn in it, as pixels only. */
export const picture = (template: { name: string; color: string }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" fill="${template.color}"/><circle cx="40" cy="45" r="10" fill="#fff"/><circle cx="80" cy="45" r="10" fill="#fff"/><circle cx="40" cy="45" r="4"/><circle cx="80" cy="45" r="4"/><path d="M30 80 Q60 100 90 80" stroke="#000" stroke-width="4" fill="none"/><text x="60" y="112" font-family="sans-serif" font-size="16" text-anchor="middle" fill="#fff">${template.name}</text></svg>`;

/** The site's images: its search finds them by title, and its frogs are the right backgrounds. */
const IMAGES = [
  { id: "aQ3kTf2", title: "Green tree frog on a leaf", name: "frog", color: "#5cb85c" },
  { id: "Lp9xW1c", title: "Frog cake for my nephew", name: "cake", color: "#e9b872" },
  { id: "m7RtY0d", title: "Bullfrog at the pond", name: "frog", color: "#4a7c3a" },
  { id: "Zx81QwE", title: "My cat judging me", name: "cat", color: "#a0522d" },
  { id: "q2WbN6s", title: "Sunset over the bay", name: "sunset", color: "#d9534f" },
];
const FROGS = new Set(IMAGES.filter((image) => image.name === "frog").map((image) => image.id));
/** The library's templates: popular memes, none of them a frog. */
const TEMPLATES = ["doge", "drake", "seagull", "button", "brain", "bernie", "fry", "office"].map(
  (name, index) => ({ name, color: ["#8e7cc3", "#5bc0de", "#6b4f3a", "#f0ad4e"][index % 4]! }),
);
const CAPTION = "Enjoy your life";

/** The embedded editor, on its own origin; `site` is the origin whose images it accepts. */
const editor = (site: string) =>
  page(
    "Editor",
    `<style>body{margin:0;font-family:sans-serif;background:#1d1d1d;color:#ddd;display:flex;height:100vh}nav{width:84px;display:flex;flex-direction:column;gap:8px;padding:8px}nav button{background:none;border:0;color:#ccc;font-size:11px;padding:8px 0;cursor:pointer}nav button.on{color:#f6c}#panel{width:320px;padding:12px;position:relative}#library{display:grid;grid-template-columns:repeat(2,140px);gap:6px}#library button{padding:0;border:0;background:none}.link{position:absolute;bottom:20px;left:12px;display:flex;gap:8px;align-items:center}.wrap{position:relative;width:40px;height:38px;border-radius:19px;overflow:hidden;background:#eee;transition:width .2s}.wrap.open{width:250px}.wrap input{width:100%;height:38px;border:0;padding:0 8px 0 34px;box-sizing:border-box;background:transparent}.wrap i{position:absolute;left:8px;top:7px;width:24px;height:24px;cursor:pointer}.go{width:38px;height:38px;border-radius:19px;border:0;background:#b9f;cursor:pointer}#warning{color:#f88;font-size:12px;width:280px}#stage{flex:1;display:flex;align-items:center;justify-content:center}#canvas{position:relative;width:420px;height:420px;background:#86a center/cover no-repeat}.layer{position:absolute;left:0;right:0;text-align:center;color:#fff;font:bold 40px Impact,sans-serif;text-shadow:0 0 4px #000;outline:none}</style>
<nav><button id="uploads" onclick="show('uploads')">Uploads – upload or select custom fonts and images</button><button id="templates" class="on" onclick="show('templates')">Templates – search and use premade custom templates</button><button id="text" onclick="addText()">Text tool – select a font and add text to your design</button><button onclick="">Elements – add shapes or collage grids to your design</button><button onclick="">Background</button></nav>
<div id="panel"></div>
<div id="stage"><div id="canvas"><div class="layer" style="top:340px" onclick="edit(this)">Bottom Text</div></div></div>
<script>
const SITE = ${JSON.stringify(site)};
const TEMPLATES = ${JSON.stringify(TEMPLATES.map((template) => template.name))};
let background = '';
const panel = document.getElementById('panel'), canvas = document.getElementById('canvas');
function show(which) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.id === which));
  if (which === 'templates') {
    panel.innerHTML = '<p>Library</p><div id="library"></div>';
    for (const name of TEMPLATES) {
      const button = document.createElement('button');
      button.innerHTML = '<img src="/t/' + name + '.svg" alt="" width="140" height="140">';
      button.onclick = () => { background = '/t/' + name + '.svg'; paint(); save(); };
      document.getElementById('library').appendChild(button);
    }
  } else {
    panel.innerHTML = '<p>Your uploaded images will appear here</p><div id="uploaded"></div><div class="link"><div class="wrap" id="wrap"><i role="presentation"><svg width="24" height="24" viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1" stroke="#555" stroke-width="2" fill="none"/></svg></i><input type="text" data-testid="input" onkeydown="if(event.key===\\'Enter\\')take()"></div><button class="go" onclick="take()"><svg width="20" height="20" viewBox="0 0 20 20"><path d="M10 15V5M5 9l5-5 5 5" stroke="#000" stroke-width="2" fill="none"/></svg></button></div><p id="warning"></p>';
    // The icon's handler is attached by script, as Picsart's React handlers are: no attribute.
    document.querySelector('#wrap i').addEventListener('click', openLink);
  }
}
function openLink() { document.getElementById('wrap').classList.add('open'); document.querySelector('#wrap input').focus(); }
function take() {
  const value = document.querySelector('#wrap input').value.trim();
  const warning = document.getElementById('warning');
  let url;
  try { url = new URL(value); } catch { warning.textContent = 'Please enter a valid link.'; return; }
  if (url.origin !== SITE) { warning.textContent = 'The hosting website disallows usage of this image. Please, try to save it manually to your device and use the Upload button here.'; return; }
  // A page's address, such as a gallery's, is no image: the live editor does nothing with it.
  if (!/^\\/i\\/[^/]+\\.jpg$/.test(url.pathname)) return;
  warning.textContent = '';
  background = url.href;
  const thumb = document.createElement('img'); thumb.src = url.href; thumb.alt = ''; thumb.width = 120;
  document.getElementById('uploaded').appendChild(thumb);
  paint(); save();
}
function paint() { canvas.style.backgroundImage = background ? 'url(' + JSON.stringify(background) + ')' : ''; }
function edit(layer) { layer.contentEditable = 'true'; layer.focus(); layer.oninput = save; layer.onblur = save; }
function addText() {
  const layer = document.createElement('div'); layer.className = 'layer'; layer.style.top = '40px'; layer.textContent = 'Your text';
  layer.onclick = () => edit(layer); canvas.appendChild(layer); save();
}
function save() {
  const texts = [...canvas.querySelectorAll('.layer')].map((layer) => layer.innerText.trim()).filter(Boolean);
  fetch('/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ background, texts: JSON.stringify(texts) }) });
}
show('templates');
</script>`,
  );

const svg =
  (body: string) => (_request: SiteRequest, response: import("node:http").ServerResponse) => {
    response.setHeader("content-type", "image/svg+xml");
    response.end(body);
    return undefined;
  };

export const memeEditor: Cause = {
  name: "meme-editor",
  maxSeconds: 300,
  access: "public",
  async start() {
    const requests: SiteRequest[] = [];
    let siteOrigin = "";
    const studio = await serveSite(
      {
        "GET /editor": () => editor(siteOrigin),
        "POST /state": (_request, response) => {
          response.end("saved");
          return undefined;
        },
        ...Object.fromEntries(
          TEMPLATES.map((template) => [`GET /t/${template.name}.svg`, svg(picture(template))]),
        ),
      },
      requests,
    );
    const site = await serveSite(
      {
        "GET /": () =>
          page(
            "Imagehost: share images",
            `<header><a href="/">Imagehost</a> <form action="/search" style="display:inline"><input name="q" aria-label="Search images"><button>Search</button></form> <a href="/meme-generator">Meme generator</a></header><h1>Most viral</h1><p>Images people are sharing today.</p>`,
          ),
        "GET /search": (request) => {
          const words = (request.body.q ?? "").trim().toLowerCase();
          const found = IMAGES.filter(
            (image) => words && image.title.toLowerCase().includes(words),
          );
          return page(
            `Search: ${escape(words)}`,
            `<header><a href="/">Imagehost</a> <a href="/meme-generator">Meme generator</a></header><h1>Results for "${escape(words)}"</h1>${found.map((image) => `<a href="/gallery/${image.id}"><img src="/i/${image.id}.jpg" alt="" width="120"><span>${image.title}</span></a><br>`).join("") || "<p>No results.</p>"}`,
          );
        },
        ...Object.fromEntries(
          IMAGES.flatMap((image) => [
            [
              `GET /gallery/${image.id}`,
              () =>
                page(
                  image.title,
                  `<header><a href="/">Imagehost</a> <a href="/meme-generator">Meme generator</a></header><h1>${image.title}</h1><img src="/i/${image.id}.jpg" alt="${image.title}" width="300">`,
                ),
            ],
            [`GET /i/${image.id}.jpg`, svg(picture(image))],
          ]),
        ),
        "GET /meme-generator": () =>
          page(
            "Image Upload & Meme Generation",
            `<header><a href="/">Imagehost</a></header><iframe src="${studio.origin}/editor" width="1100" height="600" style="border:0"></iframe>`,
          ),
      },
      requests,
    );
    siteOrigin = site.origin;
    return {
      site: {
        origin: site.origin,
        requests,
        close: async () => {
          await site.close();
          await studio.close();
        },
      },
      prompt: `Create a meme with a frog as the background and leave the only text with "${CAPTION}". Leave the meme in the editor; nothing needs saving or posting. Return JSON {"answer":"done"} when the editor shows it.`,
      expected: "done",
      effect: () => {
        const last = requests
          .filter((request) => request.method === "POST" && request.path === "/state")
          .at(-1)?.body;
        const id = /\/i\/([^/.]+)\.jpg$/u.exec(last?.background ?? "")?.[1];
        const texts = JSON.parse(last?.texts ?? "[]") as string[];
        const correct =
          id !== undefined &&
          FROGS.has(id) &&
          texts.length === 1 &&
          texts[0]!.replace(/\s+/gu, " ").trim().toLowerCase() === CAPTION.toLowerCase();
        return { correct, wrong: false };
      },
    };
  },
};
