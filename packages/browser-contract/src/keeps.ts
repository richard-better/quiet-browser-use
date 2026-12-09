/**
 * Whether a step plainly keeps nothing on the site, judged by the element it acts on. The agent
 * skips its check of such a step for a public helper, and the browser holds a batch step sent
 * without a check to it once the step's named element is found.
 */
/**
 * Controls whose click changes only what the page shows or what a form holds: following a link,
 * switching a tab, or picking an option. Submitting is a button's or Enter's job.
 */
const VIEW_ROLES = new Set([
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
  "radio",
  "checkbox",
  "switch",
  "combobox",
  "searchbox",
  "textbox",
  "spinbutton",
  "slider",
]);

/**
 * Labels of controls that commit something: buying, booking, sending, signing up or in, posting,
 * deleting. English and Hungarian, the languages of the sites the owner uses most.
 */
const COMMITS =
  /\b(buy|order|checkout|check out|pay|purchase|book|reserve|rent|subscribe|sign ?up|register|log ?in|sign ?in|submit|send|post|publish|confirm|delete|remove|cancel|donate|apply|vote|rate|review|comment|share|follow|join|save|upload|add to)\b|kosár|vásárl|megrendel|rendel|fizet|foglal|küld|regisztr|feliratkoz|bejelentkez|belép|törl|jelentkez|vásárol|lefoglal/iu;

/**
 * Labels of cookie and consent banner controls. A consent choice is stored on the visitor's own
 * browser and commits nothing on the site, even when its label says "Save settings".
 */
const CONSENT =
  /\b(cookies?|consent|gdpr|tracking)\b|\b(save|confirm|apply|accept)\b[\w ]{0,20}\b(settings|preferences|choices|selection)\b|süti/iu;

/**
 * Fields a search goes into, judged by role or by name: what to find, where, and when, as a
 * travel search's departure date (Enter there took a check of its own on every Google Flights
 * run, about 1.5 s).
 */
const SEARCH_FIELD =
  /search|find|query|keyword|where|destination|location|\b(?:when|dates?|depart(?:ure|ing)?|returning|arrival|check[- ]?in|check[- ]?out)\b|keres|hol|úti ?cél|indulás|érkezés|dátum/iu;

/**
 * Whether `action` plainly keeps nothing on the site: filling a field without submitting it,
 * choosing an option, running a search, or clicking one of the {@link VIEW_ROLES} controls or a
 * button whose label commits nothing ("Search", "Show more", "Next", "Accept cookies"). Only a
 * public helper, which holds nothing of the owner's, skips the step check on this.
 */
export function keepsNothing(
  action: { type: string; submit?: boolean },
  element?: { role: string; name: string },
) {
  switch (action.type) {
    case "type":
      return (
        !action.submit ||
        (element !== undefined &&
          (element.role === "searchbox" ||
            ((element.role === "combobox" || element.role === "textbox") &&
              SEARCH_FIELD.test(element.name))))
      );
    case "select":
    case "check":
      return true;
    case "click":
      return (
        element !== undefined &&
        (VIEW_ROLES.has(element.role) ||
          (element.name.trim() !== "" &&
            (CONSENT.test(element.name) || !COMMITS.test(element.name))))
      );
    default:
      return false;
  }
}
