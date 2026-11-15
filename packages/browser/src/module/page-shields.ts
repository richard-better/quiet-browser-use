import {
  PlaywrightBlocker,
  Request as FilterRequest,
  type PlaywrightRequestType,
} from "@ghostery/adblocker-playwright";
import type { BrowserContext, Frame, Page, Route } from "patchright";

/** The Playwright frame type the blocker's cosmetic filtering takes. */
type PlaywrightFrame = Parameters<PlaywrightBlocker["onFrameNavigated"]>[0];

export { PlaywrightBlocker };

const playwrightRequestTypes = new Set<string>([
  "document",
  "eventsource",
  "fetch",
  "font",
  "image",
  "manifest",
  "media",
  "other",
  "script",
  "stylesheet",
  "texttrack",
  "websocket",
  "xhr",
] satisfies PlaywrightRequestType[]);
function isRequestType(type: string): type is PlaywrightRequestType {
  return playwrightRequestTypes.has(type);
}
function requestType(type: string): PlaywrightRequestType {
  return isRequestType(type) ? type : "other";
}

/** The document a request is made for: the nearest frame with a web address. */
function sourceUrl(frame: Frame | null) {
  for (; frame; frame = frame.parentFrame()) if (frame.url().startsWith("http")) return frame.url();
  return "";
}

/**
 * The connection a page sees in place of the one Chromium detects. Chromium in a sandbox has no
 * network interface and browses through a proxy, so it believes it is offline and sites that check
 * `navigator.onLine` discard the answers they fetched. Throughput of -1 leaves the page offline.
 */
const ONLINE = {
  offline: false,
  latency: 0,
  downloadThroughput: 125_000_000,
  uploadThroughput: 125_000_000,
  connectionType: "ethernet",
} as const;

/**
 * Filters the pages of browser contexts the browser service owns: ad and tracker requests are not
 * made, their frames are hidden, cosmetic filters hide ad slots, and optionally cookie banners
 * are answered. Those pages also see themselves as online. Tabs in the owner's own Chrome never
 * pass through here.
 */
export class PageShields {
  private readonly protectedContexts = new WeakSet<BrowserContext>();
  private readonly online = new WeakMap<Page, Promise<void>>();

  constructor(private readonly options: { adBlocker?: PlaywrightBlocker }) {}

  async protect(context: BrowserContext) {
    if (this.protectedContexts.has(context)) return;
    this.protectedContexts.add(context);
    const { adBlocker } = this.options;
    if (adBlocker) await context.route("**/*", (route) => this.filter(adBlocker, route));
    const watch = (page: Page) => this.watch(page);
    context.on("page", watch);
    for (const page of context.pages()) watch(page);
  }

  /** Resolves once `page` sees itself as online, so a navigation after it starts that way. */
  async ready(page: Page) {
    await this.online.get(page);
  }

  private async reportOnline(page: Page) {
    try {
      // The session stays open for the page's life: the override ends with it.
      const session = await page.context().newCDPSession(page);
      await session.send("Network.overrideNetworkState", ONLINE);
    } catch {
      // The page closed first, or a browser too old for the override keeps its own answer.
    }
  }

  private watch(page: Page) {
    this.online.set(page, this.reportOnline(page));
    const { adBlocker } = this.options;
    if (!adBlocker) return;
    page.on("framenavigated", (frame) => {
      if (!frame.url().startsWith("http")) return;
      void this.hideAds(adBlocker, frame);
    });
  }

  private async hideAds(adBlocker: PlaywrightBlocker, frame: Frame) {
    try {
      // Cosmetic filters read the DOM for the ids and classes they hide, so they wait for it.
      await frame.waitForLoadState("domcontentloaded");
      // SAFETY: patchright's Frame is Playwright's with extra evaluation options.
      await adBlocker.onFrameNavigated(frame as PlaywrightFrame);
    } catch {
      // The frame navigated again or was detached before its DOM was ready.
    }
  }

  private async filter(adBlocker: PlaywrightBlocker, route: Route) {
    const request = route.request();
    let blocked: { frame?: Frame } | undefined;
    try {
      const frame = request.frame();
      const type = requestType(request.resourceType());
      const subframe = type === "document" && frame.parentFrame() !== null;
      // Never block the page itself, only what it loads.
      if (type !== "document" || subframe) {
        const { redirect, match } = adBlocker.match(
          FilterRequest.fromRawDetails({
            url: request.url(),
            // A frame's own navigation is made for the document that holds it.
            sourceUrl: sourceUrl(subframe ? frame.parentFrame() : frame),
            type: subframe ? "sub_frame" : type,
          }),
        );
        if (redirect) {
          const base64 = redirect.contentType.endsWith(";base64");
          await route.fulfill({
            body: base64 ? Buffer.from(redirect.body, "base64") : redirect.body,
            contentType: base64 ? redirect.contentType.slice(0, -7) : redirect.contentType,
          });
          return;
        }
        if (match) blocked = subframe ? { frame } : {};
      }
    } catch {
      // A request without a frame, such as a service worker's, is not filtered.
    }
    if (!blocked) {
      await route.continue().catch(() => {});
      return;
    }
    await route.abort("blockedbyclient").catch(() => {});
    // A blocked frame would show Chrome's error page, which the model has no use for.
    await blocked.frame
      ?.frameElement()
      .then(async (element) => {
        try {
          await element.evaluate((node) => {
            if (node instanceof HTMLElement) node.style.setProperty("display", "none", "important");
          });
        } finally {
          await element.dispose();
        }
      })
      .catch(() => {});
  }
}
