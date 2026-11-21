import type { Frame, Page } from "patchright";
import { z } from "zod";

/** The element under a point, as the page's last snapshot named it. */
export type PointElement = { ref: string; role: string; name: string };

const pointElementSchema = z.object({ ref: z.string(), role: z.string(), name: z.string() });
const answerSchema = z.union([pointElementSchema, z.object({ frame: z.literal(true) }), z.null()]);

/**
 * The element a click at (`x`, `y`) in CSS viewport pixels would land on: the nearest element
 * there the last snapshot gave a ref, inside frames too. None when nothing there has one, such
 * as a page not observed since it loaded.
 */
export async function elementAtPoint(
  page: Page,
  x: number,
  y: number,
): Promise<PointElement | undefined> {
  let frame: Frame = page.mainFrame();
  let point = { x, y };
  // A frame inside a frame inside a page is as deep as a click target goes in practice.
  for (let depth = 0; depth < 4; depth++) {
    // Sent as source: esbuild's keepNames, which tsx uses, wraps named functions in `__name`,
    // which the page does not define.
    const program = `(() => { const __name = (f) => f; return (${shownElementAt})(${JSON.stringify(point)}); })()`;
    let answer: z.infer<typeof answerSchema>;
    try {
      // Playwright keeps each element's snapshot ref on the element in its isolated world, where
      // patchright evaluates when asked to: the main world cannot see them.
      answer = answerSchema.parse(await frame.evaluate(program, undefined, undefined, true));
    } catch {
      return undefined;
    }
    if (answer === null) return undefined;
    if (!("frame" in answer)) return answer;
    const inner = await frameAt(frame, point);
    if (!inner) return undefined;
    frame = inner.frame;
    point = { x: point.x - inner.x, y: point.y - inner.y };
  }
  return undefined;
}

/** The child frame of `frame` whose element covers `point`, and where its content starts. */
async function frameAt(frame: Frame, point: { x: number; y: number }) {
  for (const child of frame.childFrames()) {
    const element = await child.frameElement().catch(() => undefined);
    if (!element) continue;
    try {
      const box = await element.evaluate((node: Element) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          left: rect.left + node.clientLeft + parseFloat(style.paddingLeft),
          top: rect.top + node.clientTop + parseFloat(style.paddingTop),
          right: rect.right,
          bottom: rect.bottom,
        };
      });
      if (point.x >= box.left && point.x < box.right && point.y >= box.top && point.y < box.bottom)
        return { frame: child, x: box.left, y: box.top };
    } catch {
      // A frame that navigated away while being measured is not the one under the point.
    } finally {
      void element.dispose().catch(() => {});
    }
  }
  return undefined;
}

/**
 * Runs in the page: the nearest element under the point the snapshot gave a ref, across shadow
 * roots, or `{ frame: true }` when the point is on a frame, whose own page answers. None when a
 * control the snapshot left out lies between, since the click is that control's and not the
 * named element's: a button with no ref inside a link "Next" must not be called the link.
 */
function shownElementAt(point: { x: number; y: number }) {
  let hit: Element | null = document.elementFromPoint(point.x, point.y);
  // A shadow root hides its content from the document's hit test; each root answers for its own.
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return null;
  if (hit instanceof HTMLIFrameElement || hit instanceof HTMLFrameElement) return { frame: true };
  const control = (element: Element) =>
    element.matches(
      'a[href],button,input,select,textarea,summary,label,[onclick],[onmousedown],[onpointerdown],[role],[tabindex],[contenteditable]:not([contenteditable="false"])',
    );
  let current: Node | null = hit;
  while (current) {
    if (current instanceof Element) {
      // SAFETY: Playwright's snapshot sets `_ariaRef` to `{ role, name, ref }` on each element it
      // gives a ref; an element it never read has none.
      const aria = (current as Element & { _ariaRef?: { role: string; name: string; ref: string } })
        ._ariaRef;
      if (aria) return { ref: aria.ref, role: aria.role, name: aria.name };
      if (control(current)) return null;
    }
    current = current instanceof ShadowRoot ? current.host : current.parentNode;
  }
  return null;
}
