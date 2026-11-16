import { createHash, randomUUID } from "node:crypto";
import type { Page } from "patchright";
import type { BrowserObservation } from "@quietlabs/browser-contract";
export type VisualGrounding = {
  screenshot: NonNullable<BrowserObservation["screenshot"]>;
  hash: string;
  secrets: readonly RegExp[];
};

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
  };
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
  if (
    current.hash !== grounding.hash ||
    current.screenshot.width !== grounding.screenshot.width ||
    current.screenshot.height !== grounding.screenshot.height
  )
    throw new Error("Viewport changed since the screenshot. Observe a new screenshot.");
}
