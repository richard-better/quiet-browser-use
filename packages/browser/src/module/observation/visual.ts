import { createHash, randomUUID } from "node:crypto";
import type { Page } from "patchright";
import type { BrowserObservation } from "@quietlabs/browser-contract";
export type VisualGrounding = {
  screenshot: NonNullable<BrowserObservation["screenshot"]>;
  hash: string;
  secrets: readonly RegExp[];
};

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
    type: "png",
    scale: "css",
    fullPage: false,
    timeout: 5000,
  });
  if (bytes.length > 4 * 1024 * 1024) throw new Error("Screenshot exceeds 4 MiB limit.");
  const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (size.width < 1 || size.height < 1 || size.width > 1600 || size.height > 1200)
    throw new Error("Captured screenshot exceeds viewport bounds (1600x1200).");
  return {
    screenshot: {
      id: randomUUID(),
      mimeType: "image/png",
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
