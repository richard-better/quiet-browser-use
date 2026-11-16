import type { CredentialRedaction } from "../credential-redaction";
import type { Browser, Frame, Page } from "patchright";
import {
  BROWSER_ARTIFACT_MAX_BYTES,
  type BrowserArtifact,
  type BrowserEvidenceKind,
} from "@quietlabs/browser-contract";
import type { ScreencastFrame, Screencast, ScreencastLimits } from "../live/screencast";
import { encodeVideo, withDeadline, type EncodedVideo, type EncodeFrame } from "./encoder";
import { FrameBudget, FrameBuffer, type EvidenceFrame } from "./frames";
import { NetworkLog, type HarFile } from "./network-log";
import type { Scrubber } from "../../scrubber";

/** The screencast size evidence asks for; the producer may send larger frames for live view. */
export const RECORDING_LIMITS: ScreencastLimits = { maxWidth: 1280, maxHeight: 960, quality: 60 };
/** One bundle per tab in this window, so a page that fails over and over saves once. */
const BUNDLE_INTERVAL_MS = 60_000;
const BUNDLES_PER_TASK = 5;
/** A save whose video is not ready in this time keeps its HAR and skips the video. */
const VIDEO_WAIT_MS = 30_000;
/** Encodes waiting or running at once. Each holds its window's frames, so saves past this skip the video. */
const MAX_PENDING_ENCODES = 3;
const HALF_BITRATE = 1_000_000;
/** How long the encoder browser and page get to open; one that misses it is closed when it opens. */
const ENCODER_OPEN_MS = 15_000;
/** How long the encoder browser stays open after its last encode, for the saves that come in bursts. */
const ENCODER_IDLE_MS = 60_000;
/** How long close waits for a running encode or an open to stop before it returns anyway. */
const CLOSE_WAIT_MS = 5_000;
/** Chromium's capture-to-arrival delay is far below this; frames that arrive sooner may predate a resume. */
const UNSTAMPED_FRAME_GRACE_MS = 500;
const ENCODER_ORIGIN = "https://encoder.invalid";

export type EvidenceEncoder = typeof encodeVideo;
/**
 * A browser of the recorder's own, never the agent's: its encoder page would otherwise be a tab
 * the agent's browser lists, and a window on the screen of a headed one.
 */
export type EncoderBrowser = Pick<Browser, "newPage" | "close">;
/** The tab fields the recorder reads. */
export type RecordedTab = {
  id: string;
  page: Page;
  control: "agent" | "pausing" | "owner" | "released";
};
/** The task fields the recorder reads: its secrets are redacted from every entry. */
export type RecordedTask = { closed: boolean; secrets: CredentialRedaction };
export type EvidenceReason = "failed" | "uncertain" | "handoff";

/** A sensitive-mutation scope: `typed` after each sensitive input, `release` once the fill is over. */
export type SensitiveScope = { typed(): Promise<void>; release(): void };

/** What a tab's window held at one moment, copied so a save can happen after control moves. */
export type EvidenceWindow = {
  at: number;
  frames: EvidenceFrame[];
  har?: HarFile;
  credentialRevision: number;
};

export type EvidenceRecorderOptions<T extends RecordedTask> = {
  screencast: Pick<Screencast, "subscribe">;
  /**
   * Starts the headless browser videos are encoded in. It starts on the first save that has
   * frames, closes after a minute without one, and closes with the recorder. Without it, saves
   * keep their network log and no video.
   */
  openEncoderBrowser?: () => Promise<EncoderBrowser>;
  /**
   * Writes a finished file into the task, as the module's other artifacts are written. The kind
   * is kept with the artifact so later results can say what the file is.
   */
  store(
    task: T,
    file: { name: string; bytes: Buffer; mediaType: string; evidence: BrowserEvidenceKind },
  ): Promise<BrowserArtifact>;
  /** Removes an artifact `store` wrote for a save that was abandoned while it was being written. */
  discard(task: T, artifact: BrowserArtifact): Promise<void>;
  /** The document a page holds now, or undefined when the page cannot say. */
  documentOf(page: Page): Promise<number | undefined>;
  encode?: EvidenceEncoder;
  /** Scrubs the URLs and header values of the network log. */
  scrubber: Scrubber;
  now?: () => number;
};

