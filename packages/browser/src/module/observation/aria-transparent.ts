/**
 * Leaves out text drawn fully transparent, which no one sees.
 *
 * An aria snapshot keeps an element at opacity 0: it is rendered and in the accessibility tree.
 * Google Flights keeps its results page's progress bar, with the text "Loading results", at
 * opacity 0 once the results are in; the agent read the text, waited for it to go, and lost 11 to
 * 30 seconds of each run (batch 2026-12-08T20-47-08.680Z), as a wait's own visibility check
 * ignores opacity too. Such an element's lines leave the default view, unless they hold a control:
 * a site lays a transparent native checkbox or file input over the styled one a person clicks.
 */
import type { Page } from "patchright";
import { z } from "zod";
import { CONTROL_ROLES } from "./aria-compact";
import { parseAriaLine } from "@quietlabs/browser-contract";
import { evaluateIsolated } from "./isolated";

/** Elements scanned per frame, so a huge document costs a bounded amount of style reads. */
const MAX_ELEMENTS = 30_000;
const REF = /\[ref=([^\]\s]+)\]/;
const refsSchema = z.array(z.string());

/** The shown refs of elements drawn fully transparent; empty when the page cannot be read. */
export async function transparentRefs(page: Page, refs: readonly string[]) {
  if (!refs.length) return new Set<string>();
  const frames = await Promise.all(
    page.frames().map(async (frame) => {
      try {
        return refsSchema.parse(
          await evaluateIsolated(frame, transparent, { refs, maxElements: MAX_ELEMENTS }),
        );
      } catch {
        return [];
      }
    }),
  );
  return new Set(frames.flat());
}

/** The snapshot without the lines of `hidden` elements that hold no control. */
export function withoutTransparent(snapshot: string, hidden: ReadonlySet<string>) {
  if (!hidden.size) return snapshot;
  const lines = snapshot.split("\n");
  const out: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const ref = REF.exec(lines[at]!)?.[1];
    if (ref === undefined || !hidden.has(ref)) {
      out.push(lines[at]!);
      continue;
    }
    const indent = lines[at]!.search(/\S/);
    let end = at + 1;
    while (end < lines.length && lines[end]!.search(/\S/) > indent) end++;
    const block = lines.slice(at, end);
    const control = block.some((line) => {
      const role = parseAriaLine(line)?.role;
      return role !== undefined && CONTROL_ROLES.has(role);
    });
    if (control) out.push(...block);
    at = end - 1;
  }
  return out.join("\n");
}

/** Runs in the page: the shown refs whose element, or an ancestor's, has opacity 0. */
function transparent(input: { refs: readonly string[]; maxElements: number }) {
  const shown = new Set(input.refs);
  const clear = new Set<Element>();
  const found: string[] = [];
  let scanned = 0;
  const parentOf = (element: Element) => {
    const parent = element.parentNode;
    return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
  };
  // Parents come before their children, so an ancestor's transparency is known first.
  const visit = (scope: Document | ShadowRoot) => {
    for (const element of scope.querySelectorAll("*")) {
      if (++scanned > input.maxElements) return;
      const parent = parentOf(element);
      const inherited = parent !== null && clear.has(parent);
      if (inherited || getComputedStyle(element).opacity === "0") {
        clear.add(element);
        // SAFETY: Playwright assigns this ref while taking the snapshot in its isolated world.
        const ref = (element as Element & { _ariaRef?: { ref: string } })._ariaRef?.ref;
        if (ref !== undefined && shown.has(ref)) found.push(ref);
      }
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return found;
}
