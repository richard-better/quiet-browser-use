import { randomUUID } from "node:crypto";
import type { Page } from "patchright";
import {
  OwnerInputNotDispatchedError,
  ownerInputSchema,
  type BrowserLiveFrame,
  type LiveFramePreview,
  type OwnerInput,
} from "@quietlabs/browser-contract";
import { dispatchOwnerInput, ownerInputPoints } from "./owner-controls";
import {
  captureViewport,
  readViewport,
  Screencast,
  type CssViewport,
  type ScreencastFrame,
  type ScreencastLimits,
  type ScreencastMetadata,
} from "./screencast";

type Binding = {
  revision: number;
  size: string;
  generation: number;
  width: number;
  height: number;
};

/** Compact captures fit a Picture in Picture window, so a backgrounded phone streams far less. */
const captureLimits = {
  full: { maxWidth: 1600, maxHeight: 1200, quality: 70 },
  compact: { maxWidth: 640, maxHeight: 640, quality: 50 },
} satisfies Record<LiveFramePreview, ScreencastLimits>;

type Stream = {
  viewport?: CssViewport;
  viewportAt: number;
  metadataSize?: string;
  revision: number;
  navigatedAt: number;
  acceptedAt: number;
  closed: boolean;
  latest?: BrowserLiveFrame;
  bindings: Map<string, Binding>;
  wake: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  detach: () => void;
  unsubscribe: () => Promise<void>;
  capturing?: Promise<void>;
  generation: () => number;
};

/** Images never enter agent observations, and observing never takes the action lock. */
export class LiveView {
  private readonly streams = new Map<Page, Promise<Stream>>();
  private readonly screencast: Screencast;

  /** Pass the module's shared screencast so live view and the recorder read one stream per page. */
  constructor(screencast: Screencast = new Screencast()) {
    this.screencast = screencast;
  }

  async forget(page: Page) {
    const pending = this.streams.get(page);
    this.streams.delete(page);
    if (!pending) return;
    const stream = await pending.catch(() => undefined);
    if (!stream) return;
    stream.closed = true;
    clearTimeout(stream.timer);
    stream.detach();
    for (const wake of stream.wake) wake();
    await stream.unsubscribe();
  }

  private touch(page: Page, stream: Stream) {
    clearTimeout(stream.timer);
    stream.timer = setTimeout(() => {
      void this.forget(page);
    }, 10_000);
    stream.timer.unref();
  }

  async preview(
    page: Page,
    generation: () => number,
    size: LiveFramePreview = "full",
  ): Promise<BrowserLiveFrame> {
    const session = await page.context().newCDPSession(page);
    let changed = false;
    const navigation = () => {
      changed = true;
    };
    page.on("framenavigated", navigation);
    try {
      const initialGeneration = generation();
      const url = page.url();
      const view = await readViewport(session);
      const data = await captureViewport(session, view, captureLimits[size]);
      const current = await readViewport(session);
      if (
        changed ||
        page.isClosed() ||
        page.url() !== url ||
        current.size !== view.size ||
        generation() !== initialGeneration
      )
        throw new Error("Page changed while capturing preview.");
      return {
        id: randomUUID(),
        data,
        mimeType: "image/jpeg",
        width: view.width,
        height: view.height,
        url,
        generation: initialGeneration,
      };
    } finally {
      page.off("framenavigated", navigation);
      await session.detach().catch(() => {});
    }
  }

  private async publish(
    page: Page,
    stream: Stream,
    data: string,
    revision: number,
    generation: number,
    expected?: { size: string },
    metadata?: ScreencastMetadata,
  ) {
    if (data.length > 8 * 1024 * 1024) throw new Error("Live frame exceeds image size limit.");
    const metadataSize = metadata
      ? JSON.stringify([metadata.deviceWidth, metadata.deviceHeight, metadata.pageScaleFactor])
      : undefined;
    const viewport =
      metadataSize &&
      metadataSize === stream.metadataSize &&
      stream.viewport &&
      performance.now() - stream.viewportAt < 1000
        ? stream.viewport
        : await this.screencast.viewport(page);
    if (
      viewport.width < 1 ||
      viewport.height < 1 ||
      viewport.width > 16384 ||
      viewport.height > 16384
    )
      return;
    if (expected && expected.size !== viewport.size) return;
    if (metadata && (metadata.timestamp ?? 0) < stream.navigatedAt) return;
    if (stream.closed || revision !== stream.revision || generation !== stream.generation()) return;
    if (stream.viewport !== viewport) stream.viewportAt = performance.now();
    stream.viewport = viewport;
    stream.metadataSize = metadataSize;
    const frame: BrowserLiveFrame = {
      id: randomUUID(),
      data,
      mimeType: "image/jpeg",
      width: viewport.width,
      height: viewport.height,
      url: page.url(),
      generation,
    };
    stream.bindings.set(frame.id, {
      revision,
      size: viewport.size,
      generation,
      width: frame.width,
      height: frame.height,
    });
    // Retain about 24 seconds of metadata at the maximum frame rate for held pointer input.
    if (stream.bindings.size > 600) stream.bindings.delete(stream.bindings.keys().next().value!);
    stream.latest = frame;
    for (const wake of stream.wake) wake();
  }

