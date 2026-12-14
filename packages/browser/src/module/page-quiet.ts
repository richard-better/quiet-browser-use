/**
 * Waiting for the page to stop drawing and scrolling after its network goes quiet.
 *
 * A results list rendered in chunks after its fetch, or a React transition that commits a frame
 * later, lands after the last response, so a page read when the network goes quiet can show it
 * half drawn. The page counts as drawn once no node has been added, removed or had its text
 * changed for `DOM_QUIET_MILLISECONDS`. Attribute changes are not watched: a spinner that rewrites
 * its class or style every frame would otherwise hold every action to its cap.
 *
 * Smooth scrolling and scrolling a script drives are not animations `document.getAnimations()`
 * lists, so a page read mid-scroll places elements where they will not stay. The page counts as
 * still once every scroller that moved has been still for `SCROLL_QUIET_MILLISECONDS`, or for
 * `SCROLL_ENDED_MILLISECONDS` after a `scrollend`: Chromium fires one after each instant scroll,
 * so a script that scrolls a step every frame fires one every frame too.
 *
 * The watchers live in Playwright's isolated world, so the page's own scripts cannot see them.
 */
import type { Page } from "patchright";
import { evaluateIsolated } from "./observation/isolated";
import { bounded } from "./late-change";

/** How long the page's nodes and text must stay unchanged for it to count as drawn. */
export const DOM_QUIET_MILLISECONDS = 80;
/** How long a scroller must stay still, without a `scrollend`, for it to count as stopped. */
export const SCROLL_QUIET_MILLISECONDS = 150;
/** How long a scroller must stay still after a `scrollend`: about two frames. */
export const SCROLL_ENDED_MILLISECONDS = 40;
/** The most an action's result waits for the page to stop scrolling. */
export const SCROLL_MAX_MILLISECONDS = 1_000;

/**
 * Starts watching the page before an action, so a change the action makes at once is counted
 * towards the quiet window that follows it, and a scroller already moving, such as a ticker, is
 * not taken for the action's effect.
 */
export async function watchPage(page: Page) {
  await bounded(
    evaluateIsolated(page.mainFrame(), untilPageQuiet, {
      quiet: 0,
      scrollQuiet: SCROLL_QUIET_MILLISECONDS,
      scrollEnded: SCROLL_ENDED_MILLISECONDS,
      drawMilliseconds: 0,
      scrollMilliseconds: 0,
      beforeInput: true,
    }),
    500,
  );
}

/**
 * Waits until no node has changed for `DOM_QUIET_MILLISECONDS`, at most `drawMilliseconds`, and
 * no scroller the action moved still moves, at most `SCROLL_MAX_MILLISECONDS`. Whether the page
 * was still scrolling when that ran out; false also when the page could not be asked, as under a
 * native dialog.
 */
export async function pageQuiet(page: Page, drawMilliseconds: number) {
  const result = await bounded(
    evaluateIsolated(page.mainFrame(), untilPageQuiet, {
      quiet: DOM_QUIET_MILLISECONDS,
      scrollQuiet: SCROLL_QUIET_MILLISECONDS,
      scrollEnded: SCROLL_ENDED_MILLISECONDS,
      drawMilliseconds: Math.max(0, drawMilliseconds),
      scrollMilliseconds: SCROLL_MAX_MILLISECONDS,
      beforeInput: false,
    }),
    Math.max(drawMilliseconds, SCROLL_MAX_MILLISECONDS) + 500,
  );
  return { scrolling: result === "scrolling" };
}

/**
 * Runs in the page's isolated world, where its state survives between calls for the document's
 * life. Same-origin frames are watched as part of the page, including ones attached since the
 * last call; a frame seen for the first time is itself a change. Scripts, styles and other
 * elements in the head that trackers inject show nothing, so they are not changes.
 */
function untilPageQuiet(input: {
  quiet: number;
  scrollQuiet: number;
  scrollEnded: number;
  drawMilliseconds: number;
  scrollMilliseconds: number;
  beforeInput: boolean;
}) {
  type Scroll = { last: number; ended: boolean };
  type Watch = {
    last: number;
    documents: WeakSet<Document>;
    scrolls: Map<EventTarget, Scroll>;
    moving: WeakSet<EventTarget>;
  };
  const scope = globalThis as typeof globalThis & { __quietPageWatch?: Watch };
  const first = !scope.__quietPageWatch;
  const state: Watch = (scope.__quietPageWatch ??= {
    last: Number.NEGATIVE_INFINITY,
    documents: new WeakSet(),
    scrolls: new Map(),
    moving: new WeakSet(),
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
    const options = { capture: true, passive: true };
    target.addEventListener(
      "scroll",
      (event) => state.scrolls.set(event.target!, { last: performance.now(), ended: false }),
      options,
    );
    target.addEventListener(
      "scrollend",
      (event) => {
        const scroll = state.scrolls.get(event.target!);
        if (scroll) scroll.ended = true;
      },
      options,
    );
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
  const stopped = (target: EventTarget, scroll: Scroll, now: number) =>
    now - scroll.last >= (scroll.ended ? input.scrollEnded : input.scrollQuiet) ||
    (target instanceof Node && target.nodeType !== Node.DOCUMENT_NODE && !target.isConnected);
  if (input.beforeInput) {
    const now = performance.now();
    for (const [target, scroll] of state.scrolls)
      if (stopped(target, scroll, now)) state.moving.delete(target);
      else state.moving.add(target);
    state.scrolls.clear();
    return "watching";
  }
  const started = performance.now();
  return new Promise<"quiet" | "drawing" | "scrolling">((resolve) => {
    const check = () => {
      scan(window, true);
      const now = performance.now();
      const idle = now - state.last;
      const drawn = idle >= input.quiet || now - started >= input.drawMilliseconds;
      let scrolled = true;
      for (const [target, scroll] of state.scrolls)
        if (!state.moving.has(target) && !stopped(target, scroll, now)) scrolled = false;
      if (drawn && scrolled) return resolve(idle >= input.quiet ? "quiet" : "drawing");
      if (!scrolled && now - started >= input.scrollMilliseconds) return resolve("scrolling");
      setTimeout(check, drawn ? 20 : Math.max(10, Math.min(input.quiet - idle, 20)));
    };
    check();
  });
}
