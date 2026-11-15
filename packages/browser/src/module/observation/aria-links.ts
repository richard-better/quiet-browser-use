import { ariaElements, parseAriaLine } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { z } from "zod";

const destinationsSchema = z.record(z.string(), z.string());

/** Anchors keep their destinations even when ARIA gives them a button or menu role. */
export async function annotateLinks(page: Page, snapshot: string): Promise<string> {
  const refs = ariaElements(snapshot)
    .filter((element) => element.role !== "link")
    .map((element) => element.ref);
  if (!refs.length) return snapshot;
  // evaluateAll runs in the same isolated world that stores the snapshot refs, and its
  // selector includes open shadow roots. Batch each frame rather than resolving each ref.
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return destinationsSchema.parse(
          await frame.locator("a[href],area[href]").evaluateAll(anchorDestinations, refs),
        );
      } catch {
        return {};
      }
    }),
  );
  const destinations = Object.fromEntries(frames.flatMap((frame) => Object.entries(frame)));
  return snapshot
    .split("\n")
    .map((line) => {
      const parsed = parseAriaLine(line);
      const ref = parsed?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
      const href = ref === undefined ? undefined : destinations[ref];
      if (href === undefined) return line;
      const indent = " ".repeat(line.search(/\S/) + 2);
      const parent = line.endsWith(":") || parsed?.value !== undefined ? line : `${line}:`;
      return `${parent}\n${indent}- /url: ${JSON.stringify(href)}`;
    })
    .join("\n");
}

function anchorDestinations(elements: Element[], refs: string[]) {
  const shown = new Set(refs);
  const destinations: Record<string, string> = {};
  for (const element of elements) {
    // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
    const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
    const href = element.getAttribute("href");
    if (ref !== undefined && shown.has(ref) && href !== null) destinations[ref] = href;
  }
  return destinations;
}
