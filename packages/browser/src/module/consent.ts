/**
 * Google's cookie consent page, which stands between a first visit to a Google site from the EU
 * and the site itself (`consent.google.com/m?continue=...`). It asks nothing the task is about,
 * yet passing it cost the agent a model turn and a click on every run of Google Flights. The
 * browser declines it, sharing the least: the "Reject all" form, found by what it posts
 * (`set_eom=true`) rather than by its words, or on the variant without that form the button
 * named "Reject all".
 */
import type { BrowserContext, Page } from "patchright";
import { clickElement, type Guard } from "./human-input";

const CONSENT_HOST = "consent.google.com";
const REJECT_ALL = `form[action="https://${CONSENT_HOST}/save"]:has(input[name="set_eom"][value="true"]) button`;
/** How long the page is given to show its form, and then to load the site it continues to. */
const CONSENT_MILLISECONDS = 10_000;

/** Whether `page` showed Google's consent page and went on to the site after declining it. */
export async function declineGoogleConsent(
  page: Page,
  human: boolean,
  guard: Guard,
  signal?: AbortSignal,
) {
  if (!onConsentPage(page)) return false;
  // Its /m page posts a form; its /c/o page draws plain buttons, named in the language the
  // browser asks for, which is English.
  const reject = page
    .locator(REJECT_ALL)
    .or(page.getByRole("button", { name: "Reject all", exact: true }))
    .first();
  const button = await reject
    .waitFor({ state: "visible", timeout: CONSENT_MILLISECONDS })
    .then(() => reject.elementHandle())
    .catch(() => null);
  if (!button) return false;
  try {
    guard();
    if (human) await clickElement(page, button, guard, signal);
    else await button.click({ noWaitAfter: true });
    await page.waitForURL((url) => url.hostname !== CONSENT_HOST, {
      waitUntil: "commit",
      timeout: CONSENT_MILLISECONDS,
    });
    return true;
  } catch {
    return !onConsentPage(page);
  } finally {
    await button.dispose().catch(() => {});
  }
}

function onConsentPage(page: Page) {
  try {
    return new URL(page.url()).hostname === CONSENT_HOST;
  } catch {
    return false;
  }
}

/** A Google site's cookie domain: `.google.com` for `www.google.com`, `.google.co.uk` and so on. */
function googleDomain(url: string) {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  const at = host.search(/(?:^|\.)google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/u);
  return at === -1 ? undefined : `.${host.slice(host.indexOf("google", at))}`;
}

/**
 * Before a Google site opens, declines its cookie consent the way its consent page records a
 * decline (`SOCS=CAI`), so the page is never shown: that saved its load and a click, about 1.5 s
 * a run. A browser that already holds a choice for the site keeps it; the page, should Google
 * show it anyway, is still declined on the way (`declineGoogleConsent`).
 */
export async function presetGoogleConsent(context: BrowserContext, url: string) {
  const domain = googleDomain(url);
  if (!domain) return;
  const held = await context.cookies(`https://www${domain}/`).catch(() => []);
  if (held.some((cookie) => cookie.name === "SOCS")) return;
  await context
    .addCookies([{ name: "SOCS", value: "CAI", domain, path: "/", secure: true, sameSite: "Lax" }])
    .catch(() => {});
}
