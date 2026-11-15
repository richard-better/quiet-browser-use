import type { CDPSession, Page } from "patchright";

export type ScreencastLimits = { maxWidth: number; maxHeight: number; quality: number };

export type ScreencastMetadata = {
  pageScaleFactor: number;
  deviceWidth: number;
  deviceHeight: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
  timestamp?: number;
};

export type ScreencastFrame = {
  data: Buffer;
  /** Date.now() when Quiet received the frame. */
  at: number;
  /**
   * When the frame was captured, never later than `at`. A frame captured while recording was
   * paused can arrive after it resumes; this is what tells it apart.
   */
  capturedAt: number;
  /**
   * Whether `capturedAt` is when the capture happened. Chromium's timestamp and a screenshot's
   * start are exact; without a timestamp it is only the arrival time, which says nothing about
   * when the page was painted.
   */
  capturedAtExact: boolean;
  width: number;
  height: number;
  /** Present for frames Chromium painted; absent for screenshot fallbacks. */
  metadata?: ScreencastMetadata;
};

export type CssViewport = { width: number; height: number; size: string; x: number; y: number };

/** Chromium's screencast size cap; larger requests are clamped to it. */
const maxScreencast = { maxWidth: 1600, maxHeight: 1200 };
/** A tab Chromium stops painting sends no frames, so a screenshot fills in after this idle time. */
const fallbackIdleMs = 1000;
const fallbackCheckMs = 500;

type Subscriber = {
  limits: ScreencastLimits;
  onFrame: (frame: ScreencastFrame) => void;
  onClose?: () => void;
};

/**
 * One CDP screencast per page, shared by every subscriber. Chromium only paints frames for
 * visible, changing tabs, so the producer also takes screenshots when a page goes quiet; every
 * subscriber sees the same frames, including background and static tabs.
 */
export class Screencast {
  private readonly producers = new Map<Page, Promise<Producer>>();

  /**
   * Attaches a subscriber. The first subscriber starts the CDP screencast; a subscriber asking
   * for larger limits restarts it. The returned function detaches the subscriber, and the
   * screencast stops with the last one. `onClose` runs if the page closes or `forget` is called
   * while the subscriber is still attached. `onFrame` must not throw.
   */
  async subscribe(
    page: Page,
    limits: ScreencastLimits,
    onFrame: (frame: ScreencastFrame) => void,
    onClose?: () => void,
  ): Promise<() => Promise<void>> {
    const subscriber: Subscriber = { limits, onFrame, onClose };
    const found = await this.producerFor(page);
    try {
      return await found.add(subscriber);
    } catch (error) {
      // The last subscriber of this producer can leave while the lookup above is pending. Stopping
      // the producer already removed its entry, so one retry gets a fresh producer.
      if (!found.isClosed) throw error;
      return (await this.producerFor(page)).add(subscriber);
    }
  }

  /** Stops the page's screencast and detaches every subscriber, as when the page is closed. */
  async forget(page: Page) {
    const pending = this.producers.get(page);
    if (!pending) return;
    this.producers.delete(page);
    const producer = await pending.catch(() => undefined);
    await producer?.stop();
  }

  /** Reads the CSS viewport over the page's shared session. Requires an active subscriber. */
  async viewport(page: Page): Promise<CssViewport> {
    return readViewport((await this.active(page)).session);
  }

  /** Captures the viewport as base64 JPEG over the shared session. Requires an active subscriber. */
  async screenshot(page: Page, view: CssViewport, limits: ScreencastLimits): Promise<string> {
    return captureViewport((await this.active(page)).session, view, limits);
  }

  private async producerFor(page: Page): Promise<Producer> {
    let pending = this.producers.get(page);
    if (!pending) {
      const created: Promise<Producer> = Producer.start(page, () => {
        if (this.producers.get(page) === created) this.producers.delete(page);
      });
      pending = created;
      this.producers.set(page, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (this.producers.get(page) === pending) this.producers.delete(page);
      throw error;
    }
  }

  private async active(page: Page) {
    const pending = this.producers.get(page);
    if (!pending) throw new Error("Page is not being captured.");
    return pending;
  }
}

class Producer {
  readonly session: CDPSession;
  private readonly page: Page;
  private readonly onStop: () => void;
  private readonly subscribers = new Set<Subscriber>();
  /** Limits Chromium was last started with. They only grow while the screencast runs. */
  private started?: ScreencastLimits;
  /** Serializes start and restart, so a stop never races a start. */
  private control: Promise<void> = Promise.resolve();
  private closed = false;
  private lastFrameAt = Date.now();
  private fallback?: Promise<void>;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly onFrame = (event: {
    data: string;
    sessionId: number;
    metadata: ScreencastMetadata;
  }) => {
    void this.session
      .send("Page.screencastFrameAck", { sessionId: event.sessionId })
      .catch(() => {});
    if (this.closed) return;
    const data = Buffer.from(event.data, "base64");
    const size = jpegSize(data);
    if (!size) return;
    const at = Date.now();
    // Chromium stamps the frame's swap time in seconds since the epoch.
    const stamp = event.metadata.timestamp;
    const swapped = stamp ? stamp * 1000 : at;
    this.deliver({
      data,
      at,
      capturedAt: Math.min(swapped, at),
      capturedAtExact: Boolean(stamp),
      ...size,
      metadata: event.metadata,
    });
  };
  private readonly close = () => {
    void this.stop();
  };