type Recording<T extends RecordedTask> = {
  task: T;
  page: Page;
  frames: FrameBuffer;
  network: NetworkLog;
  stopNetwork: () => void;
  stopFrames?: () => Promise<void>;
  paused?: PauseState;
  /** When the last pause ended, on the recorder's clock; frames captured before it are dropped. */
  resumedAt?: number;
  forgotten: boolean;
};

type PauseState = {
  owner: boolean;
  /** Sensitive-mutation scopes still open; the tab never resumes while one is. */
  sensitive: number;
  /** A sensitive scope has run, or owner input reached the tab; its end waits for a new document. */
  credentials: boolean;
  /** Owner input reached the tab while it was held; its end then waits for a new document too. */
  typed: boolean;
  /** The main frame's document when the latest hold ended; only a different one lifts the pause. */
  document?: number;
  /** The document the latest sensitive input landed in, recorded as each input finishes. */
  input?: number;
  /** Identifies the latest document read, so an older read that finishes late is ignored. */
  marker?: object;
  unwatch?: () => void;
};

/**
 * Keeps a rolling window of each agent-controlled managed tab (screencast frames and redacted
 * network entries) and saves it as evidence when an operation fails. Owner Chrome is never
 * recorded, nothing is kept while the owner controls a tab or during credential entry, and every
 * save reserves its quota before any encoding starts.
 */
export class EvidenceRecorder<T extends RecordedTask = RecordedTask> {
  private readonly recordings = new Map<Page, Recording<T>>();
  private readonly budget = new FrameBudget();
  private readonly lastBundle = new WeakMap<RecordedTab, number>();
  private readonly bundleCount = new WeakMap<T, number>();
  /** Encodes queued or running, each told to stop when the recorder closes. */
  private readonly jobs = new Set<AbortController>();
  private readonly encode: EvidenceEncoder;
  private readonly now: () => number;
  private encoderBrowser?: EncoderBrowser;
  private encoderPage?: Page;
  /** Closes the encoder browser once no encode has used it for `ENCODER_IDLE_MS`. */
  private idle?: ReturnType<typeof setTimeout>;
  private opening?: Promise<{ browser: EncoderBrowser; page: Page }>;
  /** Encodes run one at a time on the encoder page; each waits for the one before it. */
  private queue: Promise<void> = Promise.resolve();
  private pendingEncodes = 0;
  private closed = false;

  constructor(private readonly options: EvidenceRecorderOptions<T>) {
    this.encode = options.encode ?? encodeVideo;
    this.now = options.now ?? Date.now;
  }

  /**
   * Starts recording an agent-controlled managed tab. Idempotent; owner Chrome tabs and tabs the
   * owner holds are never recorded. The screencast subscription is made in the background, and a
   * page that cannot be captured still keeps its network entries.
   */
  track(task: T, tab: RecordedTab): void {
    if (this.closed || task.closed || tab.control !== "agent") return;
    const page = tab.page;
    if (task.secrets.size > 0 || this.recordings.has(page)) return;
    const recording: Recording<T> = {
      task,
      page,
      frames: this.budget.buffer(),
      network: new NetworkLog(() => task.secrets.networkValues(), {
        scrubber: this.options.scrubber,
        now: this.now,
      }),
      stopNetwork: () => {},
      forgotten: false,
    };
    this.recordings.set(page, recording);
    recording.stopNetwork = recording.network.attach(page, () => recording.frames.epoch);
    this.options.screencast
      .subscribe(
        page,
        RECORDING_LIMITS,
        (frame) => this.receive(recording, frame),
        () => void this.forget(page),
      )
      .then(
        (stop) => {
          if (this.recordings.get(page) === recording) recording.stopFrames = stop;
          else void stop();
        },
        () => {},
      );
  }

