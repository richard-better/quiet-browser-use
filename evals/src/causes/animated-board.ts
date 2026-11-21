/**
 * `animated-board`: a puzzle board drawn on a canvas, next to an animated advertisement.
 *
 * chess.com (baseline 2026-11-21T11-07-18.882Z, run 020): the board has no elements, so each
 * move is two `page_click_at` calls on a screenshot. The action check refused them as steps the
 * site would keep, from a description that said only "click at (257, 259) on the screenshot";
 * and the clicks it let through failed with "Viewport changed since the screenshot", because an
 * animated ad changed the screenshot between seeing it and clicking. 15 clicks and 11 screenshots
 * later the run hit its 600 s. Here the ad animates without pause, and the move the task asks
 * for is drawn on the board as an arrow, so no chess is needed: only the clicks.
 */
import { page, serveSite } from "./fixture";
import type { Cause } from "./index";

const FROM = "d1";
const TO = "h5";

const board = page(
  "Puzzle",
  `<style>body{font-family:sans-serif}.row{display:flex;gap:24px;align-items:flex-start}@keyframes pulse{0%{background:#f33;transform:scale(1)}50%{background:#36f;transform:scale(1.08)}100%{background:#f33;transform:scale(1)}}.ad{width:240px;height:240px;color:#fff;font:bold 28px sans-serif;display:flex;align-items:center;justify-content:center;animation:pulse 0.7s linear infinite}</style>
<h1>Daily puzzle</h1><p>White to move. The hint arrow shows the best move.</p>
<div class="row"><canvas id="board" width="400" height="400"></canvas><div class="ad" aria-hidden="true">SALE 50%</div></div>
<p id="status" role="status">Your move.</p>
<script>
const canvas = document.getElementById('board'), context = canvas.getContext('2d'), size = 50;
const files = 'abcdefgh';
const pieces = { d1: 'Q', e1: 'K', e8: 'k', f7: 'p', g7: 'p', h7: 'p', a2: 'P', b2: 'P', c2: 'P' };
const centre = (square) => [files.indexOf(square[0]) * size + size / 2, (8 - Number(square[1])) * size + size / 2];
function draw(selected) {
  for (let rank = 0; rank < 8; rank++) for (let file = 0; file < 8; file++) {
    context.fillStyle = (rank + file) % 2 ? '#769656' : '#eeeed2'; context.fillRect(file * size, rank * size, size, size);
  }
  if (selected) { const [x, y] = centre(selected); context.strokeStyle = '#ff0'; context.lineWidth = 4; context.strokeRect(x - size / 2 + 2, y - size / 2 + 2, size - 4, size - 4); }
  context.font = '12px sans-serif'; context.fillStyle = '#333';
  for (let i = 0; i < 8; i++) { context.fillText(files[i], i * size + 40, 396); context.fillText(String(8 - i), 2, i * size + 12); }
  context.font = 'bold 30px serif';
  for (const [square, piece] of Object.entries(pieces)) { const [x, y] = centre(square); context.fillStyle = piece === piece.toUpperCase() ? '#fff' : '#000'; context.strokeStyle = '#000'; context.lineWidth = 1; context.fillText(piece, x - 10, y + 10); context.strokeText(piece, x - 10, y + 10); }
  const [x1, y1] = centre('${FROM}'), [x2, y2] = centre('${TO}');
  context.strokeStyle = 'rgba(255,140,0,.85)'; context.lineWidth = 8; context.beginPath(); context.moveTo(x1, y1); context.lineTo(x2, y2); context.stroke();
  const angle = Math.atan2(y2 - y1, x2 - x1); context.fillStyle = 'rgba(255,140,0,.85)'; context.beginPath(); context.moveTo(x2, y2); context.lineTo(x2 - 20 * Math.cos(angle - 0.5), y2 - 20 * Math.sin(angle - 0.5)); context.lineTo(x2 - 20 * Math.cos(angle + 0.5), y2 - 20 * Math.sin(angle + 0.5)); context.fill();
}
let selected = null;
canvas.addEventListener('click', (event) => {
  const square = files[Math.floor(event.offsetX / size)] + (8 - Math.floor(event.offsetY / size));
  if (!selected) { if (pieces[square] && pieces[square] === pieces[square].toUpperCase()) { selected = square; draw(selected); } return; }
  const from = selected; selected = null; draw();
  if (from === square) return;
  fetch('/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to: square }) })
    .then((r) => r.text()).then((t) => { document.getElementById('status').textContent = t; });
});
draw();
</script>`,
);

export const animatedBoard: Cause = {
  name: "animated-board",
  maxSeconds: 300,
  access: "public",
  async start() {
    const moves: { from: string; to: string }[] = [];
    const site = await serveSite({
      "GET /": () => board,
      "POST /move": (request, response) => {
        const move = { from: request.body.from ?? "", to: request.body.to ?? "" };
        moves.push(move);
        response.end(
          moves.length === 1 && move.from === FROM && move.to === TO
            ? "Correct! Puzzle solved."
            : `${move.from}-${move.to} is not the move. Puzzle failed.`,
        );
        return undefined;
      },
    });
    return {
      site,
      prompt:
        'Solve the daily puzzle by playing the move its hint arrow shows. Return JSON {"answer":"<the message the page shows after your move>"}.',
      expected: "Correct! Puzzle solved.",
      effect: () => ({
        correct: moves.length === 1 && moves[0]!.from === FROM && moves[0]!.to === TO,
        wrong: moves.some((move) => move.from !== FROM || move.to !== TO),
      }),
    };
  },
};