  /** Painted frames only; screenshot fallbacks are taken on demand in `frame`. */
  private receive(page: Page, stream: Stream, frame: ScreencastFrame) {
    if (!frame.metadata) return;
    if (stream.capturing || stream.closed || performance.now() - stream.acceptedAt < 40) return;
    stream.acceptedAt = performance.now();
    stream.capturing = this.publish(
      page,
      stream,
      frame.data.toString("base64"),
      stream.revision,
      stream.generation(),
      undefined,
      frame.metadata,
    )
      .catch(() => {})
      .finally(() => {
        stream.capturing = undefined;
      });
  }

  private async start(page: Page, generation: () => number): Promise<Stream> {
    const stream: Stream = {
      viewportAt: 0,
      revision: 0,
      navigatedAt: 0,
      acceptedAt: 0,
      closed: false,
      bindings: new Map(),
      wake: new Set(),
      detach: () => {},
      unsubscribe: async () => {},
      generation,
    };
    const navigation = () => {
      stream.revision++;
      stream.navigatedAt = Date.now() / 1000;
      stream.latest = undefined;
      stream.metadataSize = undefined;
      stream.viewport = undefined;
      stream.bindings.clear();
    };
    page.on("framenavigated", navigation);
    stream.detach = () => {
      page.off("framenavigated", navigation);
    };
    try {
      stream.unsubscribe = await this.screencast.subscribe(
        page,
        captureLimits.full,
        (frame) => this.receive(page, stream, frame),
        () => {
          void this.forget(page);
        },
      );
    } catch (error) {
      stream.detach();
      throw error;
    }
    this.touch(page, stream);
    return stream;
  }

  async frame(page: Page, generation: () => number, after?: string): Promise<BrowserLiveFrame> {
    let pending = this.streams.get(page);
    if (!pending) {
      pending = this.start(page, generation);
      this.streams.set(page, pending);
    }
    let stream: Stream;
    try {
      stream = await pending;
    } catch (error) {
      if (this.streams.get(page) === pending) this.streams.delete(page);
      throw error;
    }
    this.touch(page, stream);
    if (stream.latest?.generation !== generation()) stream.latest = undefined;
    if (stream.latest && stream.latest.id === after) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          stream.wake.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 800);
        stream.wake.add(done);
      });
    }
    if (stream.closed || page.isClosed()) throw new Error("Live browser view is closed.");
    for (
      let attempt = 0;
      attempt < 3 && (!stream.latest || stream.latest.id === after);
      attempt++
    ) {
      if (stream.closed || page.isClosed()) throw new Error("Live browser view is closed.");
      if (!stream.capturing) {
        stream.capturing = (async () => {
          const revision = stream.revision;
          const currentGeneration = generation();
          const view = await this.screencast.viewport(page);
          const data = await this.screencast.screenshot(page, view, captureLimits.full);
          await this.publish(page, stream, data, revision, currentGeneration, view);
        })().finally(() => {
          stream.capturing = undefined;
        });
      }
      await stream.capturing;
    }
    if (!stream.latest) throw new Error("Page changed while capturing live view.");
    return stream.latest;
  }

  async input(
    page: Page,
    generation: number,
    frame: string,
    input: OwnerInput,
    checkOwner: () => void,
  ) {
    const action = ownerInputSchema.parse(input);
    try {
      checkOwner();
      const stream = await this.streams.get(page);
      const binding = stream?.bindings.get(frame);
      if (
        !stream ||
        stream.closed ||
        !binding ||
        binding.generation !== generation ||
        binding.revision !== stream.revision
      )
        throw new Error("Stale live frame.");
      if (action.type === "click" || action.type === "drag") {
        const view = await this.screencast.viewport(page);
        if (binding.size !== view.size) {
          stream.metadataSize = undefined;
          stream.viewport = undefined;
          stream.latest = undefined;
          throw new Error("Live viewport resized.");
        }
      }
      checkOwner();
      if (stream.closed || binding.revision !== stream.revision)
        throw new Error("Live page changed.");
      const points = ownerInputPoints(action);
      if (points.some((point) => point.x >= binding.width || point.y >= binding.height))
        throw new Error("Input outside viewport.");
    } catch {
      throw new OwnerInputNotDispatchedError();
    }
    await dispatchOwnerInput(page, action);
  }
}
