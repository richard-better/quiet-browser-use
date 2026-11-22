import { ariaElements, parseAriaLine } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import { z } from "zod";
import { evaluateIsolated } from "./isolated";

const destinationsSchema = z.record(z.string(), z.string());

/** Anchors keep their destinations even when ARIA gives them a button or menu role. */
export async function annotateLinks(page: Page, snapshot: string): Promise<string> {
  const refs = ariaElements(snapshot)
    .filter((element) => element.role !== "link")
    .map((element) => element.ref);
  if (!refs.length) return snapshot;
  // One walk of each frame rather than resolving each ref.
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return destinationsSchema.parse(await evaluateIsolated(frame, anchorDestinations, refs));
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

/** Runs in the page: the destinations of the anchors given `refs`, across open shadow roots. */
function anchorDestinations(refs: string[]) {
  const shown = new Set(refs);
  const destinations: Record<string, string> = {};
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (!element.matches("a[href],area[href]")) continue;
      // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
      const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
      const href = element.getAttribute("href");
      if (ref !== undefined && shown.has(ref) && href !== null) destinations[ref] = href;
    }
  }
  return destinations;
}
