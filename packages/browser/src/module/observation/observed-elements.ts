/**
 * The elements behind the refs of an observation, kept inside the page so any one of them can be
 * fetched later without a handle held for all of them.
 *
 * Playwright resolves `aria-ref=` against the latest snapshot only, and every snapshot gives an
 * element whose name changed a new ref, so a ref could not be resolved once the page had been
 * read again (as checking another target does). Reading `_ariaRef` off the page's elements right
 * after the observation snapshot takes one round trip however many refs there are, and a ref is
 * fetched with another, so a use costs the same on a page of thousands of refs as on a page of ten.
 */
import type { ElementHandle, Frame, Page } from "patchright";

type Store = Map<string, Element>;

declare global {
  // The page-side record of the elements an observation named, kept by `keepObservedElements`.
  var __quietObservedElements: Store | undefined;
}

/**
 * Records every element the latest snapshot gave a ref, in each frame of the page. Run straight
 * after the snapshot, before anything else reads the page's accessibility tree. Elements recorded
 * by earlier observations of the document stay while they are on the page.
 */
export async function keepObservedElements(page: Page) {
  await Promise.all(page.frames().map((frame) => keepInFrame(frame).catch(() => {})));
}

/**
 * Walks the frame's elements, open shadow roots included, in one script call. Playwright's `*`
 * locator did not answer in 30 seconds on Public Storage's 19,000-element results page, so the
 * observation never finished and held the tab: every later call on it timed out (live comparison
 * 2026-11-22T12-43-35.908Z, task 2fc51dd3). Sent as source: esbuild's keepNames wraps named
 * functions in `__name`, which the page does not define.
 */
function keepInFrame(frame: Frame) {
  const program = `(() => { const __name = (f) => f; return (${recordRefs})(); })()`;
  // Playwright keeps each element's snapshot ref on the element in its isolated world, where
  // patchright evaluates when asked to: the main world cannot see them.
  return frame.evaluate(program, undefined, undefined, true);
}

/** Runs in the page: records every element carrying a snapshot ref, across open shadow roots. */
function recordRefs() {
  const store: Store = (globalThis.__quietObservedElements ??= new Map());
  for (const [ref, element] of store) if (!element.isConnected) store.delete(ref);
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll("*")) {
      // SAFETY: Playwright's injected script stores `_ariaRef` on every element it names; an
      // element without one is not recorded.
      const ref = (element as { _ariaRef?: { ref?: string } })._ariaRef?.ref;
      if (ref) store.set(ref, element);
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
}

/** The element an observation gave the ref, or null when it is not recorded or has left the page. */
export async function observedElement(page: Page, ref: string): Promise<ElementHandle | null> {
  // A ref is recorded by the frame that named it, which its prefix does not reliably say.
  const found = await Promise.all(
    page.frames().map(async (frame) => {
      const handle = await frame
        .locator(":root")
        .evaluateHandle((_root, wanted) => {
          const element = globalThis.__quietObservedElements?.get(wanted);
          return element?.isConnected ? element : null;
        }, ref)
        .catch(() => null);
      const element = handle?.asElement() ?? null;
      if (!element) await handle?.dispose().catch(() => {});
      return element;
    }),
  );
  const [element, ...extra] = found.filter((candidate) => candidate !== null);
  for (const other of extra) await other.dispose().catch(() => {});
  return element ?? null;
}
