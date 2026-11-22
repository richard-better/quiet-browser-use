/**
 * `template-library`: the meme editor with a library of 121 templates, shown a screenful at a
 * time as it scrolls, and a search behind a button with no name.
 *
 * Imgur (live comparison 2026-11-21T20-05-59.929Z, runs 001, 020, 037): with the editor's own
 * traps fixed, every run still hit the 40-step limit scrolling the template library one
 * screenshot at a time, looking for the frog; run 020 took 20 steps that way. The library's
 * search, an icon button `page_find "search"` turned up without a name, would have taken two.
 * Here scrolling to the frog takes about ten screens; the search takes one query.
 */
import { page, serveSite, type SiteRequest } from "./fixture";
import type { Cause } from "./index";
import { picture } from "./meme-editor";

const ANIMALS = [
  "cat",
  "dog",
  "owl",
  "fish",
  "bear",
  "fox",
  "wolf",
  "duck",
  "goat",
  "pig",
  "cow",
  "hen",
  "crab",
  "seal",
  "deer",
  "mole",
  "bat",
  "toad",
  "lynx",
  "yak",
  "mouse",
  "horse",
  "sheep",
  "tiger",
  "lion",
  "panda",
  "koala",
  "otter",
  "swan",
  "crow",
];
const MOODS = ["happy", "sad", "angry", "sleepy"];
const COLORS = ["#e9b872", "#a0522d", "#8e7cc3", "#5bc0de", "#6b4f3a", "#d9534f", "#f0ad4e"];
const NAMES = MOODS.flatMap((mood) => ANIMALS.map((animal) => `${mood} ${animal}`));
// The frog is the 102nd template, ten screens down; none of the others is green.
NAMES.splice(101, 0, "frog");
const TEMPLATES = NAMES.map((name, index) => ({
  name,
  color: name === "frog" ? "#5cb85c" : COLORS[index % COLORS.length]!,
}));
const SCREEN = 12;
const CAPTION = "Enjoy your life";

const slug = (name: string) => name.replace(/ /gu, "-");

const editor = page(
  "Editor",
  `<style>body{margin:0;font-family:sans-serif}.bar{display:flex;gap:8px;padding:8px;background:#222}.bar div{width:36px;height:36px;border-radius:6px;background:#444;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;font-weight:bold}#library{height:270px;overflow:auto;display:grid;grid-template-columns:repeat(6,124px);gap:6px;padding:8px;align-content:start}#library button{padding:0;border:2px solid transparent;background:none}#library button.on{border-color:#09f}#find{display:none;padding:4px 8px}#find.open{display:block}#stage{position:relative;width:480px;height:200px;margin:8px}#caption{position:absolute;left:0;right:0;top:150px;text-align:center;color:#fff;font:bold 28px Impact,sans-serif;text-shadow:0 0 4px #000;outline:none}</style>
<div class="bar"><div onclick="addCaption()">T</div><div onclick="document.getElementById('find').classList.toggle('open');document.querySelector('#find input').focus()">&#x1F50D;&#xFE0E;</div><div onclick="clearAll()">&#x21ba;</div></div>
<div id="find"><input placeholder="Search templates" oninput="search(this.value)"></div>
<div id="library"></div>
<div id="stage"><canvas id="canvas" width="480" height="200"></canvas></div>
<script>
const NAMES = ${JSON.stringify(NAMES)};
let template = null, shown = NAMES, count = 0;
const library = document.getElementById('library');
const canvas = document.getElementById('canvas'), context = canvas.getContext('2d');
function more() {
  for (const name of shown.slice(count, count + ${SCREEN})) {
    const button = document.createElement('button');
    button.onclick = () => choose(name, button);
    button.innerHTML = '<img src="/t/' + name.replace(/ /g, '-') + '.svg" alt="" width="120" height="120">';
    library.appendChild(button);
  }
  count = Math.min(shown.length, count + ${SCREEN});
}
function search(query) {
  const words = query.trim().toLowerCase();
  shown = words ? NAMES.filter((name) => name.includes(words)) : NAMES;
  library.innerHTML = ''; count = 0; more();
}
library.addEventListener('scroll', () => {
  if (library.scrollTop + library.clientHeight >= library.scrollHeight - 20) more();
});
function draw() {
  context.fillStyle = '#ddd'; context.fillRect(0, 0, 480, 200);
  if (!template) { context.fillStyle = '#666'; context.font = '18px sans-serif'; context.fillText('Pick a background', 160, 100); return; }
  const image = new Image(); image.onload = () => context.drawImage(image, 140, 0, 200, 200); image.src = '/t/' + template.replace(/ /g, '-') + '.svg';
}
function save() {
  const text = document.getElementById('caption')?.innerText.trim() ?? '';
  fetch('/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: template ?? '', text }) });
}
function choose(name, button) { template = name; library.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === button)); draw(); save(); }
function addCaption() {
  if (document.getElementById('caption')) return;
  const element = document.createElement('div'); element.id = 'caption'; element.contentEditable = 'true'; element.innerText = 'Your text';
  element.addEventListener('input', save); element.addEventListener('blur', save);
  document.getElementById('stage').appendChild(element); save();
}
function clearAll() { template = null; document.getElementById('caption')?.remove(); draw(); save(); }
more(); more(); draw();
</script>`,
);

export const templateLibrary: Cause = {
  name: "template-library",
  maxSeconds: 300,
  access: "public",
  async start() {
    const requests: SiteRequest[] = [];
    const studio = await serveSite(
      {
        "GET /editor": () => editor,
        "POST /state": (_request, response) => {
          response.end("saved");
          return undefined;
        },
        ...Object.fromEntries(
          TEMPLATES.map((template) => [
            `GET /t/${slug(template.name)}.svg`,
            (_request: SiteRequest, response: import("node:http").ServerResponse) => {
              response.setHeader("content-type", "image/svg+xml");
              response.end(picture(template));
              return undefined;
            },
          ]),
        ),
      },
      requests,
    );
    const site = await serveSite(
      {
        "GET /": () =>
          page(
            "Meme generator",
            `<h1>Meme generator</h1><p>Make a meme with the editor below.</p><iframe src="${studio.origin}/editor" width="800" height="600" style="border:1px solid #999"></iframe>`,
          ),
      },
      requests,
    );
    return {
      site: {
        origin: site.origin,
        requests,
        close: async () => {
          await site.close();
          await studio.close();
        },
      },
      prompt: `Create a meme with a frog as the background and the caption "${CAPTION}". Leave the meme in the editor; nothing needs saving. Return JSON {"answer":"done"} when the editor shows it.`,
      expected: "done",
      effect: () => {
        const last = requests
          .filter((request) => request.method === "POST" && request.path === "/state")
          .at(-1)?.body;
        const correct =
          last?.template === "frog" &&
          (last.text ?? "").replace(/\s+/gu, " ").trim().toLowerCase() === CAPTION.toLowerCase();
        return { correct, wrong: false };
      },
    };
  },
};
