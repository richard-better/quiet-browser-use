import { createHash, randomUUID } from "node:crypto";
import type { Page } from "patchright";
import { z } from "zod";
import type { BrowserObservation } from "@quietlabs/browser-contract";
import type { ScreenshotLabel } from "./visual-labels";
export type VisualGrounding = {
  screenshot: NonNullable<BrowserObservation["screenshot"]>;
  hash: string;
  secrets: readonly RegExp[];
  /** Where the page was when the screenshot was taken: its address and scroll position. */
  view?: View;
  /**
   * The image the model is shown when it asked for labels: the screenshot with its controls
   * numbered. A visual action is still checked against the page's own pixels.
   */
  labeled?: { data: string; labels: ScreenshotLabel[] };
};

type View = { url: string; x: number; y: number };

/** The page's address and scroll position, or none when the page cannot say (mid-navigation). */
async function viewOf(page: Page): Promise<View | undefined> {
  try {
    const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
    return { url: page.url(), ...scroll };
  } catch {
    return undefined;
  }
}

/**
 * Half the side of the square around a point that must look as it did in the screenshot: about
 * a control's size, so the click lands on what the model saw there.
 */
export const POINT_RADIUS = 24;

/**
 * A pixel of a point's square counts as changed when one of its channels differs by more than
 * this, out of 255: two encodings of the same pixels are the same bytes, and a JPEG block next to
 * a change differs by a few levels, while anything drawn there differs by tens.
 */
const PIXEL_CHANGED = 32;

/** Changed pixels a square may hold and still count as unchanged: JPEG ringing, not a control. */
const CHANGED_PIXELS = 4;

/**
 * Mean difference per channel, out of 255, above which a square counts as changed however few of
 * its pixels changed much: a faint overlay across the point moves every pixel a little.
 */
const MEAN_CHANGED = 4;

/**
 * Chrome's JPEG quality for screenshots. A model reads a 1280x720 page as well from a JPEG at 70
 * as from a PNG, at about a sixth of the bytes: 90 KB against 525 KB on the Online-Mind2Web
 * pages of 2026-11-16, where browser-use and browser-use-pi send JPEGs of about 70 KB.
 */
export const SCREENSHOT_QUALITY = 70;

/** Width and height from a JPEG's start-of-frame segment. */
export function jpegSize(bytes: Buffer) {
  let at = 2;
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC), carry the frame's size.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  throw new Error("Captured screenshot is not a JPEG with a frame header.");
}

export async function captureVisual(
  page: Page,
  secrets: readonly RegExp[] = [],
): Promise<VisualGrounding> {
  const viewport = page.viewportSize();
  if (viewport && (viewport.width > 1600 || viewport.height > 1200))
    throw new Error(
      "Viewport exceeds screenshot bounds (1600x1200). Resize through the trusted host.",
    );
  const mask = page
    .frames()
    .flatMap((frame) => [
      frame.locator('input[type="password"]'),
      ...(secrets.length
        ? [
            frame.locator("input,textarea"),
            ...secrets.map((secret) => frame.getByText(secret, { exact: false })),
          ]
        : []),
    ]);
  const bytes = await page.screenshot({
    mask,
    type: "jpeg",
    quality: SCREENSHOT_QUALITY,
    scale: "css",
    fullPage: false,
    timeout: 5000,
  });
  if (bytes.length > 4 * 1024 * 1024) throw new Error("Screenshot exceeds 4 MiB limit.");
  const view = await viewOf(page);
  const size = jpegSize(bytes);
  if (size.width < 1 || size.height < 1 || size.width > 1600 || size.height > 1200)
    throw new Error("Captured screenshot exceeds viewport bounds (1600x1200).");
  return {
    screenshot: {
      id: randomUUID(),
      mimeType: "image/jpeg",
      data: bytes.toString("base64"),
      ...size,
    },
    secrets,
    hash: createHash("sha256").update(bytes).digest("hex"),
    ...(view ? { view } : {}),
  };
}

/**
 * Whether the square around any of `points` differs between two screenshots of one size, decoded
 * by the page's own browser. When the page cannot decode them, every point counts as changed.
 */
async function pointsChanged(
  page: Page,
  before: string,
  after: string,
  points: readonly { x: number; y: number }[],
) {
  const input = {
    before,
    after,
    points,
    radius: POINT_RADIUS,
    pixel: PIXEL_CHANGED,
    pixels: CHANGED_PIXELS,
    mean: MEAN_CHANGED,
  };
  // Sent as source: esbuild's keepNames, which tsx uses, wraps named functions in `__name`,
  // which the page does not define.
  const program = `(() => { const __name = (f) => f; return (${squaresDiffer})(${JSON.stringify(input)}); })()`;
  try {
    return z.boolean().parse(await page.evaluate(program));
  } catch {
    return true;
  }
}

/** In the page: whether the square around any point differs between the two JPEGs. */
async function squaresDiffer(input: {
  before: string;
  after: string;
  points: readonly { x: number; y: number }[];
  radius: number;
  pixel: number;
  pixels: number;
  mean: number;
}) {
  const decode = (data: string) =>
    createImageBitmap(
      new Blob([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], {
        type: "image/jpeg",
      }),
    );
  const [first, second] = await Promise.all([decode(input.before), decode(input.after)]);
  const square = (image: ImageBitmap, x: number, y: number, width: number, height: number) => {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, x, y, width, height, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  };
  return input.points.some((point) => {
    const x = Math.max(0, Math.floor(point.x) - input.radius);
    const y = Math.max(0, Math.floor(point.y) - input.radius);
    const width = Math.min(first.width, Math.floor(point.x) + input.radius) - x;
    const height = Math.min(first.height, Math.floor(point.y) + input.radius) - y;
    if (width < 1 || height < 1) return true;
    const a = square(first, x, y, width, height);
    const b = square(second, x, y, width, height);
    let changed = 0;
    let total = 0;
    for (let index = 0; index < a.length; index += 4) {
      const red = Math.abs(a[index]! - b[index]!);
      const green = Math.abs(a[index + 1]! - b[index + 1]!);
      const blue = Math.abs(a[index + 2]! - b[index + 2]!);
      total += red + green + blue;
      if (Math.max(red, green, blue) > input.pixel) changed++;
    }
    return changed > input.pixels || total / ((a.length / 4) * 3) > input.mean;
  });
}

export async function validateVisual(
  page: Page,
  grounding: VisualGrounding | undefined,
  id: string,
  points: { x: number; y: number }[],
) {
  if (!grounding || grounding.screenshot.id !== id)
    throw new Error("Screenshot is stale or belongs to another tab. Observe a new screenshot.");
  for (const point of points) {
    if (point.x >= grounding.screenshot.width || point.y >= grounding.screenshot.height)
      throw new Error("Point is outside the observed viewport.");
  }
  const current = await captureVisual(page, grounding.secrets);
  if (current.hash === grounding.hash) return;
  // Something on the page moved, such as an animation elsewhere. The click still lands on what
  // the model saw when the page is where it was and the square around each point looks the same.
  const moved =
    current.screenshot.width !== grounding.screenshot.width ||
    current.screenshot.height !== grounding.screenshot.height ||
    !grounding.view ||
    !current.view ||
    current.view.url !== grounding.view.url ||
    current.view.x !== grounding.view.x ||
    current.view.y !== grounding.view.y;
  if (
    moved ||
    (await pointsChanged(page, grounding.screenshot.data, current.screenshot.data, points))
  )
    throw new Error(
      "The page changed under the point since the screenshot. Observe a new screenshot.",
    );
}
