import type { BrowserAction } from "@quietlabs/browser-contract";
import type { ElementHandle, Locator, Page } from "patchright";
import { ActionRefused } from "./form-actions";

/** How long a page must be still, its text and its network, before a wait for text ends early. */
const STILL_MILLISECONDS = 5_000;
const STILL_CHECK_MILLISECONDS = 500;

/**
 * Whether a person sees the element: Playwright's visibility, which ignores opacity, and no
 * ancestor drawn fully transparent, as Google Flights keeps its "Loading results" once loaded.
 */
async function shown(node: Locator) {
  if (!(await node.isVisible())) return false;
  return node
    .evaluate((element) => {
      for (let at: Element | null = element; at; at = at.parentElement)
        if (getComputedStyle(at).opacity === "0") return false;
      return true;
    })
    .catch(() => false);
}

/** Each text shown in some frame of the page, including frames attached during the wait. */
async function shownTexts(page: Page, texts: string[]) {
  const frames = page.frames().filter((frame) => !frame.isDetached());
  return Promise.all(
    texts.map(async (text) => {
      const found = await Promise.all(
        frames.map(async (frame) => {
          const matches = await frame
            .getByText(text, { exact: false })
            .all()
            .catch(() => []);
          return (await Promise.all(matches.map((node) => shown(node)))).some(Boolean);
        }),
      );
      return found.some(Boolean);
    }),
  );
}

/**
 * Waits for one condition of a wait action. What it found, for the result to say, when the wait
 * was for one of several texts.
 */
export async function waitForCondition(
  page: Page,
  action: Extract<BrowserAction, { type: "wait" }>,
  target: ElementHandle | undefined,
  timeout: number,
  guard: () => void,
  settled: (timeout: number) => Promise<boolean>,
  /** How long the page's network has been quiet, in milliseconds; 0 while a request is pending. */
  networkQuiet: () => number = () => 0,
) {
  if (
    [action.text !== undefined, action.url !== undefined, !!target, !!action.settle].filter(Boolean)
      .length !== 1 ||
    (action.gone !== undefined && !action.text) ||
    (action.state !== undefined && !target) ||
    (target && !action.state) ||
    (action.urlRegex !== undefined && !action.url)
  )
    throw new ActionRefused(
      "Choose one wait: text (optional gone), url (optional urlRegex), target and state, or settle:true.",
    );
  const texts = action.text === undefined ? [] : [action.text].flat();
  const several = texts.length > 1;
  const quoted = texts.map((text) => `"${text}"`).join(" or ");
  const missing = several
    ? `None of the texts ${quoted} appeared`
    : `Text ${quoted} did not appear`;
  const shownStill = several ? `Some of the texts ${quoted}` : `Text ${quoted}`;
  const limit = action.timeoutMs ?? timeout;
  let url: RegExp | undefined;
  if (action.url) {
    try {
      url = action.urlRegex
        ? new RegExp(action.url)
        : new RegExp(
            `^${action.url
              .split(/(\*\*|\*)/)
              .map((part) =>
                part === "**"
                  ? ".*"
                  : part === "*"
                    ? "[^/]*"
                    : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
              )
              .join("")}$`,
          );
    } catch {
      throw new ActionRefused("Invalid URL regular expression.");
    }
  }
  const deadline = performance.now() + limit;
  // A wait for text ends early once the page has stopped changing with the text still missing,
  // or still shown: models wait for headings they guess, and for loading text a page keeps after
  // loading (Google Flights' "Loading results"), and a still page will not change either.
  let still = { length: -1, since: performance.now(), checked: 0 };
  const stopped = async () => {
    if (!action.text) return false;
    const now = performance.now();
    if (now - still.checked < STILL_CHECK_MILLISECONDS) return false;
    const length = await page.evaluate(() => document.body?.innerText.length ?? 0).catch(() => -1);
    if (length !== still.length) still = { length, since: now, checked: now };
    else still.checked = now;
    return (
      length >= 0 && now - still.since >= STILL_MILLISECONDS && networkQuiet() >= STILL_MILLISECONDS
    );
  };
  do {
    guard();
    if (action.settle) {
      if (await settled(limit)) return;
      break;
    }
    if (url?.test(page.url())) return;
    if (texts.length) {
      const visible = await shownTexts(page, texts);
      if (action.gone ? !visible.some(Boolean) : visible.some(Boolean))
        return several && !action.gone
          ? `Text "${texts[visible.indexOf(true)]}" appeared.`
          : undefined;
    }
    if (target) {
      const ready =
        action.state === "visible"
          ? await target.isVisible()
          : action.state === "hidden"
            ? !(await target.isVisible())
            : action.state === "enabled"
              ? await target.isEnabled()
              : await target.isChecked();
      if (ready) return;
    }
    if (await stopped())
      throw new ActionRefused(
        `${action.gone ? `${shownStill} ${several ? "are" : "is"} still shown` : missing}, and the page has not changed for ${STILL_MILLISECONDS / 1000} s. Read the page: what it shows now is probably all it will show.`,
      );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(50, Math.max(0, deadline - performance.now()))),
    );
  } while (performance.now() < deadline);
  const seconds = `${limit / 1000} s`;
  const missed = texts.length
    ? action.gone
      ? `${shownStill} ${several ? "were" : "was"} still visible after ${seconds}.`
      : `${missing} within ${seconds}.`
    : action.url
      ? `The URL did not match "${action.url}" within ${seconds}; it is ${page.url()}.`
      : action.settle
        ? `The page did not settle within ${seconds}.`
        : `The target did not become ${action.state} within ${seconds}.`;
  throw new ActionRefused(`${missed} Check the page or try a different condition.`);
}
