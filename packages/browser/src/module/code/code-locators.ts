import type { FrameLocator, Locator, Page } from "patchright";
import { z } from "zod";

/** The longest single facade wait; the run's 60-second budget bounds them together. */
export const MAX_WAIT_MS = 10_000;
const text = z.string().max(100_000);
const query = z.string().min(1).max(2000);
const pattern = z.object({ source: z.string().max(2000), flags: z.string().max(10) }).strict();
const matcher = z.union([text, pattern]);
export const codeMatcher = (value: z.infer<typeof matcher>): string | RegExp =>
  typeof value === "string" ? value : new RegExp(value.source, value.flags);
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
const baseSelector = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("role"), role, name: matcher.optional(), ...options }).strict(),
  z.object({ kind: z.literal("label"), text: matcher, ...options }).strict(),
  z.object({ kind: z.literal("text"), text: matcher, ...options }).strict(),
  z.object({ kind: z.literal("selector"), selector: query }).strict(),
  z.object({ kind: z.literal("frame"), selector: query }).strict(),
]);
type CodeSelector =
  | z.infer<typeof baseSelector>
  | { kind: "nth"; index: number }
  | {
      kind: "filter";
      hasText?: z.infer<typeof matcher>;
      hasNotText?: z.infer<typeof matcher>;
      has?: CodeSelector[];
    };
const selectors: z.ZodType<CodeSelector[]> = z.lazy(() =>
  z
    .array(
      z.union([
        baseSelector,
        z
          .object({ kind: z.literal("nth"), index: z.number().int().min(-100_000).max(100_000) })
          .strict(),
        z
          .object({
            kind: z.literal("filter"),
            hasText: matcher.optional(),
            hasNotText: matcher.optional(),
            has: selectors.optional(),
          })
          .strict(),
      ]),
    )
    .min(1)
    .max(16)
    .refine((steps) => steps.at(-1)?.kind !== "frame", "A frame must be followed by a locator."),
);
const waitOptions = { timeout: z.number().int().min(1).max(MAX_WAIT_MS).default(MAX_WAIT_MS) };
export const codeLocatorSchema = z.discriminatedUnion("method", [
  z
    .object({
      method: z.enum([
        "count",
        "textContent",
        "allTextContents",
        "allInnerTexts",
        "inputValue",
        "isVisible",
        "isChecked",
        "isEnabled",
        "boundingBox",
      ]),
      selectors,
    })
    .strict(),
  z.object({ method: z.literal("getAttribute"), selectors, name: query }).strict(),
  z
    .object({
      method: z.literal("waitFor"),
      selectors,
      state: z.enum(["attached", "detached", "visible", "hidden"]).default("visible"),
      ...waitOptions,
    })
    .strict(),
  z.object({ method: z.literal("waitForURL"), url: matcher, ...waitOptions }).strict(),
  z
    .object({
      method: z.literal("waitForLoadState"),
      state: z.enum(["load", "domcontentloaded", "networkidle"]).default("load"),
      ...waitOptions,
    })
    .strict(),
  z.object({ method: z.literal("click"), selectors }).strict(),
  z.object({ method: z.literal("dragTo"), selectors, to: selectors }).strict(),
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
  "allInnerTexts",
  "inputValue",
  "getAttribute",
  "isVisible",
  "isChecked",
  "isEnabled",
  "boundingBox",
  "waitFor",
  "waitForURL",
  "waitForLoadState",
  "title",
  "waitForTimeout",
]);

