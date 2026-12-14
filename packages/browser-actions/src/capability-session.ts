/**
 * A `BrowserSession` over a `BrowserCapability`: a helper drives the product's browser service
 * rather than a Chrome of its own, so identities, account profiles, owner control, secret
 * redaction and egress all apply as they do to every other browser tool. The browser service
 * observes with the AI aria snapshot the browser loop was measured on; its refs carry a per-page tag
 * (`k3:e12`).
 */
import type {
  BrowserAction as CapabilityBrowserAction,
  BrowserNamedBatchAction,
  BrowserCapability,
  BrowserIdentity,
  BrowserInput,
  BrowserObservation,
  BrowserResult,
  BrowserTab,
} from "@quietlabs/browser-contract";
import { browserDetailsOf, type BrowserDetails } from "@quietlabs/browser-contract";
import type {
  ActResult,
  BatchStep,
  BrowserAction,
  BrowserSession,
  Download,
  Screenshot,
  Snapshot,
} from "./actions";

/** The longest plain wait, in seconds; waiting for text is bounded by the browser service. */
const LONGEST_WAIT = 10;
const SCROLL_PIXELS = 800;

export async function openCapabilitySession(options: {
  capability: BrowserCapability;
  /** Where to open a tab of the session's own, or `tab` to carry on in a tab already open. */
  start: { url: string } | { tab: string };
  identity?: BrowserIdentity;
  signal?: AbortSignal;
}): Promise<
  BrowserSession & {
    tab(): string;
    latest(): Snapshot | undefined;
    /**
     * Closes the tab the session is on, such as a pop-up, and carries on in `to`; without `to`,
     * the session has no tab left.
     */
    closeTab(to?: string): Promise<Snapshot | undefined>;
  }
