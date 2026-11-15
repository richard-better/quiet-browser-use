/**
 * The model-free check of a task's start page: one load in a fresh headless Chromium, the same
 * pinned binary every arm uses, with no agent and no model. It says whether the site answered
 * and whether it put up a bot check, before any arm spends a call on it.
 */
import { chromium, type Browser } from "patchright";
import { challengeOf, isErrorPage, type PageLook, type Preflight } from "./blocking";

/** How long a challenge page gets to show itself after the document loads. */
const SETTLE_MS = 3_000;
const LOAD_TIMEOUT_MS = 30_000;

/** Loads `url` in a fresh context of `browser`, or of a browser launched for this one check. */
export async function preflight(url: string, browser?: Browser): Promise<Preflight> {
  // Patchright adds --use-mock-keychain itself, so the owner's keychain is never asked.
  const owned = browser ? undefined : await chromium.launch({ headless: true });
  const context = await (browser ?? owned!).newContext();
  try {
    const page = await context.newPage();
    let status: number | undefined;
    try {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: LOAD_TIMEOUT_MS,
      });
      status = response?.status();
    } catch (error) {
      return { reachable: false, error: error instanceof Error ? error.message : String(error) };
    }
    await page.waitForTimeout(SETTLE_MS);
    const look: PageLook = {
      url: page.url(),
      title: await page.title().catch(() => ""),
      text: await page
        .evaluate(() => document.body?.innerText.slice(0, 3_000) ?? "")
        .catch(() => ""),
      ...(status === undefined ? {} : { status }),
    };
    const challenge = challengeOf(look);
    return {
      reachable: !isErrorPage(look),
      ...(challenge ? { challenge } : {}),
      look: { ...look, text: look.text?.slice(0, 500) },
    };
  } finally {
    await context.close().catch(() => {});
    await owned?.close();
  }
}