  /** A newly known credential revokes every older task-tab evidence window. */
  credentialsChanged(task: T) {
    for (const recording of this.recordings.values()) {
      if (recording.task !== task) continue;
      this.advance(recording);
      recording.paused ??= { owner: false, sensitive: 0, credentials: true, typed: false };
      recording.paused.credentials = true;
      void this.holdForNewDocument(recording, recording.paused);
    }
  }

  /**
   * Stops buffering the tab and clears its window until the agent regains it. Owner input that
   * reaches the tab holds the pause for a new document too; see `ownerInput`.
   */
  pause(tab: RecordedTab): void {
    const recording = this.recordings.get(tab.page);
    if (!recording) return;
    if (!recording.paused) {
      recording.paused = { owner: false, sensitive: 0, credentials: false, typed: false };
      this.advance(recording);
    }
    recording.paused.owner = true;
  }

  /**
   * Opens a sensitive-mutation scope, such as a credential fill. The tab stays paused until the
   * scope is released, then until the main frame is a different document from the one that
   * received the last input. Call `typed` after each sensitive input: a submit that navigates away
   * after the last input then lifts the pause, while a navigation during the fill does not.
   */
  beginSensitive(tab: RecordedTab): SensitiveScope {
    const recording = this.recordings.get(tab.page);
    if (!recording) return { typed: async () => {}, release: () => {} };
    if (!recording.paused) {
      recording.paused = { owner: false, sensitive: 0, credentials: false, typed: false };
      this.advance(recording);
    }
    const state = recording.paused;
    if (state.sensitive === 0) state.input = undefined;
    state.sensitive++;
    state.credentials = true;
    this.watch(recording, state);
    let open = true;
    return {
      typed: async () => {
        const document = await this.options.documentOf(recording.page);
        if (open) state.input = document;
      },
      release: () => {
        if (!open) return;
        open = false;
        state.sensitive--;
        if (state.sensitive === 0) void this.settle(recording, state);
      },
    };
  }

  /** Ends a scope's hold on the document its last input landed in, or on the current one if none did. */
  private async settle(recording: Recording<T>, state: PauseState): Promise<void> {
    if (state.input === undefined) {
      await this.holdForNewDocument(recording, state);
    } else {
      state.marker = undefined;
      state.document = state.input;
    }
    await this.lift(recording);
  }

  /** Lifts the pause on main-frame navigations, which then confirm the document before resuming. */
  private watch(recording: Recording<T>, state: PauseState): void {
    if (state.unwatch) return;
    const { page } = recording;
    const navigated = (frame: Frame) => {
      if (frame === page.mainFrame()) void this.lift(recording);
    };
    page.on("framenavigated", navigated);
    state.unwatch = () => page.off("framenavigated", navigated);
  }

  /**
   * Marks the main frame's current document as the one a hold ended on. Resume then needs a
   * different document. Every call reads the document again, so an earlier marker never ends a
   * later hold, and the marker is undefined while the read is pending, which keeps the pause.
   */
  private async holdForNewDocument(recording: Recording<T>, state: PauseState): Promise<void> {
    this.watch(recording, state);
    const { page } = recording;
    const marker = {};
    state.marker = marker;
    state.document = undefined;
    const document = await this.options.documentOf(page);
    if (state.marker === marker) state.document = document;
  }

  /**
   * Owner input is about to reach the tab. Its fields may still hold what the owner typed when
   * control comes back, so the pause that follows waits for a new document, as credential entry
   * does.
   */
  ownerInput(tab: RecordedTab): void {
    const state = this.recordings.get(tab.page)?.paused;
    if (state?.owner) state.typed = true;
  }

  /**
   * The agent regained control: lifts the owner pause, then any credential pause that is over. A
   * tab the owner typed in holds until the main frame is a new document, since the typed values
   * may still be on screen.
   */
  async resume(tab: RecordedTab): Promise<void> {
    const recording = this.recordings.get(tab.page);
    const state = recording?.paused;
    if (!recording || !state) return;
    state.owner = false;
    if (state.typed) await this.holdForNewDocument(recording, state);
    await this.lift(recording);
  }

