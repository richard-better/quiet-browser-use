/**
 * Whether a page changes what it shows a moment after an action looked like it changed nothing.
 * The page's text stands for what it shows: a menu or dialog that opens or closes changes it, and
 * a button's ripple or hover style does not.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "patchright";
import { evaluateIsolated } from "./observation/isolated";

/** How long after a result that shows no change the page's text is watched. */
export const LATE_CHANGE_MILLISECONDS = 600;

/**
 * How long a read of the page may take. A native dialog holds the page's scripts until it is
 * answered, and one can open while the page is watched, so no read waits on the page unbounded.
 */
const READ_MILLISECONDS = 1_000;

/** `promise`'s value, or undefined once `milliseconds` pass or it fails. */
export async function bounded<T>(promise: Promise<T>, milliseconds: number) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      sleep(milliseconds, undefined, { signal: timer.signal }).catch(() => undefined),
    ]);
  } finally {
    timer.abort();
  }
}

/** A short fingerprint of the text the page shows, its length and a hash, or undefined. */
export async function textSignature(page: Page) {
  const signature = await bounded(
    evaluateIsolated(page.mainFrame(), signatureOf, null),
    READ_MILLISECONDS,
  );
  return typeof signature === "string" ? signature : undefined;
}

/** Whether the page's text changes from `before` within `LATE_CHANGE_MILLISECONDS`. */
export async function changesLater(page: Page, before: string) {
  const changed = await bounded(
    evaluateIsolated(page.mainFrame(), textChangeWithin, {
      before,
      milliseconds: LATE_CHANGE_MILLISECONDS,
    }),
    LATE_CHANGE_MILLISECONDS + READ_MILLISECONDS,
  );
  return changed === true;
}

/** Runs in the page. */
function signatureOf() {
  const text = document.body?.innerText ?? "";
  let hash = 0;
  for (let at = 0; at < text.length; at++) hash = (Math.imul(hash, 31) + text.charCodeAt(at)) | 0;
  return `${text.length}:${hash}`;
}

/**
 * Runs in the page: whether its text's fingerprint differs from `before` within `milliseconds`.
 * Carries its own copy of the fingerprint, as a script sent to the page is one function's source.
 */
function textChangeWithin(input: { before: string; milliseconds: number }) {
  const signature = () => {
    const text = document.body?.innerText ?? "";
    let hash = 0;
    for (let at = 0; at < text.length; at++) hash = (Math.imul(hash, 31) + text.charCodeAt(at)) | 0;
    return `${text.length}:${hash}`;
  };
  const deadline = performance.now() + input.milliseconds;
  return new Promise<boolean>((resolve) => {
    const check = () => {
      if (signature() !== input.before) return resolve(true);
      if (performance.now() >= deadline) return resolve(false);
      setTimeout(check, 50);
    };
    check();
  });
}
