import { z } from "zod";
import type { BrowserVariables } from "./variables";
import { browserIdentitySchema, browserRunIdentities, type BrowserIdentity } from "./identity";
import { snapshotSearch } from "./aria";
import { procedureToolSchema } from "./procedure";
import type { BrowserResult } from "./result";

const handle = z.string().min(1).max(200);
/** Whether a search is text, or a regular expression that compiles. */
function searchable(query: string) {
  try {
    snapshotSearch(query);
    return true;
  } catch {
    return false;
  }
}
const text = z.string().max(100_000);
/** How long a click keeps the button down, for a press-and-hold check; absent, a plain click. */
const holdMs = z.number().int().min(1).max(15_000).optional();
const point = z
  .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
  .strict();
/** A text to wait for, or up to five of which the first shown ends the wait. */
const waitText = z.string().min(1).max(1000);
export const browserWaitFields = {
  text: z.union([waitText, z.array(waitText).min(1).max(5)]).optional(),
  gone: z.boolean().optional(),
  url: z.string().min(1).max(2000).optional(),
  urlRegex: z.boolean().optional(),
  target: handle.optional(),
  state: z.enum(["visible", "hidden", "enabled", "checked"]).optional(),
  settle: z.literal(true).optional(),
  timeoutMs: z.number().int().min(1).max(30_000).optional(),
};
export const browserBatchActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("navigate"), url: z.url() }).strict(),
  z.object({ type: z.enum(["back", "forward", "reload"]) }).strict(),
  z.object({ type: z.literal("click"), target: handle, holdMs }).strict(),
  z.object({ type: z.literal("check"), target: handle, checked: z.boolean() }).strict(),
  z.object({ type: z.literal("fill"), target: handle, text }).strict(),
  z
    .object({ type: z.literal("select"), target: handle, values: z.array(text).min(1).max(100) })
    .strict(),
  z.object({ type: z.literal("hover"), target: handle }).strict(),
  // Scrolls the element into view and does nothing else: no pointer, no key, no focus.
  z.object({ type: z.literal("reveal"), target: handle }).strict(),
  // Without a target the key goes to whatever has focus.
  z
    .object({ type: z.literal("press"), target: handle.optional(), key: z.string().min(1).max(80) })
    .strict(),
  // An upload goes through a file input or chooser button (`target`), or fills a chooser the page
  // already opened (`chooser`, its observed id).
  z
    .object({
      type: z.literal("upload"),
      target: handle.optional(),
      chooser: handle.optional(),
      artifact: handle,
    })
    .strict()
    .refine((action) => (action.target === undefined) !== (action.chooser === undefined), {
      message: "An upload names either a target or an open chooser.",
    }),
  z
    .object({
      type: z.literal("scroll"),
      direction: z.enum(["up", "down"]),
      pixels: z.number().int().min(1).max(5000).default(600),
      target: handle.optional(),
    })
    .strict(),
  z.object({ type: z.literal("wait"), ...browserWaitFields }).strict(),
]);
/**
 * An element a batch step names by its role and accessible name instead of a ref, found when
 * the step runs: a list of steps can reach an option or button an earlier step reveals.
 * `optional` skips the step when no element matches, as a date picker's Done that may not exist.
 * `plain` marks a step sent without a check of what it does: it runs only on an element that
 * plainly keeps nothing on the site and opens no page (`keepsNothing`), judged by the element
 * found, not by the name asked for, which may be only the start of its name.
 */
export const browserNamedTargetSchema = z
  .object({
    role: z.string().min(1).max(60).optional(),
    name: z.string().min(1).max(500),
    optional: z.boolean().optional(),
    plain: z.boolean().optional(),
    /** Only an element with exactly this name, not one whose name it begins. */
    exact: z.boolean().optional(),
  })
  .strict();