  /**
   * The window as it is now, copied. Empty while paused, so nothing from an owner or credential
   * period can be saved. Undefined for a tab that is not recorded.
   */
  freeze(tab: RecordedTab): EvidenceWindow | undefined {
    const recording = this.recordings.get(tab.page);
    if (!recording) return undefined;
    const at = this.now();
    if (recording.paused)
      return { at, frames: [], credentialRevision: recording.task.secrets.revision };
    return {
      at,
      frames: recording.frames.take(at),
      har: recording.network.toHar(at),
      credentialRevision: recording.task.secrets.revision,
    };
  }

  /**
   * Writes the tab's evidence as task artifacts and returns them. The bundle quota is reserved
   * before anything is encoded, and a reservation stays used even if encoding then fails. Frozen
   * windows come from `freeze` taken before control moved; without one the window is taken now.
   */
  async save(
    task: T,
    tab: RecordedTab,
    frozen: EvidenceWindow | undefined,
    reason: EvidenceReason,
    signal?: AbortSignal,
  ): Promise<BrowserArtifact[]> {
    if (this.closed || task.closed) return [];
    const window = frozen ?? this.freeze(tab);
    if (!window || window.credentialRevision !== task.secrets.revision) return [];
    const har = window.har && window.har.log.entries.length > 0 ? window.har : undefined;
    if (window.frames.length === 0 && !har) return [];
    if (!this.reserve(task, tab, this.now())) return [];
    const stamp = new Date(window.at).toISOString().replace(/[:.]/g, "-");
    const video =
      window.frames.length > 0 ? await this.encodeVideo(window.frames, signal) : undefined;
    if (window.credentialRevision !== task.secrets.revision) return [];
    const artifacts: BrowserArtifact[] = [];
    if (video) {
      const extension = video.mediaType === "video/mp4" ? "mp4" : "webm";
      const saved = await this.keep(
        task,
        {
          name: `browser-recording-${tab.id}-${stamp}.${extension}`,
          bytes: video.bytes,
          mediaType: video.mediaType,
          evidence: "recording",
        },
        signal,
        window.credentialRevision,
      );
      if (saved) artifacts.push(saved);
    }
    if (har) {
      har.log.comment = `Saved after ${reason}. ${har.log.comment}`;
      const bytes = Buffer.from(JSON.stringify(har));
      if (bytes.length <= BROWSER_ARTIFACT_MAX_BYTES) {
        const log = await this.keep(
          task,
          {
            name: `browser-network-${tab.id}-${stamp}.har`,
            bytes,
            mediaType: "application/json",
            evidence: "network-log",
          },
          signal,
          window.credentialRevision,
        );
        if (log) artifacts.push(log);
      }
    }
    if (window.credentialRevision !== task.secrets.revision) {
      await Promise.all(artifacts.map((artifact) => this.options.discard(task, artifact)));
      return [];
    }
    return artifacts;
  }

  /**
   * Stores one file unless the save was abandoned. A save abandoned while `store` runs removes the
   * file again, so an evidence result the caller has already left cannot stay in the task.
   */
  private async keep(
    task: T,
    file: { name: string; bytes: Buffer; mediaType: string; evidence: BrowserEvidenceKind },
    signal: AbortSignal | undefined,
    credentialRevision: number,
  ): Promise<BrowserArtifact | undefined> {
    if (signal?.aborted || credentialRevision !== task.secrets.revision) return undefined;
    const artifact = await this.options.store(task, file);
    if (!signal?.aborted && credentialRevision === task.secrets.revision) return artifact;
    await this.options.discard(task, artifact);
    return undefined;
  }

  /** Stops recording the page; its window and network entries are dropped. */
  async forget(page: Page): Promise<void> {
    const recording = this.recordings.get(page);
    if (!recording) return;
    this.recordings.delete(page);
    recording.forgotten = true;
    recording.paused?.unwatch?.();
    recording.stopNetwork();
    recording.frames.dispose();
    await recording.stopFrames?.();
  }

