/**
 * Gives a content image its address, as a link has its destination.
 *
 * An aria snapshot names an image by its alt text and nothing else, so a task that needs the image
 * itself, such as pasting it into an editor by link, had no way to the address a person copies
 * with "Copy image address". On imgur's meme generator the agent found a frog in the site's search
 * and pasted the gallery page's address, which the editor ignores (failure-cause batch
 * 2026-11-22T11-20-48.634Z). Images shown at least `CONTENT_SIZE` pixels each way get a
 * `/src:` line; icons and spacers do not, so a page's snapshot grows by a line per picture.
 */
import { ariaElements, parseAriaLine } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

/** The least width and height, in CSS pixels, of an image shown as content rather than an icon. */
const CONTENT_SIZE = 100;
/** Images annotated per frame, so a gallery of hundreds costs a bounded number of lines. */
const MAX_IMAGES = 40;
const sourcesSchema = z.record(z.string(), z.string());

/** The snapshot with content images' addresses added; unchanged when the page cannot be read. */
export async function annotateImages(page: Page, snapshot: string): Promise<string> {
  const refs = ariaElements(snapshot)
    .filter((element) => element.role === "img")
    .map((element) => element.ref);
  if (!refs.length) return snapshot;
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return sourcesSchema.parse(
          await evaluateIsolated(frame, imageSources, {
            refs,
            size: CONTENT_SIZE,
            limit: MAX_IMAGES,
          }),
        );
      } catch {
        return {};
      }
    }),
  );
  const sources = Object.fromEntries(frames.flatMap((frame) => Object.entries(frame)));
  return snapshot
    .split("\n")
    .map((line) => {
      const parsed = parseAriaLine(line);
      const ref = parsed?.attrs.find((attr) => attr.startsWith("ref="))?.slice(4);
      const source = ref === undefined ? undefined : sources[ref];
      if (source === undefined) return line;
      const indent = " ".repeat(line.search(/\S/) + 2);
      const parent = line.endsWith(":") || parsed?.value !== undefined ? line : `${line}:`;
      return `${parent}\n${indent}- /src: ${JSON.stringify(source)}`;
    })
    .join("\n");
}

/** Runs in the page: the addresses of the content images given `refs`, across open shadow roots. */
function imageSources(input: { refs: string[]; size: number; limit: number }) {
  const shown = new Set(input.refs);
  const sources: Record<string, string> = {};
  let count = 0;
  const images: HTMLImageElement[] = [];
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element instanceof HTMLImageElement) images.push(element);
    }
  }
  for (const element of images) {
    if (count >= input.limit) break;
    // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
    const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
    if (ref === undefined || !shown.has(ref)) continue;
    const box = element.getBoundingClientRect();
    if (box.width < input.size || box.height < input.size) continue;
    const source = element.currentSrc || element.src;
    if (!/^https?:/i.test(source)) continue;
    sources[ref] = source;
    count++;
  }
  return sources;
}
