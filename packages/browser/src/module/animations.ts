/**
 * Waiting out the short animations an action starts. A dialog or menu often closes or opens on a
 * CSS transition with no request in between: Google Flights' date picker runs transitions for
 * about 350 ms after Done is clicked, then hides. A page read before they end shows the dialog as
 * if it were still open, and the next step acts on a control that is gone.
 */
import type { Page } from "patchright";
import { evaluateIsolated } from "./observation/isolated";
import { bounded } from "./late-change";

/** The longest an action's result waits for its animations, beyond the network going quiet. */
export const ANIMATION_MILLISECONDS = 500;

/** Waits until the page runs no animation that ends within `ANIMATION_MILLISECONDS`. */
export async function animationsEnd(page: Page) {
  await bounded(
    evaluateIsolated(page.mainFrame(), untilAnimationsEnd, ANIMATION_MILLISECONDS),
    ANIMATION_MILLISECONDS + 500,
  );
}

/**
 * Runs in the page. An endless animation, such as a spinner, or one that outlasts the wait, such
 * as a carousel's, is never waited for; one that ends within it is, and so is one it starts next.
 */
function untilAnimationsEnd(milliseconds: number) {
  const deadline = performance.now() + milliseconds;
  const ending = () =>
    document.getAnimations().some((animation) => {
      if (animation.playState !== "running") return false;
      const timing = animation.effect?.getComputedTiming();
      const end = Number(timing?.endTime);
      const now = Number(animation.currentTime);
      return Number.isFinite(end) && Number.isFinite(now) && end - now <= milliseconds;
    });
  return new Promise<void>((resolve) => {
    const check = () => {
      if (!ending() || performance.now() >= deadline) return resolve();
      setTimeout(check, 20);
    };
    check();
  });
}
