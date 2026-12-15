import type { Dialog, ElementHandle, Frame, Locator, Page } from "patchright";
import { BrowserFailure } from "./task";

/**
 * Which document a page (or one frame of it) holds: its time origin, which only a new document
 * changes.
 * Unknown when the page cannot answer within `timeoutMs`, or when a dialog holds its scripts. A
 * busy page answers late but still holds the same document, so the wait is the page's whole
 * operation timeout rather than a shorter one that would mistake slowness for a new document.
 */
export async function documentOf(target: Page | Frame, timeoutMs: number) {
  const page = "page" in target ? target.page() : target;
  const unanswered = Promise.withResolvers<undefined>();
  const giveUp = () => unanswered.resolve(undefined);
  const timer = setTimeout(giveUp, timeoutMs);
  // An alert is accepted at once for the agent, so it holds the scripts only for a moment.
  const dialogOpened = (dialog: Dialog) => {
    if (dialog.type() !== "alert") giveUp();
  };
  page.on("dialog", dialogOpened);
  const origin = target.evaluate(() => performance.timeOrigin).catch(() => undefined);
  return await Promise.race([origin, unanswered.promise]).finally(() => {
    clearTimeout(timer);
    page.off("dialog", dialogOpened);
  });
}

/** The value formats of date and time fields, which Chromium refuses any other way. */
const FIELD_FORMATS = {
  date: { pattern: /^\d{4}-\d{2}-\d{2}$/, format: "YYYY-MM-DD, such as 1987-06-15" },
  time: { pattern: /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/, format: "HH:MM, such as 09:30" },
  "datetime-local": {
    pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/,
    format: "YYYY-MM-DDTHH:MM, such as 1987-06-15T09:30",
  },
  month: { pattern: /^\d{4}-\d{2}$/, format: "YYYY-MM, such as 1992-02" },
  week: { pattern: /^\d{4}-W\d{2}$/, format: "YYYY-Www, such as 1992-W06" },
} satisfies Record<string, { pattern: RegExp; format: string }>;

/**
 * Refuses a value a date or time field cannot take before anything is typed, so the action fails
 * with the format to use instead of coming back as an effect to go and check.
 */
export async function checkFieldFormat(target: ElementHandle, text: string) {
  const type = await target
    .evaluate((element) => (element instanceof HTMLInputElement ? element.type : ""))
    .catch(() => "");
  const field = Object.entries(FIELD_FORMATS).find(([name]) => name === type)?.[1];
  if (field && text !== "" && !field.pattern.test(text))
    throw new BrowserFailure(`This is a ${type} field: fill it as ${field.format}.`);
}

/**
 * The username field of a sign-in form without a site procedure: a field the page marks as a
 * username or an email, or else the single visible text field in the password's own form. Any
 * other count makes the caller hand the sign-in to the owner.
 */
export async function findUsernameField(page: Page, password: Locator) {
  const marked = page.locator('input[autocomplete="username"]:visible,input[type="email"]:visible');
  if ((await marked.count()) > 0 || (await password.count()) !== 1) return marked;
  return password
    .locator("xpath=ancestor::form[1]")
    .locator('input[type="text"]:visible,input:not([type]):visible');
}
