/**
 * Google's cookie consent page, which stands between a first visit to a Google site from the EU
 * and the site itself (`consent.google.com/m?continue=...`). It asks nothing the task is about,
 * yet passing it cost the agent a model turn and a click on every run of Google Flights. The
 * browser declines it, sharing the least: the "Reject all" form, found by what it posts
 * (`set_eom=true`) rather than by its words, or on the variant without that form the button
 * named "Reject all".
 */
import type { Page } from "patchright";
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