/** Batch steps on a named element (`browserNamedTargetSchema`). */
export const browserNamedBatchActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), named: browserNamedTargetSchema }).strict(),
  z
    .object({ type: z.literal("check"), named: browserNamedTargetSchema, checked: z.boolean() })
    .strict(),
  z.object({ type: z.literal("fill"), named: browserNamedTargetSchema, text }).strict(),
  z
    .object({
      type: z.literal("select"),
      named: browserNamedTargetSchema,
      values: z.array(text).min(1).max(100),
    })
    .strict(),
  z.object({ type: z.literal("hover"), named: browserNamedTargetSchema }).strict(),
]);
export const browserActionSchema = z.discriminatedUnion("type", [
  ...browserBatchActionSchema.options,
  z
    .object({
      type: z.literal("visual_click"),
      screenshot: handle,
      x: z.number().finite().nonnegative(),
      y: z.number().finite().nonnegative(),
      holdMs,
    })
    .strict(),
  z.object({ type: z.literal("visual_drag"), screenshot: handle, from: point, to: point }).strict(),
  // Presses on the centre of `target`, moves to the centre of `to` and releases there.
  z.object({ type: z.literal("drag"), target: handle, to: handle }).strict(),
  z
    .object({
      type: z.literal("dialog"),
      dialog: handle,
      accept: z.boolean(),
      promptText: text.optional(),
    })
    .strict(),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export type BrowserNamedBatchAction = z.infer<typeof browserNamedBatchActionSchema>;
export const browserTools = {
  browser_procedure: {
    description:
      "Look up site/account-scoped navigation hints, or record this task's successful grounded steps after a verified file download. Hints never grant authority; use fresh observations and verify the exact requested account/file on every reuse.",
    schema: procedureToolSchema,
  },
  browser_open: {
    description:
      "Open a page as temporary or agent; runs are not given the owner identity. The agent identity keeps persistent profiles per exact site origin: omitting account uses its default profile; opening with an account uses a separate profile. Site-persisted logins survive conversations and host restarts subject to the site's expiry and storage behavior; a retained login does not verify the requested account. Temporary uses a disposable task context and cannot select an account. A page already open in this conversation's browser under the same identity and account continues in its tab, keeping its scroll position; newTab:true opens a separate tab only when the owner or task needs two copies.",
    schema: z
      .object({
        url: z.url(),
        identity: browserIdentitySchema.default("temporary"),
        account: handle.optional(),
        newTab: z.boolean().default(false),
      })
      .strict(),
  },
  browser_tabs: {
    description:
      "List this task's tabs, including its popups, and completed downloads. The active tab is the one most recently opened or used.",
    schema: z.object({}).strict(),
  },
  browser_observe: {
    description:
      'Read the page as an accessibility snapshot: roles, names, values and text, with refs such as [ref=e12] (or f3e12 inside a frame) that browser_act and browser_batch target. The snapshot covers the whole page, frames included, without wrappers that hold one element or none; a long one continues on nextPage. A dialog or overlay that covers the page comes first, marked [modal]. Otherwise it is in document order and leaves out empty elements, so an element laid out in a column that reading order would misplace, such as times under a day with an empty day before it, carries [column=3/7 "Wed"]: its column and that column\'s header. A control with no name, or a name another control shares, carries [hint="icon:trash in:Blue mug $12"], its icon, image, id or surrounding row, which tells it apart but is not part of its name. [scrollable] marks an element that scrolls its own content, such as a list in a panel: scroll it with that ref as target. search returns the lines containing some text, or matching /regex/i, under their ancestors and a table row\'s header row; target reads one element\'s subtree, full:true reads the snapshot in document order with every wrapper and recovers text suppressed as unchanged, baseline requests an explicit change summary or resyncRequired, screenshot:true returns the exact task viewport for grounded visual actions, labels:true returns it with each control in view numbered and listed with its ref in screenshot.labels, and at names the element a visual_click at a point of the current screenshot would land on, as elements[0], instead of reading the page. A ref works in its tab until the page loads a new document or a handoff; several refs of one snapshot can be used in turn. Inspect effects before retrying writes, stop on authoritative completion, and report persistent blocks after at most two recovery attempts.',
    schema: z
      .object({
        tab: handle,
        page: z.number().int().nonnegative().max(10000).default(0),
        full: z.boolean().default(false),
        target: handle.optional(),
        search: z
          .string()
          .trim()
          .min(1)
          .max(1000)
          .refine(searchable, "Write a regular expression as /pattern/flags, such as /total/i.")
          .optional(),
        baseline: handle.optional(),
        screenshot: z.boolean().default(false),
        labels: z.boolean().default(false),
        at: z
          .object({ screenshot: handle, x: point.shape.x, y: point.shape.y })
          .strict()
          .optional(),
      })
      .strict(),
  },
  browser_act: {
    description:
      "Perform one grounded action and return fresh state. Action types: navigate, back, forward, reload, click(target, holdMs? to press and hold up to 15000 ms), check(target,checked), fill(target,text), select(target,values), hover(target), reveal(target) to scroll an element into view and nothing else, press(key) to the focused element or press(target,key), upload(target,artifact) on a file input or chooser button, or upload(chooser,artifact) for a file chooser the observation shows open, scroll, wait(text, or up to 5 texts that end the wait at the first shown, in any frame; gone:true for disappearance of all; url glob or urlRegex:true; target and state; or settle:true; timeoutMs up to 30000), visual_click(screenshot,x,y,holdMs?), visual_drag(screenshot,from,to), drag(target,to) to drag one element onto another, dialog(dialog,accept,promptText). An element not usable within 2 s fails with what blocked it. Visual coordinates require the current screenshot id and CSS viewport pixels. Use scroll target for a nested scrolling element; dialog requires its observed id. Never retry an uncertain mutation without checking its effects; a succeeded action is not proof that the whole task is complete. Support every material task constraint with observed evidence, distinguish written reviews from ratings, and report unresolved source conflicts as partial.",
    schema: z.object({ tab: handle, action: browserActionSchema }).strict(),
  },
  browser_batch: {
    description:
      "Run 1-20 already-known grounded actions sequentially in one tab, with one fresh observation at the end. Prefer this for filling known fields and a final submit instead of separate browser_act calls. Use references from the latest observation, or name an element an earlier step reveals as named:{role?,name,optional?}, found when its step runs; each target is revalidated before input. Stops on failure, uncertainty, navigation, popup, dialog, download, cancellation or owner takeover; later steps are not_run. Read the indexed batch receipt before continuing: completed steps are not rolled back and must not be replayed blindly. Stop the sequence where new information needs judgment. Visual and dialog actions require browser_act. The batch has a 60-second dispatch budget; an in-flight operation may finish after cancellation. A succeeded batch still needs evidence of the requested outcome.",
    schema: z
      .object({
        tab: handle,
        actions: z
          .array(z.union([browserBatchActionSchema, browserNamedBatchActionSchema]))
          .min(1)
          .max(20),
      })
      .strict(),
  },
  browser_run: {
    description:
      "Run isolated JavaScript against this tab using await browser.observe(options), browser.act(action), and browser.batch(actions). Page locators support getByRole(role,{name?,exact?}), getByLabel/getByText (names and text accept string or RegExp), locator(CSS/XPath), frameLocator, chaining, first/last/nth and filter({hasText,hasNotText,has}). Use click, fill, press(key,{count?}), pressSequentially(text), selectOption, dragTo(otherLocator); each key consumes one action. Reads: count, textContent, allTextContents, allInnerTexts, inputValue, getAttribute, isVisible, isChecked, isEnabled, boundingBox. Waits: locator.waitFor({state,timeout?}) with attached/detached/visible/hidden, page.waitForURL(globOrRegex,{timeout?}), page.waitForLoadState(state,{timeout?}) with load/domcontentloaded/networkidle, page.waitForTimeout(ms), each at most 10000ms. browser.observe/act/batch return BrowserResult; observe also sets text and elements on it, never suppressing unchanged text; screenshots include metadata with empty data in code, while the outer observation retains the image. Use loops and data processing locally; batch known actions to avoid per-action observations. Return concise JSON. Successful code returns selected output and receipts by default; includeObservation:true also shows the final page. Failures retain recovery state. The JSON object state persists for this task and tab; local variables do not. No Node.js, filesystem, network, raw driver, or extra model is exposed. Await calls sequentially. Maximum 20 actions and 40 reads per run, with a 60-second dispatch budget. A failed or uncertain browser call stops further calls even if code catches the error. Inspect code.calls and batch receipts before recovery; effects are never rolled back.",
    schema: z
      .object({
        tab: handle,
        code: z.string().min(1).max(16_000),
        includeObservation: z.boolean().default(false),
      })
      .strict(),
  },
  browser_accounts: {
    description:
      "List saved logins for this tab's site and identity, each with its access: ask (signing in always prompts the owner), review (the approval reviewer decides) or always (no prompt). nearbyAccounts are saved for another address of this site and cannot fill here; tell the owner they can add this address to that login. Passwords are never returned.",
    schema: z.object({ tab: handle }).strict(),
  },
  browser_authenticate: {
    description:
      "Sign in with a saved login. This is how to ask: a login with ask access prompts the owner, so call it rather than asking in chat. If account is omitted, the sole available account is selected; multiple accounts require selection. Filling alone is not verified authentication.",
    schema: z.object({ tab: handle, account: handle.optional() }).strict(),
  },
  // Runtime-only steps of a sign-in: `browser_manage` never reaches them, so the model cannot fill
  // without the approval that resolves a target. See `.plans/2026-11-06-login-access-levels/`.
  browser_login_target: {
    description: "Resolve the exact login a sign-in on this tab would use.",
    schema: z.object({ tab: handle, account: handle.optional() }).strict(),
  },
  browser_fill_login: {
    description: "Fill the approved login target on this tab.",
    schema: z
      .object({
        tab: handle,
        target: z
          .object({ account: handle, origin: z.url(), revision: z.string().min(1).max(256) })
          .strict(),
      })
      .strict(),
  },
  browser_handoff: {
    description:
      "Stop agent control and request owner help with this tab. Observe the tab first: reason is shown to the owner and must describe what the page shows now and what they must do, such as a CAPTCHA checkbox or a sign-in form. Never hand over a page you have not looked at, and never open a copy of a page to hand over.",
    schema: z.object({ tab: handle, reason: z.string().min(1).max(1000) }).strict(),
  },
  browser_reclaim: {
    description:
      "Take back a tab the owner controls, whether they used it or not, and return its current page. Use it when you need the tab instead of asking the owner to return control or opening another copy. Tabs in the owner's own Chrome cannot be taken back.",
    schema: z.object({ tab: handle }).strict(),
  },
  browser_release: {
    description: "Finish using a tab. Close it or retain it as a deliverable for the owner.",
    schema: z
      .object({ tab: handle, disposition: z.enum(["close", "deliverable"]).default("close") })
      .strict(),
  },
};
export type BrowserToolName = keyof typeof browserTools;
const browserManageSchema = z.discriminatedUnion("operation", [
  browserTools.browser_open.schema.extend({ operation: z.literal("open") }),
  browserTools.browser_tabs.schema.extend({ operation: z.literal("tabs") }),
  browserTools.browser_accounts.schema.extend({ operation: z.literal("accounts") }),
  browserTools.browser_authenticate.schema.extend({ operation: z.literal("authenticate") }),
  browserTools.browser_handoff.schema.extend({ operation: z.literal("handoff") }),
  browserTools.browser_reclaim.schema.extend({ operation: z.literal("reclaim") }),
  browserTools.browser_release.schema.extend({ operation: z.literal("release") }),
  z.object({ operation: z.literal("procedure"), input: procedureToolSchema }).strict(),
]);
/** What `browser_manage` says about identities, for the ones this run may open pages as. */
function identityGuidance(identities: readonly BrowserIdentity[]) {
  const sentences = [
    identities.includes("temporary")
      ? `Open as ${identities.join(" or ")}; omitted identity is temporary.`
      : `Open as ${identities.join(" or ")}, always naming the identity.`,
  ];
  if (identities.includes("agent"))
    sentences.push(
      "Agent profiles persist per origin; omitted account uses the default, a selected account its own. Stored logins may expire and do not verify the requested account.",
    );
  if (identities.includes("temporary"))
    sentences.push("Temporary is task-scoped and cannot select accounts.");
  return sentences.join(" ");
}

/**
 * The three tools a model sees, for a run that may open pages as `identities`: the identity
 * field and its description offer only those, so the model never picks one the run would refuse.
 * A client learns a run's identities from its admission (`identities()` on the capability).
 */
export function browserModelToolsFor(identities: readonly BrowserIdentity[]) {
  const [first, ...rest] = identities;
  if (first === undefined) throw new Error("A browser run needs at least one identity.");
  return {
    browser_run: {
      schema: browserTools.browser_run.schema,
      description:
        "Run isolated async JavaScript on the selected tab. Page locators support getByRole(role,{name?,exact?}), getByLabel/getByText (names and text accept string or RegExp), locator(CSS/XPath), frameLocator, chaining, first/last/nth and filter({hasText,hasNotText,has}). Use click, fill, press(key,{count?}), pressSequentially(text), selectOption, dragTo(otherLocator); each key consumes one action. Reads: count, textContent, allTextContents, allInnerTexts, inputValue, getAttribute, isVisible, isChecked, isEnabled, boundingBox. Waits: locator.waitFor({state,timeout?}) with attached/detached/visible/hidden, page.waitForURL(globOrRegex,{timeout?}), page.waitForLoadState(state,{timeout?}) with load/domcontentloaded/networkidle, page.waitForTimeout(ms), each at most 10000ms. Use browser.observe/act/batch; an unsupported member fails naming its alternative. A locator action uses its one visible match. A succeeded action means the input was delivered, not that the page did what you meant: read its effect, in the same code or with includeObservation:true, before relying on it. Return selected JSON. state persists per task/tab. Await calls sequentially; no raw evaluate, filesystem, network or extra model. Inspect receipts before retrying. includeObservation:true returns the final page. Limits: 20 actions, 40 reads, 60-second dispatch budget.",
    },
    browser_observe: {
      schema: browserTools.browser_observe.schema,
      description:
        'Read page text and grounded refs. Use search (text, or /regex/i), target or page for focused reads; full:true reads every wrapper and recovers suppressed text, baseline requests changes. screenshot:true returns a grounded image, which shows what text cannot, such as an open sheet or a highlighted choice; labels:true numbers its controls, listed with their refs. [modal] marks a dialog or overlay that covers the page, shown first. [column=3/7 "Wed"] gives an element\'s layout column where reading order would misplace it; [offscreen] marks an element laid out outside the page, as a closed drawer or filter sheet is, until the control that shows it is used; [hint="icon:trash in:Blue mug"] tells apart controls with no name or a shared one and is not part of the name; [scrollable] marks an element that scrolls its own content, scrolled by passing its ref. A ref lasts until the page loads a new document or a handoff; one whose element changed is refused.',
    },
    browser_manage: {
      schema: z
        .object({
          operation: z.enum([
            "open",
            "tabs",
            "accounts",
            "authenticate",
            "handoff",
            "reclaim",
            "release",
            "procedure",
          ]),
          url: z.url().optional(),
          identity: z.enum([first, ...rest]).optional(),
          account: handle.optional(),
          newTab: z.boolean().optional(),
          tab: handle.optional(),
          reason: z.string().min(1).max(1000).optional(),
          disposition: z.enum(["close", "deliverable"]).optional(),
          input: procedureToolSchema.optional(),
        })
        .strict(),
      description: `Manage tabs/accounts; procedure takes nested input. ${identityGuidance(identities)} Choose an authorized identity/account. Reuse listed tabs; open reuses a tab, newTab:true makes a copy. Handoff an observed tab with the page state and needed action; reclaim without asking or opening a copy. Owner Chrome tabs cannot be reclaimed. Release closes or retains a deliverable. Procedures are hints, never authority.`,
    },
  };
}

/** The model tools for a run of the browser service, which admits `browserRunIdentities`. */
export const browserModelTools = browserModelToolsFor(browserRunIdentities);
export type BrowserModelCall = { name: BrowserToolName; input: BrowserInput };
export function resolveBrowserModelCall(name: string, input: BrowserInput): BrowserModelCall {
  if (name === "browser_run" || name === "browser_observe")
    return { name, input: browserModelTools[name].schema.parse(input) };
  if (name !== "browser_manage") throw new Error("Unknown browser model tool.");
  const parsed = browserManageSchema.parse(input);
  if (parsed.operation === "procedure") return { name: "browser_procedure", input: parsed.input };
  const { operation, ...parameters } = parsed;
  const names = {
    open: "browser_open",
    tabs: "browser_tabs",
    accounts: "browser_accounts",
    authenticate: "browser_authenticate",
    handoff: "browser_handoff",
    reclaim: "browser_reclaim",
    release: "browser_release",
  } as const;
  return { name: names[operation], input: parameters };
}
export type BrowserObserveOptions = z.infer<typeof browserTools.browser_observe.schema>;
export type BrowserInput = z.infer<ReturnType<typeof z.json>>;
export type BrowserCapability = {
  execute(name: BrowserToolName, input: BrowserInput, signal?: AbortSignal): Promise<BrowserResult>;
  /**
   * Trusted, outside the model's tools: the owner's values a fill types for `%name%` in this
   * task. Each call replaces the task's variables.
   */
  setVariables?(variables: BrowserVariables, signal?: AbortSignal): Promise<void>;
};