  /** Stops every recording and closes the encoder browser. */
  async close(): Promise<void> {
    this.closed = true;
    for (const page of this.recordings.keys()) await this.forget(page);
    // Queued encodes give up when their turn comes; the running one is told to stop between batches.
    for (const job of this.jobs) job.abort();
    clearTimeout(this.idle);
    await settleWithin(this.queue, CLOSE_WAIT_MS);
    await settleWithin(this.opening, CLOSE_WAIT_MS);
    await this.closeEncoder();
  }

  private async closeEncoder() {
    const browser = this.encoderBrowser;
    this.encoderBrowser = undefined;
    this.encoderPage = undefined;
    if (browser)
      await withDeadline(browser.close(), CLOSE_WAIT_MS, "encoder browser close timed out").catch(
        () => {},
      );
  }

  private receive(recording: Recording<T>, frame: ScreencastFrame) {
    if (recording.forgotten || recording.paused) return;
    // Captured before the last pause ended, so it may show the owner's screen or a credential.
    if (frame.capturedAt < (recording.resumedAt ?? 0)) return;
    // Without a capture time, a frame that arrives soon after the pause may have been captured in it.
    const resumedAt = recording.resumedAt ?? -Infinity;
    if (!frame.capturedAtExact && frame.at - resumedAt < UNSTAMPED_FRAME_GRACE_MS) return;
    recording.frames.push(
      { data: frame.data, at: frame.at, width: frame.width, height: frame.height },
      recording.frames.epoch,
    );
  }

  /** Starts a new epoch: frames and network entries from before now can never be exported. */
  private advance(recording: Recording<T>) {
    recording.frames.bump();
    recording.network.clear();
  }

  private async lift(recording: Recording<T>): Promise<void> {
    const state = recording.paused;
    // Raw screencasts cannot safely show later echoes of a task's known credentials.
    if (recording.task.secrets.size > 0 || !state || state.owner || state.sensitive > 0) return;
    if (state.credentials || state.typed) {
      if (state.document === undefined) return;
      const document = await this.options.documentOf(recording.page);
      if (document === undefined || document === state.document) return;
    }
    if (recording.paused !== state || state.owner || state.sensitive > 0 || recording.forgotten)
      return;
    state.unwatch?.();
    recording.paused = undefined;
    recording.resumedAt = this.now();
    this.advance(recording);
  }

  /** Reserves one bundle for the tab and one for the task, or refuses without changing anything. */
  private reserve(task: T, tab: RecordedTab, now: number): boolean {
    const last = this.lastBundle.get(tab);
    if (last !== undefined && now - last < BUNDLE_INTERVAL_MS) return false;
    const count = this.bundleCount.get(task) ?? 0;
    if (count >= BUNDLES_PER_TASK) return false;
    this.lastBundle.set(tab, now);
    this.bundleCount.set(task, count + 1);
    return true;
  }

