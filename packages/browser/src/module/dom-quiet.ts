/**
 * Waiting for the page to stop drawing after its network goes quiet. A results list rendered in
 * chunks after its fetch, or a React transition that commits a frame later, lands after the last
 * response, so a page read when the network goes quiet can show it half drawn. The page counts as
 * drawn once no node has been added, removed or had its text changed for `DOM_QUIET_MILLISECONDS`.
 * Attribute changes are not watched: a spinner that rewrites its class or style every frame would
 * otherwise hold every action to its cap.
 *
 * The watcher lives in Playwright's isolated world, so the page's own scripts cannot see it.
 */
import type { Page } from "patchright";
import { evaluateIsolated } from "./observation/isolated";
import { bounded } from "./late-change";

/** How long the page's nodes and text must stay unchanged for it to count as drawn. */
export const DOM_QUIET_MILLISECONDS = 80;

/**
 * Starts watching the page's nodes before an action, so a change the action makes at once is
 * counted towards the quiet window that follows it.
 */
export async function watchDom(page: Page) {
  await bounded(
    evaluateIsolated(page.mainFrame(), untilDomQuiet, { quiet: 0, milliseconds: 0 }),
    500,
  );
}

/**
 * Waits until no node has changed for `DOM_QUIET_MILLISECONDS`, at most `milliseconds`.
 * Whether it went quiet; false also when the page could not be asked, as under a native dialog.
 */
export async function domQuiet(page: Page, milliseconds: number) {
  if (milliseconds <= 0) return false;
  const quiet = await bounded(
    evaluateIsolated(page.mainFrame(), untilDomQuiet, {
      quiet: DOM_QUIET_MILLISECONDS,
      milliseconds,
    }),
    milliseconds + 500,
  );
  return quiet === true;
}

/**
 * Runs in the page's isolated world, where its state survives between calls for the document's
 * life. Same-origin frames are watched as part of the page, including ones attached since the
 * last call; a frame seen for the first time is itself a change. Scripts, styles and other
 * elements in the head that trackers inject show nothing, so they are not changes.
 */
function untilDomQuiet(input: { quiet: number; milliseconds: number }) {
  type Watch = { last: number; documents: WeakSet<Document> };
  const scope = globalThis as typeof globalThis & { __quietDomWatch?: Watch };
  const first = !scope.__quietDomWatch;
  const state: Watch = (scope.__quietDomWatch ??= {
    last: Number.NEGATIVE_INFINITY,
    documents: new WeakSet(),
  });
  const silent = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);
  const shows = (nodes: NodeList) =>
    [...nodes].some((node) => !(node instanceof Element) || !silent.has(node.tagName));
  const watch = (target: Document, counted: boolean) => {
    if (state.documents.has(target)) return;
    state.documents.add(target);
    if (counted) state.last = performance.now();
    new MutationObserver((records) => {
      for (const record of records) {
        if (target.head?.contains(record.target)) continue;
        if (record.type === "childList" && !shows(record.addedNodes) && !shows(record.removedNodes))
          continue;
        state.last = performance.now();
        return;
      }
    }).observe(target, { childList: true, characterData: true, subtree: true });
  };
  const scan = (view: Window, counted: boolean) => {
    for (let at = 0; at < view.frames.length; at++) {
      try {
        const frame = view.frames[at]!;
        watch(frame.document, counted);
        scan(frame, counted);
      } catch {
        // A cross-origin frame cannot be watched from here.
      }
    }
  };
  watch(document, false);
  scan(window, !first);
  const deadline = performance.now() + input.milliseconds;
  return new Promise<boolean>((resolve) => {
    const check = () => {
      scan(window, true);
      const now = performance.now();
      const idle = now - state.last;
      if (idle >= input.quiet) return resolve(true);
      if (now >= deadline) return resolve(false);
      setTimeout(check, Math.min(Math.max(10, input.quiet - idle), deadline - now));
    };
    check();
  });
}
