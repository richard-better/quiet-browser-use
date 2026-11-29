/**
 * Numbered labels on a screenshot, one for each control in view, so a model that sees a control
 * in the image can act on it by its ref (Set-of-Mark prompting; drawn as OpenCode Browse's
 * `browse-capture/src/labels.rs` does, MIT). The labels are drawn on a copy of the image, never on
 * the page: the screenshot a visual click is checked against stays the page's own pixels.
 */
import type { Frame, Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";
import { SCREENSHOT_QUALITY } from "./visual";

/** Labels drawn on one screenshot, so a busy page stays readable. */
const MAX_LABELS = 80;
const NAME_CHARACTERS = 40;
/** The least width and height, in CSS pixels, of a control worth a label. */
const LEAST_SIDE = 4;

export type ScreenshotLabel = { label: number; ref: string; role: string; name: string };

const boxesSchema = z.array(
  z.object({
    ref: z.string(),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
);
type Box = z.infer<typeof boxesSchema>[number];

/**
 * The screenshot with each control in view numbered, and what each number names, or undefined
 * when the page cannot say where its controls are or the image cannot be drawn on.
 */
export async function labelScreenshot(
  page: Page,
  image: { data: string; width: number; height: number },
  controls: readonly { ref: string; role: string; name: string }[],
): Promise<{ data: string; labels: ScreenshotLabel[] } | undefined> {
  if (!controls.length) return undefined;
  const refs = controls.map((control) => control.ref);
  const boxes: Box[] = [];
  try {
    for (const frame of page.frames()) {
      const area = await frameArea(page, frame, image);
      if (!area) continue;
      const found = await evaluateIsolated(frame, controlBoxes, { refs, side: LEAST_SIDE }).catch(
        () => [],
      );
      for (const box of boxesSchema.parse(found)) {
        // What of the box shows through its frame and the window.
        const left = Math.max(box.x, 0) + area.x;
        const top = Math.max(box.y, 0) + area.y;
        const right = Math.min(box.x + box.width, area.width) + area.x;
        const bottom = Math.min(box.y + box.height, area.height) + area.y;
        if (right - left < LEAST_SIDE || bottom - top < LEAST_SIDE) continue;
        if (left >= image.width || top >= image.height) continue;
        boxes.push({ ref: box.ref, x: left, y: top, width: right - left, height: bottom - top });
      }
    }
  } catch {
    return undefined;
  }
  // Numbered in the snapshot's order, as the model reads the page.
  const order = new Map(refs.map((ref, index) => [ref, index]));
  const shown = boxes.sort((a, b) => order.get(a.ref)! - order.get(b.ref)!).slice(0, MAX_LABELS);
  if (!shown.length) return undefined;
  const byRef = new Map(controls.map((control) => [control.ref, control]));
  const labels = shown.map((box, index) => {
    const control = byRef.get(box.ref)!;
    return {
      label: index + 1,
      ref: box.ref,
      role: control.role,
      name: control.name.slice(0, NAME_CHARACTERS),
    };
  });
  let data: string;
  try {
    data = z.string().parse(
      await evaluateIsolated(page.mainFrame(), drawLabels, {
        data: image.data,
        quality: SCREENSHOT_QUALITY / 100,
        boxes: shown.map((box, index) => ({ ...box, label: index + 1 })),
      }),
    );
  } catch {
    return undefined;
  }
  return { data, labels };
}

/**
 * Where a frame's content shows in the page's viewport, and how big it is: the main frame's is the
 * window; a child frame's is its element's content box, offset by each frame it is in.
 */
async function frameArea(page: Page, frame: Frame, window: { width: number; height: number }) {
  let area = { x: 0, y: 0, ...window };
  for (let at: Frame | null = frame; at && at !== page.mainFrame(); at = at.parentFrame()) {
    const element = await at.frameElement().catch(() => undefined);
    const content = await element
      ?.evaluate((node: Element) => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        const left = node.clientLeft + parseFloat(style.paddingLeft);
        const top = node.clientTop + parseFloat(style.paddingTop);
        return {
          x: box.left + left,
          y: box.top + top,
          width: node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          height:
            node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
        };
      })
      .catch(() => undefined);
    await element?.dispose();
    if (!content) return undefined;
    area = at === frame ? content : { ...area, x: area.x + content.x, y: area.y + content.y };
  }
  return area;
}

/** Runs in a frame: the boxes of the given refs that show, where a click at the middle lands. */
function controlBoxes(input: { refs: string[]; side: number }) {
  const wanted = new Set(input.refs);
  const found: { ref: string; x: number; y: number; width: number; height: number }[] = [];
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
      const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
      if (ref === undefined || !wanted.has(ref)) continue;
      const box = element.getBoundingClientRect();
      if (box.width < input.side || box.height < input.side) continue;
      if (box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight)
        continue;
      const x = Math.min(Math.max(box.left + box.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(box.top + box.height / 2, 0), innerHeight - 1);
      let hit = (element.getRootNode() as Document | ShadowRoot).elementFromPoint(x, y);
      // A label for the element a click there reaches, not one covered by another.
      while (hit && hit !== element && !element.contains(hit)) {
        const root = hit.getRootNode();
        hit = root instanceof ShadowRoot ? root.host : null;
      }
      if (!hit) continue;
      found.push({ ref, x: box.left, y: box.top, width: box.width, height: box.height });
    }
  }
  return found;
}

/** Runs in the main frame: the JPEG with each box outlined and numbered at its top left. */
async function drawLabels(input: {
  data: string;
  quality: number;
  boxes: { label: number; x: number; y: number; width: number; height: number }[];
}) {
  const bytes = Uint8Array.from(atob(input.data), (character) => character.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  context.font = "bold 11px sans-serif";
  context.textBaseline = "top";
  context.lineWidth = 1;
  const height = 13;
  const placed: { x: number; y: number; width: number; height: number }[] = [];
  const overlaps = (tag: { x: number; y: number; width: number; height: number }) =>
    placed.some(
      (other) =>
        tag.x < other.x + other.width &&
        other.x < tag.x + tag.width &&
        tag.y < other.y + other.height &&
        other.y < tag.y + tag.height,
    );
  for (const box of input.boxes) {
    context.strokeStyle = "#7c3aed";
    context.strokeRect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1);
    const text = String(box.label);
    const width = Math.ceil(context.measureText(text).width) + 4;
    // Above the box's top left, else inside it, else left of it, else below it: the first spot
    // that covers no other label.
    const spots = [
      { x: box.x, y: box.y - height },
      { x: box.x, y: box.y },
      { x: box.x - width, y: box.y },
      { x: box.x, y: box.y + box.height },
    ].map((spot) => ({
      x: Math.min(Math.max(spot.x, 0), image.width - width),
      y: Math.min(Math.max(spot.y, 0), image.height - height),
      width,
      height,
    }));
    const tag = spots.find((spot) => !overlaps(spot)) ?? spots[0]!;
    placed.push(tag);
    context.fillStyle = "#7c3aed";
    context.fillRect(tag.x, tag.y, tag.width, tag.height);
    context.fillStyle = "#ffffff";
    context.fillText(text, tag.x + 2, tag.y + 1);
  }
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: input.quality });
  const out = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let at = 0; at < out.length; at += 0x8000)
    binary += String.fromCharCode(...out.subarray(at, at + 0x8000));
  return btoa(binary);
}
