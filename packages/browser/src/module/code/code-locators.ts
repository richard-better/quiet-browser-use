import type { FrameLocator, Locator, Page } from "patchright";
import { z } from "zod";

/** The longest single `page.waitForTimeout`; the run's 60-second budget bounds them together. */
export const MAX_WAIT_MS = 10_000;
const text = z.string().max(100_000);
const query = z.string().min(1).max(2000);
const options = { exact: z.boolean().optional() };
const role = z.enum([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "directory",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "meter",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem",
]);
const selector = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("role"), role, name: text.optional(), ...options }).strict(),
  z.object({ kind: z.literal("label"), text: query, ...options }).strict(),
  z.object({ kind: z.literal("text"), text: query, ...options }).strict(),
  z.object({ kind: z.literal("selector"), selector: query }).strict(),
  z.object({ kind: z.literal("frame"), selector: query }).strict(),
]);
const selectors = z
  .array(selector)
  .min(1)
  .max(8)
  .refine((steps) => steps.at(-1)?.kind !== "frame", "A frame must be followed by a locator.");
export const codeLocatorSchema = z.discriminatedUnion("method", [
  z.object({ method: z.enum(["count", "textContent", "allTextContents"]), selectors }).strict(),
  z.object({ method: z.literal("click"), selectors }).strict(),
  z.object({ method: z.literal("fill"), selectors, text }).strict(),
  z.object({ method: z.literal("press"), selectors, key: z.string().min(1).max(80) }).strict(),
  z
    .object({ method: z.literal("selectOption"), selectors, values: z.array(text).min(1).max(100) })
    .strict(),
  z.object({ method: z.literal("goto"), url: z.url() }).strict(),
  z.object({ method: z.enum(["reload", "goBack", "goForward", "title"]) }).strict(),
  z
    .object({
      method: z.literal("waitForTimeout"),
      timeout: z.number().int().min(0).max(MAX_WAIT_MS),
    })
    .strict(),
]);
export type CodeLocatorRequest = z.infer<typeof codeLocatorSchema>;
export const locatorReads = new Set<CodeLocatorRequest["method"]>([
  "count",
  "textContent",
  "allTextContents",
  "title",
  "waitForTimeout",
]);

export function resolveCodeLocator(page: Page, steps: z.infer<typeof selectors>): Locator {
  const visit = (scope: Page | Locator | FrameLocator, index: number): Locator => {
    const step = steps[index];
    if (!step) throw new Error("A selector is required.");
    if (step.kind === "frame") return visit(scope.frameLocator(step.selector), index + 1);
    let found: Locator;
    switch (step.kind) {
      case "role":
        found = scope.getByRole(step.role, { name: step.name, exact: step.exact });
        break;
      case "label":
        found = scope.getByLabel(step.text, { exact: step.exact });
        break;
      case "text":
        found = scope.getByText(step.text, { exact: step.exact });
        break;
      case "selector":
        found = scope.locator(step.selector);
        break;
    }
    return index === steps.length - 1 ? found : visit(found, index + 1);
  };
  return visit(page, 0);
}

const waitForText = "Wait for text with await browser.act({type:'wait', text}).";
const readText =
  "Read text with textContent() or allTextContents(), or the page with browser.observe().";
const narrow = "Narrow the locator, as getByRole(role, {name, exact:true}) does, or act on a ref.";
/**
 * What code reads for a Playwright member the facade lacks, instead of QuickJS's bare "not a
 * function": the supported way to do the same thing.
 */
const unsupportedHints = {
  waitForSelector: waitForText,
  waitForLoadState: waitForText,
  waitForURL: waitForText,
  waitForNavigation: waitForText,
  waitForResponse: waitForText,
  waitForFunction: waitForText,
  waitFor: waitForText,
  evaluate: readText,
  $eval: readText,
  $$eval: readText,
  content: readText,
  innerText: readText,
  innerHTML: readText,
  allInnerTexts: readText,
  inputValue: "Read the field's value from browser.observe().",
  type: "Use fill(text).",
  pressSequentially: "Use fill(text).",
  check: "Use click().",
  first: narrow,
  last: narrow,
  nth: narrow,
  filter: narrow,
  click: "Click through a locator: await page.getByRole(role, {name}).click().",
  fill: "Fill through a locator: await page.getByLabel(label).fill(text).",
  screenshot: "Use await browser.observe({screenshot:true}).",
} satisfies Record<string, string>;

/** Guest-side descriptors only. Native locators never cross the isolated runtime boundary. */
export const pageFacadeSource = `
  const unsupportedHints = ${JSON.stringify(unsupportedHints)};
  // A member the facade lacks fails where it is read, naming it and what to use instead.
  const facade = (name, members) => new Proxy(Object.freeze(members), {
    get: (target, key) => {
      // Promise resolution reads then and JSON reads toJSON; symbols serve the runtime itself.
      if (typeof key !== "string" || key in target || key === "then" || key === "toJSON")
        return target[key];
      const hint = Object.hasOwn(unsupportedHints, key) ? " " + unsupportedHints[key] : "";
      throw new TypeError(name + "." + key + " is not available in browser_run." + hint + " " +
        name + " supports " + Object.keys(target).join(", ") + ".");
    }
  });
  const locatorCall = async request => {
    const result = parse(await call("browser_locator", stringify(request)));
    return result.code ? result.code.output : result;
  };
  const locator = selectors => facade("locator", {
    getByRole: (role, options = {}) => locator([...selectors, {kind:"role", role, ...options}]),
    getByLabel: (text, options = {}) => locator([...selectors, {kind:"label", text, ...options}]),
    getByText: (text, options = {}) => locator([...selectors, {kind:"text", text, ...options}]),
    locator: selector => locator([...selectors, {kind:"selector", selector}]),
    frameLocator: selector => locator([...selectors, {kind:"frame", selector}]),
    click: () => locatorCall({method:"click",selectors}),
    fill: text => locatorCall({method:"fill",selectors,text}),
    press: key => locatorCall({method:"press",selectors,key}),
    selectOption: values => locatorCall({method:"selectOption",selectors,values:Array.isArray(values)?values:[values]}),
    count: () => locatorCall({method:"count",selectors}),
    textContent: () => locatorCall({method:"textContent",selectors}),
    allTextContents: () => locatorCall({method:"allTextContents",selectors})
  });
  const page = facade("page", {
    getByRole: (role, options = {}) => locator([{kind:"role",role,...options}]),
    getByLabel: (text, options = {}) => locator([{kind:"label",text,...options}]),
    getByText: (text, options = {}) => locator([{kind:"text",text,...options}]),
    locator: selector => locator([{kind:"selector",selector}]),
    frameLocator: selector => locator([{kind:"frame",selector}]),
    goto: url => locatorCall({method:"goto",url}),
    reload: () => locatorCall({method:"reload"}),
    goBack: () => locatorCall({method:"goBack"}),
    goForward: () => locatorCall({method:"goForward"}),
    url: () => pageUrl(),
    title: () => locatorCall({method:"title"}),
    waitForTimeout: timeout => {
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > ${MAX_WAIT_MS})
        throw new RangeError("page.waitForTimeout takes whole milliseconds up to ${MAX_WAIT_MS}. " +
          ${JSON.stringify(waitForText)});
      return locatorCall({method:"waitForTimeout",timeout});
    }
  });
`;