export function resolveCodeLocator(
  page: Page,
  steps: z.infer<typeof selectors>,
  depth = 0,
): Locator {
  if (depth > 8) throw new Error("Locator filters are nested too deeply.");
  const visit = (scope: Page | Locator | FrameLocator, index: number): Locator => {
    const step = steps[index];
    if (!step) throw new Error("A selector is required.");
    if (step.kind === "frame") return visit(scope.frameLocator(step.selector), index + 1);
    let found: Locator;
    switch (step.kind) {
      case "nth":
        if (!("count" in scope)) throw new Error("nth requires a locator.");
        found = scope.nth(step.index);
        break;
      case "filter":
        if (!("filter" in scope)) throw new Error("filter requires a locator.");
        found = scope.filter({
          hasText: step.hasText === undefined ? undefined : codeMatcher(step.hasText),
          hasNotText: step.hasNotText === undefined ? undefined : codeMatcher(step.hasNotText),
          has: step.has ? resolveCodeLocator(page, step.has, depth + 1) : undefined,
        });
        break;
      case "role":
        found = scope.getByRole(step.role, {
          name: step.name === undefined ? undefined : codeMatcher(step.name),
          exact: step.exact,
        });
        break;
      case "label":
        found = scope.getByLabel(codeMatcher(step.text), { exact: step.exact });
        break;
      case "text":
        found = scope.getByText(codeMatcher(step.text), { exact: step.exact });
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
/**
 * What code reads for a Playwright member the facade lacks, instead of QuickJS's bare "not a
 * function": the supported way to do the same thing.
 */
const unsupportedHints = {
  waitForSelector: "Use await page.locator(selector).waitFor().",
  waitForNavigation: "Wait for the destination with await page.waitForURL(url).",
  waitForResponse: waitForText,
  waitForFunction: waitForText,
  evaluate: readText,
  $eval: readText,
  $$eval: readText,
  content: readText,
  innerText: readText,
  innerHTML: readText,
  type: "Use fill(text).",
  check: "Use click().",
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
  const match = value => value instanceof RegExp ? {source:value.source, flags:value.flags} : value;
  const names = options => ({...options, ...(options.name === undefined ? {} : {name:match(options.name)})});
  const paths = new WeakMap();
  const locatorCall = async request => {
    const result = parse(await call("browser_locator", stringify(request)));
    return result.code ? result.code.output : result;
  };
  const locator = selectors => {
    const value = facade("locator", {
      getByRole: (role, options = {}) => locator([...selectors, {kind:"role", role, ...names(options)}]),
      getByLabel: (text, options = {}) => locator([...selectors, {kind:"label", text:match(text), ...options}]),
      getByText: (text, options = {}) => locator([...selectors, {kind:"text", text:match(text), ...options}]),
      locator: selector => locator([...selectors, {kind:"selector", selector}]),
      frameLocator: selector => locator([...selectors, {kind:"frame", selector}]),
      first: () => locator([...selectors, {kind:"nth", index:0}]),
      last: () => locator([...selectors, {kind:"nth", index:-1}]),
      nth: index => locator([...selectors, {kind:"nth", index}]),
      filter: (options = {}) => {
        const {hasText, hasNotText, has, ...rest} = options;
        if (has !== undefined && !paths.has(has)) throw new TypeError("filter.has requires a locator from this page.");
        return locator([...selectors, {...rest, kind:"filter",
          ...(hasText === undefined ? {} : {hasText:match(hasText)}),
          ...(hasNotText === undefined ? {} : {hasNotText:match(hasNotText)}),
          ...(has === undefined ? {} : {has:paths.get(has)})}]);
      },
      click: () => locatorCall({method:"click",selectors}),
      dragTo: target => {
        if (!paths.has(target)) throw new TypeError("dragTo requires a locator from this page.");
        return locatorCall({method:"dragTo",selectors,to:paths.get(target)});
      },
      fill: text => locatorCall({method:"fill",selectors,text}),
      press: async (key, options = {}) => {
        const {count = 1, ...rest} = options;
        if (Object.keys(rest).length || !Number.isInteger(count) || count < 1 || count > 20)
          throw new RangeError("press count must be an integer from 1 to 20.");
        let result;
        for (let i = 0; i < count; i++) result = await locatorCall({method:"press",selectors,key});
        return result;
      },
      pressSequentially: async text => {
        if (typeof text !== "string" || [...text].length > 20)
          throw new RangeError("pressSequentially takes up to 20 characters per run's action budget.");
        let result;
        for (const key of text) result = await locatorCall({method:"press",selectors,key});
        return result;
      },
      selectOption: values => locatorCall({method:"selectOption",selectors,values:Array.isArray(values)?values:[values]}),
      count: () => locatorCall({method:"count",selectors}),
      textContent: () => locatorCall({method:"textContent",selectors}),
      allTextContents: () => locatorCall({method:"allTextContents",selectors}),
      allInnerTexts: () => locatorCall({method:"allInnerTexts",selectors}),
      inputValue: () => locatorCall({method:"inputValue",selectors}),
      getAttribute: name => locatorCall({method:"getAttribute",selectors,name}),
      isVisible: () => locatorCall({method:"isVisible",selectors}),
      isChecked: () => locatorCall({method:"isChecked",selectors}),
      isEnabled: () => locatorCall({method:"isEnabled",selectors}),
      boundingBox: () => locatorCall({method:"boundingBox",selectors}),
      waitFor: (options = {}) => locatorCall({method:"waitFor",selectors,...options})
    });
    paths.set(value, selectors);
    return value;
  };
  const page = facade("page", {
    getByRole: (role, options = {}) => locator([{kind:"role",role,...names(options)}]),
    getByLabel: (text, options = {}) => locator([{kind:"label",text:match(text),...options}]),
    getByText: (text, options = {}) => locator([{kind:"text",text:match(text),...options}]),
    locator: selector => locator([{kind:"selector",selector}]),
    frameLocator: selector => locator([{kind:"frame",selector}]),
    goto: url => locatorCall({method:"goto",url}),
    reload: () => locatorCall({method:"reload"}),
    goBack: () => locatorCall({method:"goBack"}),
    goForward: () => locatorCall({method:"goForward"}),
    url: () => pageUrl(),
    title: () => locatorCall({method:"title"}),
    waitForURL: (url, options = {}) => locatorCall({method:"waitForURL",url:match(url),...options}),
    waitForLoadState: (state = "load", options = {}) => locatorCall({method:"waitForLoadState",state,...options}),
    waitForTimeout: timeout => {
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > ${MAX_WAIT_MS})
        throw new RangeError("page.waitForTimeout takes whole milliseconds up to ${MAX_WAIT_MS}. " +
          ${JSON.stringify(waitForText)});
      return locatorCall({method:"waitForTimeout",timeout});
    }
  });
`;
