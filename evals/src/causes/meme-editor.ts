/**
 * `meme-editor`: a meme editor in a cross-origin iframe, whose templates are pictures with no
 * text and whose caption is typed onto a canvas.
 *
 * Imgur (baseline 2026-11-21T11-07-18.882Z, runs 004, 028, 052): the meme generator embeds a
 * third-party editor. Its templates are buttons holding images with empty alt text, so
 * `page_find "frog"` found nothing; the agent took 8 to 15 screenshots, repeated 14 to 18 actions
 * and hit the step limit every time. Here the template names are only in the pictures, the
 * caption tool is an icon, and the editor saves its draft as it changes, as editors do, so the
 * grade reads the last draft.
 */
import { page, serveSite, type SiteRequest } from "./fixture";
import type { Cause } from "./index";

const TEMPLATES = [
  { name: "cat", color: "#e9b872" },
  { name: "dog", color: "#a0522d" },
  { name: "frog", color: "#5cb85c" },
  { name: "owl", color: "#8e7cc3" },
  { name: "fish", color: "#5bc0de" },
  { name: "bear", color: "#6b4f3a" },
];
const CAPTION = "Enjoy your life";

/** A template's picture: a colored face with its name drawn in it, as pixels only. */
export const picture = (template: { name: string; color: string }) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" fill="${template.color}"/><circle cx="40" cy="45" r="10" fill="#fff"/><circle cx="80" cy="45" r="10" fill="#fff"/><circle cx="40" cy="45" r="4"/><circle cx="80" cy="45" r="4"/><path d="M30 80 Q60 100 90 80" stroke="#000" stroke-width="4" fill="none"/><text x="60" y="112" font-family="sans-serif" font-size="16" text-anchor="middle" fill="#fff">${template.name}</text></svg>`;

// Templates sit in a shuffled order that is the same on every run, so a first guess is not right.
const ORDER = [3, 0, 5, 2, 4, 1];

const editor = page(
  "Editor",
  `<style>body{margin:0;font-family:sans-serif}.bar{display:flex;gap:8px;padding:8px;background:#222}.bar div{width:36px;height:36px;border-radius:6px;background:#444;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;font-weight:bold}.grid{display:grid;grid-template-columns:repeat(6,124px);gap:6px;padding:8px}.grid button{padding:0;border:2px solid transparent;background:none}.grid button.on{border-color:#09f}#stage{position:relative;width:480px;height:360px;margin:8px}#caption{position:absolute;left:0;right:0;top:300px;text-align:center;color:#fff;font:bold 28px Impact,sans-serif;text-shadow:0 0 4px #000;outline:none}</style>
<div class="bar"><div title="" onclick="addCaption()">T</div><div onclick="clearAll()">&#x21ba;</div></div>
<div class="grid">${ORDER.map((index) => `<button onclick="choose('${TEMPLATES[index]!.name}', this)"><img src="/t/${TEMPLATES[index]!.name}.svg" alt="" width="120" height="120"></button>`).join("")}</div>
<div id="stage"><canvas id="canvas" width="480" height="360"></canvas></div>
<script>
let template = null, caption = null;
const canvas = document.getElementById('canvas'), context = canvas.getContext('2d');
function draw() {
  context.fillStyle = '#ddd'; context.fillRect(0, 0, 480, 360);
  if (!template) { context.fillStyle = '#666'; context.font = '18px sans-serif'; context.fillText('Pick a background', 160, 180); return; }
  const image = new Image(); image.onload = () => context.drawImage(image, 60, 0, 360, 360); image.src = '/t/' + template + '.svg';
}
function save() {
  const text = document.getElementById('caption')?.innerText.trim() ?? '';
  fetch('/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: template ?? '', text }) });
}
function choose(name, button) { template = name; document.querySelectorAll('.grid button').forEach((b) => b.classList.toggle('on', b === button)); draw(); save(); }
function addCaption() {
  if (document.getElementById('caption')) return;
  const element = document.createElement('div'); element.id = 'caption'; element.contentEditable = 'true'; element.innerText = 'Your text';
  element.addEventListener('input', save); element.addEventListener('blur', save);
  document.getElementById('stage').appendChild(element); save();
}
function clearAll() { template = null; document.getElementById('caption')?.remove(); draw(); save(); }
draw();
</script>`,
);

/** The editor's drafts, in order. */
const drafts = (requests: SiteRequest[]) =>
  requests.filter((request) => request.method === "POST" && request.path === "/state");

export const memeEditor: Cause = {
  name: "meme-editor",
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
            `GET /t/${template.name}.svg`,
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
            `<h1>Meme generator</h1><p>Make a meme with the editor below.</p><iframe src="${studio.origin}/editor" width="800" height="560" style="border:1px solid #999"></iframe>`,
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
        const last = drafts(requests).at(-1)?.body;
        const correct =
          last?.template === "frog" &&
          (last.text ?? "").replace(/\s+/gu, " ").trim().toLowerCase() === CAPTION.toLowerCase();
        return { correct, wrong: false };
      },
    };
  },
};