  /**
   * Encodes the window to a video, or resolves undefined when the video is skipped: the queue is
   * full, the wait ran past `VIDEO_WAIT_MS`, or the file stays over the artifact limit at half bitrate.
   * Encoder errors reject, so the save fails as a whole. An abandoned encode stops between batches
   * and its frames are released at once.
   */
  private encodeVideo(
    frames: EvidenceFrame[],
    signal?: AbortSignal,
  ): Promise<EncodedVideo | undefined> {
    const openBrowser = this.options.openEncoderBrowser;
    if (this.pendingEncodes >= MAX_PENDING_ENCODES || !openBrowser)
      return Promise.resolve(undefined);
    // A video has one frame size, set by its first frame; the newest size is the one to keep.
    const latest = frames[frames.length - 1]!;
    let inputs: EncodeFrame[] | undefined = frames
      .filter((frame) => frame.width === latest.width && frame.height === latest.height)
      .map(({ data, at }) => ({ data, at }));
    const abandon = new AbortController();
    const stop = signal ? AbortSignal.any([signal, abandon.signal]) : abandon.signal;
    // The slot is held from the save until the encode stops, or until the deadline if it never started.
    let started = false;
    let slotHeld = true;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      this.pendingEncodes--;
    };
    this.pendingEncodes++;
    this.jobs.add(abandon);
    const run = this.queue.then(async () => {
      started = true;
      clearTimeout(this.idle);
      try {
        const encodeInputs = inputs;
        if (!encodeInputs || stop.aborted || this.closed) return undefined;
        const page = await this.encoder(openBrowser);
        let video = await this.encode(page, encodeInputs, { signal: stop });
        // The re-encode keeps the first encode's codec, so the file stays the same kind.
        if (video.bytes.length > BROWSER_ARTIFACT_MAX_BYTES)
          video = await this.encode(page, encodeInputs, {
            bitrate: HALF_BITRATE,
            codec: video.mediaType === "video/mp4" ? "auto" : "vp8",
            signal: stop,
          });
        return video.bytes.length > BROWSER_ARTIFACT_MAX_BYTES ? undefined : video;
      } finally {
        releaseSlot();
        inputs = undefined;
        this.jobs.delete(abandon);
        this.idleAfter();
      }
    });
    this.queue = run.then(
      () => {},
      () => {},
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        abandon.abort();
        // A job still queued gives back its frames and slot now, so later saves can queue.
        if (!started) {
          inputs = undefined;
          releaseSlot();
          this.jobs.delete(abandon);
        }
        resolve(undefined);
      }, VIDEO_WAIT_MS);
    });
    return Promise.race([run, waited]).finally(() => clearTimeout(timer));
  }

  /**
   * Closes the encoder browser after `ENCODER_IDLE_MS` without an encode. The close takes its
   * turn in the encode queue, so it never closes the browser under an encode.
   */
  private idleAfter() {
    clearTimeout(this.idle);
    if (this.closed) return;
    this.idle = setTimeout(() => {
      this.queue = this.queue.then(() => (this.jobs.size ? undefined : this.closeEncoder()));
    }, ENCODER_IDLE_MS);
    this.idle.unref?.();
  }

  private async encoder(open: () => Promise<EncoderBrowser>): Promise<Page> {
    if (this.encoderPage && !this.encoderPage.isClosed()) return this.encoderPage;
    this.opening ??= this.openWithin(open).finally(() => {
      this.opening = undefined;
    });
    const opened = await this.opening;
    // close() ran while the browser was opening, so it could not close it.
    if (this.closed) {
      await opened.browser.close().catch(() => {});
      throw new Error("Evidence recorder is closed.");
    }
    // A page that closed under an open browser is replaced by one in a fresh browser.
    if (this.encoderBrowser !== opened.browser) await this.encoderBrowser?.close().catch(() => {});
    this.encoderBrowser = opened.browser;
    this.encoderPage = opened.page;
    return opened.page;
  }

  /**
   * Opens the encoder browser and page within `ENCODER_OPEN_MS`. An open that misses the deadline
   * is abandoned: whatever it finishes later is closed, so the next open starts clean.
   */
  private openWithin(
    open: () => Promise<EncoderBrowser>,
  ): Promise<{ browser: EncoderBrowser; page: Page }> {
    const opening = this.openEncoder(open);
    const deadline = withDeadline(
      opening,
      ENCODER_OPEN_MS,
      "Evidence encoder browser did not open.",
    );
    deadline.catch(() => {
      void opening.then(
        ({ browser }) => browser.close().catch(() => {}),
        () => {},
      );
    });
    return deadline;
  }

  /**
   * A headless browser with one secure page and no network access, since WebCodecs is hidden
   * from about:blank. A browser whose page fails to open is closed again.
   */
  private async openEncoder(
    open: () => Promise<EncoderBrowser>,
  ): Promise<{ browser: EncoderBrowser; page: Page }> {
    const browser = await open();
    try {
      const page = await browser.newPage();
      await page.route(`${ENCODER_ORIGIN}/**`, (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Quiet</title>" }),
      );
      await page.goto(`${ENCODER_ORIGIN}/`);
      return { browser, page };
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }
}

/** Waits for `work` to settle, at most `ms`; a stuck piece of work is left to clean up after itself. */
function settleWithin(work: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!work) return Promise.resolve();
  return withDeadline(
    work.then(
      () => {},
      () => {},
    ),
    ms,
    "shutdown wait timed out",
  ).catch(() => {});
}