> {
  const { capability, signal } = options;
  let tab = "";
  let tabs: BrowserTab[] = [];
  let latest: Snapshot | undefined;
  /** The dialog the page waits on, by the id an answer names. */
  let dialog: string | undefined;
  /** The file chooser the page waits on, by the id an upload into it names. */
  let fileChooser: string | undefined;
  /** The newest screenshot's id, which a click at a point names. */
  let screenshot: string | undefined;
  /** The task's downloads a result has named, so each is named once. */
  const named = new Set<string>();
  /**
   * The downloads a result lists that no earlier one did. Only a download carries where it came
   * from; a file the task was given, or evidence the browser saved, is no download.
   */
  const downloadsIn = (result: BrowserResult): Download[] =>
    (result.artifacts ?? []).flatMap((artifact) => {
      if (!artifact.provenance || artifact.evidence || named.has(artifact.id)) return [];
      named.add(artifact.id);
      return [{ id: artifact.id, name: artifact.name, size: artifact.size }];
    });

  const call = (name: Parameters<BrowserCapability["execute"]>[0], input: BrowserInput) =>
    capability.execute(name, input, signal);

  /**
   * The task's own tabs: the one it opened and the pop-ups opened from those. Other tabs of the
   * conversation, such as another task's running alongside, are never listed or switched to.
   */
  const own = new Set<string>();
  const ownTabs = (listed: BrowserTab[] | undefined) => {
    if (!listed) return tabs;
    for (let grew = true; grew;) {
      grew = false;
      for (const entry of listed)
        if (!own.has(entry.id) && entry.opener !== undefined && own.has(entry.opener)) {
          own.add(entry.id);
          grew = true;
        }
    }
    return listed.filter((entry) => own.has(entry.id));
  };

  const toSnapshot = async (
    observation: BrowserObservation,
    asked = 0,
    result?: BrowserResult,
  ): Promise<Snapshot> => {
    tabs = ownTabs((await call("browser_tabs", {})).tabs);
    // An action's result shows the part of a long page where it changed something.
    const part = observation.page ?? asked;
    // A long snapshot comes in parts; the model reads a later one or finds text in all of them.
    const shown = part ? `[Part ${part} of the page]\n` : "";
    const more =
      observation.nextPage !== undefined
        ? `\n[The page continues in part ${observation.nextPage}. Read that part, or find text in the rest.]`
        : "";
    dialog = observation.dialog?.id;
    fileChooser = observation.fileChooser?.id;
    latest = {
      url: observation.url,
      title: observation.title,
      tabs: tabs.map((entry, index) => ({
        index,
        url: entry.url,
        title: entry.title,
        active: entry.id === tab,
      })),
      text:
        (result?.httpStatus
          ? `[HTTP ${result.httpStatus}${result.challenge ? `; challenge: ${result.challenge}` : ""}]\n`
          : result?.challenge
            ? `[Challenge: ${result.challenge}]\n`
            : "") +
        shown +
        observation.text +
        more,
      full: observation.text,
      failedRequests: observation.failedRequests,
      ...(observation.settled === false ? { pending: observation.pending ?? [] } : {}),
      ...(observation.effect ? { effect: observation.effect } : {}),
      ...(observation.dialog
        ? { dialog: { type: observation.dialog.type, message: observation.dialog.message } }
        : {}),
      ...(observation.fileChooser
        ? {
            fileChooser: {
              multiple: observation.fileChooser.multiple,
              ...(observation.fileChooser.origin ? { origin: observation.fileChooser.origin } : {}),
            },
          }
        : {}),
    };
    return latest;
  };

  /** The page last read, without the effect of the action that read it, for a step that did nothing. */
  const unacted = () => latest && { ...latest, effect: undefined };

  const observe = async (part = 0, full = false) => {
    const result = await call("browser_observe", {
      tab,
      ...(part ? { page: part } : {}),
      ...(full ? { full } : {}),
    });
    if (!result.observation) throw new Error(result.message ?? "The page could not be read.");
    return toSnapshot(result.observation, part, result);
  };

  /** The result of an action, as the model reads it: whether it worked and the page after it. */
  const settled = async (result: BrowserResult): Promise<ActResult> => {
    if (result.tab) tab = result.tab;
    const ok = result.status === "succeeded";
    // A failed or uncertain action's observation was taken when it stopped, often before the
    // page it started had rendered; read the page afresh, as the browser service asks before any
    // further input, so the model sees what is there now.
    const snapshot =
      ok && result.observation ? await toSnapshot(result.observation, 0, result) : await observe();
    const browser = { ...startBrowser, ...browserDetailsOf(result) };
    startBrowser = undefined;
    const downloads = downloadsIn(result);
    return {
      ok,
      recovery:
        result.status === "failed" && result.failureCode === "stale_target" ? "observe" : undefined,
      message:
        [
          result.message ?? (ok ? undefined : result.status),
          result.scroll ? `Scroll: ${JSON.stringify(result.scroll)}` : undefined,
        ]
          .filter(Boolean)
          .join("\n") || undefined,
      snapshot,
      browser: Object.keys(browser).length ? browser : undefined,
      ...(downloads.length ? { downloads } : {}),
    };
  };

  const act = (action: CapabilityBrowserAction) => call("browser_act", { tab, action });

  // The page a task opens is a step of its own: its screenshot goes with the first action's result.
  let startBrowser: BrowserDetails | undefined;
  if ("tab" in options.start) {
    // A tab handed over keeps its page, sign-ins and form state; it is read afresh before use.
    tab = options.start.tab;
    own.add(tab);
    await observe();
  } else {
    // A task drives a tab of its own, so tasks running side by side never share one.
    const opened = await call("browser_open", {
      url: options.start.url,
      identity: options.identity ?? "temporary",
      newTab: true,
    });
    if (!opened.tab) throw new Error(opened.message ?? "The start page could not be opened.");
    tab = opened.tab;
    own.add(tab);
    if (opened.observation) await toSnapshot(opened.observation, 0, opened);
    startBrowser = browserDetailsOf(opened);
    // Files downloaded before this session are not its own.
    downloadsIn(opened);
  }

  /** Why the session can no longer drive its tab, when someone else now holds it. */
  const lostControl = async () => {
    const listed = await call("browser_tabs", {}).catch(() => undefined);
    tabs = ownTabs(listed?.tabs);
    const current = tabs.find((entry) => entry.id === tab);
    return current && current.control !== "agent"
      ? `The owner controls tab ${tab} now, so the task stops here.`
      : undefined;
  };

  const perform = async (action: BrowserAction): Promise<ActResult> => {
    switch (action.type) {
      case "navigate":
        return settled(await act({ type: "navigate", url: action.url }));
      case "back":
        return settled(await act({ type: "back" }));
      case "click":
        return settled(
          await act({
            type: "click",
            target: action.ref,
            ...(action.holdMs === undefined ? {} : { holdMs: action.holdMs }),
          }),
        );
      case "hover":
        return settled(await act({ type: "hover", target: action.ref }));
      case "drag":
        return settled(await act({ type: "drag", target: action.ref, to: action.to }));
      case "type":
        return settled(
          action.submit
            ? await call("browser_batch", {
                tab,
                actions: [
                  { type: "fill", target: action.ref, text: action.text },
                  { type: "press", key: "Enter" },
                ],
              })
            : await act({ type: "fill", target: action.ref, text: action.text }),
        );
      case "select":
        return settled(await act({ type: "select", target: action.ref, values: action.values }));
      case "check":
        return settled(await act({ type: "check", target: action.ref, checked: action.checked }));
      case "press":
        return settled(await act({ type: "press", key: keyOf(action.key) }));
      case "upload":
        return settled(
          action.ref
            ? await act({ type: "upload", target: action.ref, artifact: action.artifact })
            : fileChooser
              ? await act({ type: "upload", chooser: fileChooser, artifact: action.artifact })
              : {
                  status: "failed",
                  tab,
                  message:
                    "The page shows no open file chooser. Upload through a file input or an upload button by its ref.",
                },
        );
      case "scroll":
        return settled(
          await act({
            type: "scroll",
            direction: action.direction,
            pixels: action.pixels ?? SCROLL_PIXELS,
            ...(action.ref ? { target: action.ref } : {}),
          }),
        );
      case "click_at":
        if (!screenshot)
          return {
            ok: false,
            message: "Take a screenshot first: a point is read from the newest screenshot.",
            snapshot: unacted() ?? (await observe()),
          };
        return settled(
          await act({
            type: "visual_click",
            screenshot,
            x: action.x,
            y: action.y,
            ...(action.holdMs === undefined ? {} : { holdMs: action.holdMs }),
          }),
        );
      case "dialog":
        if (!dialog)
          return {
            ok: false,
            message: "The page shows no dialog to answer.",
            snapshot: unacted() ?? (await observe()),
          };
        return settled(
          await act({
            type: "dialog",
            dialog,
            accept: action.accept,
            ...(action.text === undefined ? {} : { promptText: action.text }),
          }),
        );
      case "wait":
        if (action.text || action.url || action.ref || action.target || action.settle) {
          const { seconds: _seconds, ref, ...wait } = action;
          return settled(await act({ ...wait, target: ref ?? action.target }));
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(action.seconds ?? 2, LONGEST_WAIT) * 1000),
        );
        return { ok: true, snapshot: await observe() };
      case "handoff": {
        // The owner holds the tab from here, so there is no page to read until it comes back; the
        // snapshot is the page the reason describes.
        const result = await call("browser_handoff", { tab, reason: action.reason });
        if (result.status !== "needs_owner") return settled(result);
        return {
          ok: false,
          message: result.message ?? "Owner control was requested.",
          snapshot: unacted() ?? (await observe()),
          browser: browserDetailsOf(result),
        };
      }
      case "tab": {
        const chosen = tabs[action.index];
        if (!chosen)
          return {
            ok: false,
            message: `There is no tab ${action.index}.`,
            snapshot: unacted() ?? (await observe()),
          };
        tab = chosen.id;
        return { ok: true, snapshot: await observe() };
      }
    }
  };

  /** A key as the browser takes it: Control in a copy, cut or paste shortcut means the platform's. */
  const keyOf = (key: string) => {
    const chord = key.split("+");
    const shortcut =
      /^[acvxzy]$/iu.test(chord.at(-1) ?? "") &&
      chord.slice(0, -1).every((part) => part === "Control" || part === "Shift");
    return shortcut
      ? chord.map((part) => (part === "Control" ? "ControlOrMeta" : part)).join("+")
      : key;
  };

  /** A batch step as the browser takes it, with Enter after a field typed with submit. */
  const batchActions = ({
    action,
    named,
  }: BatchStep): (CapabilityBrowserAction | BrowserNamedBatchAction)[] => {
    const ref = "ref" in action && action.ref ? action.ref : "";
    const on = <Step extends object>(step: Step) =>
      // Each named step was judged by the name asked for; the browser holds it to the element found.
      named ? { ...step, named: { ...named, plain: true } } : { ...step, target: ref };
    switch (action.type) {
      case "click":
      case "hover":
        return [on({ type: action.type })] as (CapabilityBrowserAction | BrowserNamedBatchAction)[];
      case "type":
        return [
          on({ type: "fill" as const, text: action.text }),
          ...(action.submit ? [{ type: "press" as const, key: "Enter" }] : []),
        ] as (CapabilityBrowserAction | BrowserNamedBatchAction)[];
      case "select":
        return [on({ type: "select" as const, values: action.values })] as (
          | CapabilityBrowserAction
          | BrowserNamedBatchAction
        )[];
      case "check":
        return [on({ type: "check" as const, checked: action.checked })] as (
          | CapabilityBrowserAction
          | BrowserNamedBatchAction
        )[];
      case "press":
        return [{ type: "press", key: keyOf(action.key) }];
      default:
        throw new Error(`A batch cannot ${action.type}.`);
    }
  };

  return {
    tab: () => tab,
    latest: () => latest,
    async closeTab(to) {
      await call("browser_release", { tab, disposition: "close" });
      if (!to) return undefined;
      tab = to;
      return observe();
    },
    snapshot: (part, options) => observe(part, options?.full),
    async batch(steps) {
      const actions = steps.flatMap(batchActions);
      return settled(await call("browser_batch", { tab, actions } as BrowserInput));
    },
    async act(action: BrowserAction): Promise<ActResult> {
      try {
        const result = await perform(action);
        const ended = result.ok ? undefined : await lostControl();
        return ended ? { ...result, ended } : result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const ended = await lostControl();
        const shown = unacted();
        if (ended && shown) return { ok: false, message, snapshot: shown, ended };
        // The browser service refuses further input after an action it could not confirm until the
        // page is read again; reading it here lets the next step go ahead instead of failing too.
        const snapshot = await observe().catch(unacted);
        if (!snapshot) throw error;
        return { ok: false, message, snapshot };
      }
    },
    async find(text) {
      const result = await call("browser_observe", { tab, search: text });
      return {
        text: result.observation?.text || result.message || `No line contains "${text}".`,
        url: result.observation?.url,
      };
    },
    async screenshot(options = {}): Promise<Screenshot> {
      const result = await call("browser_observe", {
        tab,
        screenshot: true,
        ...(options.labels ? { labels: true } : {}),
      });
      const image = result.observation?.screenshot;
      if (!image?.data) throw new Error(result.message ?? "The page could not be captured.");
      if (result.observation) await toSnapshot(result.observation, 0, result);
      screenshot = image.id;
      return image;
    },
    async reveal(ref) {
      const result = await call("browser_act", { tab, action: { type: "reveal", target: ref } });
      if (result.observation) await toSnapshot(result.observation, 0, result);
      return result.status === "succeeded";
    },
    async elementAt(x, y) {
      if (!screenshot) return undefined;
      const result = await call("browser_observe", { tab, at: { screenshot, x, y } });
      return result.status === "succeeded" ? result.observation?.elements[0] : undefined;
    },
    // The tab belongs to the conversation's browser; the main model may carry on in it.
    async close() {},
  };
}