  private constructor(page: Page, session: CDPSession, onStop: () => void) {
    this.page = page;
    this.session = session;
    this.onStop = onStop;
    session.on("Page.screencastFrame", this.onFrame);
    page.on("close", this.close);
    this.timer = setInterval(() => this.checkFallback(), fallbackCheckMs);
    this.timer.unref();
  }

  static async start(page: Page, onStop: () => void) {
    const session = await page.context().newCDPSession(page);
    return new Producer(page, session, onStop);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async add(subscriber: Subscriber): Promise<() => Promise<void>> {
    if (this.closed) throw new Error("Page screencast is closed.");
    this.subscribers.add(subscriber);
    await this.reconcile();
    return () => this.remove(subscriber);
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.page.off("close", this.close);
    this.session.off("Page.screencastFrame", this.onFrame);
    this.onStop();
    const remaining = [...this.subscribers];
    this.subscribers.clear();
    for (const subscriber of remaining) subscriber.onClose?.();
    await this.control;
    await this.session.send("Page.stopScreencast").catch(() => {});
    await this.session.detach().catch(() => {});
  }

  private async remove(subscriber: Subscriber) {
    if (!this.subscribers.delete(subscriber)) return;
    if (this.subscribers.size === 0) await this.stop();
  }

  private deliver(frame: ScreencastFrame) {
    this.lastFrameAt = Date.now();
    for (const subscriber of this.subscribers) subscriber.onFrame(frame);
  }

  private checkFallback() {
    if (this.closed || this.fallback || !this.started) return;
    if (Date.now() - this.lastFrameAt < fallbackIdleMs) return;
    this.fallback = this.captureFallback(this.started).finally(() => {
      this.fallback = undefined;
    });
  }

  private async captureFallback(limits: ScreencastLimits) {
    const capturedAt = Date.now();
    try {
      const view = await readViewport(this.session);
      const data = Buffer.from(await captureViewport(this.session, view, limits), "base64");
      const size = jpegSize(data);
      if (size && !this.closed)
        this.deliver({ data, at: Date.now(), capturedAt, capturedAtExact: true, ...size });
    } catch {
      // The page navigated or closed mid-capture; the next idle check tries again.
    }
  }

  private reconcile() {
    this.control = this.control.then(() => this.apply()).catch(() => {});
    return this.control;
  }

  private async apply() {
    if (this.closed || this.subscribers.size === 0) return;
    let wanted: ScreencastLimits = { maxWidth: 1, maxHeight: 1, quality: 1 };
    for (const { limits } of this.subscribers) {
      wanted = {
        maxWidth: Math.max(wanted.maxWidth, Math.min(limits.maxWidth, maxScreencast.maxWidth)),
        maxHeight: Math.max(wanted.maxHeight, Math.min(limits.maxHeight, maxScreencast.maxHeight)),
        quality: Math.max(wanted.quality, limits.quality),
      };
    }
    const current = this.started;
    if (
      current &&
      current.maxWidth >= wanted.maxWidth &&
      current.maxHeight >= wanted.maxHeight &&
      current.quality >= wanted.quality
    )
      return;
    const next = current
      ? {
          maxWidth: Math.max(current.maxWidth, wanted.maxWidth),
          maxHeight: Math.max(current.maxHeight, wanted.maxHeight),
          quality: Math.max(current.quality, wanted.quality),
        }
      : wanted;
    if (current) await this.session.send("Page.stopScreencast").catch(() => {});
    this.started = next;
    await this.session
      .send("Page.startScreencast", { format: "jpeg", everyNthFrame: 1, ...next })
      .catch(() => {});
  }
}

export async function readViewport(session: CDPSession): Promise<CssViewport> {
  const result = await session.send("Page.getLayoutMetrics");
  const view = result.cssVisualViewport;
  if (
    view.clientWidth < 1 ||
    view.clientHeight < 1 ||
    view.clientWidth > 16384 ||
    view.clientHeight > 16384
  )
    throw new Error("Live browser viewport is outside supported bounds.");
  return {
    width: view.clientWidth,
    height: view.clientHeight,
    size: JSON.stringify([view.clientWidth, view.clientHeight, view.scale]),
    x: view.pageX,
    y: view.pageY,
  };
}

export async function captureViewport(
  session: CDPSession,
  view: CssViewport,
  limits: ScreencastLimits,
): Promise<string> {
  const screenshot = await session.send("Page.captureScreenshot", {
    format: "jpeg",
    quality: limits.quality,
    clip: {
      x: view.x,
      y: view.y,
      width: view.width,
      height: view.height,
      scale: Math.min(1, limits.maxWidth / view.width, limits.maxHeight / view.height),
    },
    captureBeyondViewport: false,
  });
  if (screenshot.data.length > 8 * 1024 * 1024)
    throw new Error("Live frame exceeds image size limit.");
  return screenshot.data;
}

/** Reads the pixel size from the first start-of-frame marker of a JPEG. */
function jpegSize(bytes: Buffer): { width: number; height: number } | undefined {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!;
    if (marker >= 0xc0 && marker <= 0xc3) {
      if (offset + 9 > bytes.length) return undefined;
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}
