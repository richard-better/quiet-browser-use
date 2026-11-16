import { CredentialRedaction } from "../credential-redaction";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { BrowserArtifact } from "@quietlabs/browser-contract";
import type { Page } from "patchright";
import type { ScreencastFrame, ScreencastLimits } from "../live/screencast";
import {
  EvidenceRecorder,
  type EncoderBrowser,
  type EvidenceEncoder,
  type RecordedTab,
  type RecordedTask,
} from "./recorder";
import type { EncodedVideo } from "./encoder";
import { defaultScrubber } from "../../scrubber";

/** A page with the events, main frame and document identity the recorder reads. */
class FakePage extends EventEmitter {
  closed = false;
  document = 1;
  readonly main = {};
  routes = 0;
  isClosed() {
    return this.closed;
  }
  mainFrame() {
    return this.main;
  }
  async route() {
    this.routes++;
  }
  async goto() {}
  async close() {
    this.closed = true;
  }
  /** A main-frame navigation to another document; the recorder checks the document itself. */
  navigate(document: number) {
    this.document = document;
    this.emit("framenavigated", this.main);
  }
}

/** The fake behind each page the tests hand the recorder, so its document can be read back. */
const fakes = new WeakMap<Page, FakePage>();

function asPage(fake: FakePage): Page {
  // SAFETY: the recorder reads only the events, mainFrame, route, goto, close and isClosed members
  // that FakePage provides, and documentOf reads its document through `fakes`.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- FakePage stands in for Page.
  const page = fake as unknown as Page;
  fakes.set(page, fake);
  return page;
}

/** Frames are timed against the recorder's clock, so they stay inside its 60 s window. */
let clockNow = 1_000_000;

/** A frame received `offset` ms after the recorder's clock started, captured `age` ms earlier. */
function frame(offset: number, age = 0): ScreencastFrame {
  const at = clockNow + offset;
  return {
    data: Buffer.from("jpeg"),
    at,
    capturedAt: at - age,
    capturedAtExact: true,
    width: 640,
    height: 480,
  };
}

/** A frame with no Chromium timestamp: its capture time is only its arrival time. */
function unstamped(offset: number): ScreencastFrame {
  return { ...frame(offset), capturedAtExact: false };
}

/** Resolves once the promises the code has queued so far have run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** What the fake encoder returns by default: an MP4, the browser's H.264 output. */
const VIDEO = { bytes: Buffer.from("video"), mediaType: "video/mp4" as const };

/** The recorder's own headless browser: it hands out the encoder page and records its close. */
class FakeBrowser {
  closes = 0;
  constructor(private readonly page: FakePage) {}
  async newPage() {
    return asPage(this.page);
  }
  async close() {
    this.closes++;
    this.page.closed = true;
  }
}

function setup(
  options: {
    encode?: EvidenceEncoder;
    /** Holds the encoder browser's start until it resolves. */
    openGate?: Promise<void>;
    /** No encoder browser, as a module without one runs. */
    noEncoderBrowser?: boolean;
    /** Holds each artifact write until it resolves. */
    storeGate?: Promise<void>;
  } = {},
) {
  const encoderPage = new FakePage();
  const encoderBrowser = new FakeBrowser(encoderPage);
  const subscriptions: { limits: ScreencastLimits; onFrame: (frame: ScreencastFrame) => void }[] =
    [];
  const encodes: { frames: number; bitrate?: number }[] = [];
  const stored: { name: string; mediaType: string }[] = [];
  const storedArtifacts: BrowserArtifact[] = [];
  const discarded: string[] = [];
  let opened = 0;
  clockNow = 1_000_000;
  const recorder = new EvidenceRecorder({
    scrubber: defaultScrubber,
    screencast: {
      async subscribe(_page, limits, onFrame) {
        subscriptions.push({ limits, onFrame });
        return async () => {};
      },
    },
    openEncoderBrowser: options.noEncoderBrowser
      ? undefined
      : async (): Promise<EncoderBrowser> => {
          opened++;
          await options.openGate;
          // SAFETY: the recorder calls only newPage and close on its encoder browser.
          return encoderBrowser as unknown as EncoderBrowser;
        },
    async store(_task, file) {
      await options.storeGate;
      stored.push({ name: file.name, mediaType: file.mediaType });
      const artifact: BrowserArtifact = {
        id: crypto.randomUUID(),
        name: file.name,
        size: file.bytes.length,
        evidence: file.evidence,
      };
      storedArtifacts.push(artifact);
      return artifact;
    },
    async discard(_task, artifact) {
      discarded.push(artifact.id);
    },
    encode:
      options.encode ??
      (async (_page, frames, encodeOptions) => {
        encodes.push({ frames: frames.length, bitrate: encodeOptions?.bitrate });
        return VIDEO;
      }),
    documentOf: async (page) => fakes.get(page)?.document,
    now: () => clockNow,
  });
  return {
    recorder,
    encoderPage,
    subscriptions,
    encodes,
    stored,
    storedArtifacts,
    discarded,
    encoderBrowser,
    get opened() {
      return opened;
    },
    advance(ms: number) {
      clockNow += ms;
    },
  };
}

function taskWith(): RecordedTask {
  return { secrets: new CredentialRedaction(), closed: false };
}

function tabOn(fake: FakePage, extra: Partial<RecordedTab> = {}): RecordedTab {
  return { id: crypto.randomUUID(), page: asPage(fake), control: "agent", ...extra };
}

describe("EvidenceRecorder tracking", () => {
  it("withholds raw recordings in existing and new tabs after credentials, including later documents", async () => {
    const { recorder, subscriptions } = setup();
    const task = taskWith();
    const page = new FakePage();
    const existing = tabOn(page);
    recorder.track(task, existing);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal(recorder.freeze(existing)?.frames.length, 1);
    const previous = recorder.freeze(existing);
    task.secrets.add("4242424242424242", "pan");
    recorder.credentialsChanged(task);
    page.navigate(2);
    await settle();
    await recorder.resume(existing);
    subscriptions[0]!.onFrame(frame(1000));
    assert.equal(recorder.freeze(existing)?.frames.length, 0);
    assert.deepEqual(await recorder.save(task, existing, previous, "failed"), []);
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    assert.equal(subscriptions.length, 1);
    assert.equal(recorder.freeze(tab), undefined);
  });

  it("subscribes once per tab however often it is tracked", () => {
    const { recorder, subscriptions } = setup();
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    recorder.track(task, tab);
    assert.equal(subscriptions.length, 1);
    assert.deepEqual(subscriptions[0]!.limits, { maxWidth: 1280, maxHeight: 960, quality: 60 });
  });

  it("buffers frames while the agent controls the tab and drops them while paused", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    onFrame(frame(0));
    onFrame(frame(1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 2);

    recorder.pause(tab);
    onFrame(frame(2_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 0);

    await recorder.resume(tab);
    onFrame(frame(3_000));
    assert.deepEqual(
      recorder.freeze(tab)?.frames.map((kept) => kept.at),
      [1_000_000 + 3_000],
    );
  });

  it("drops a frame captured during a pause that arrives after the agent resumes", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    recorder.pause(tab);
    clockNow += 5_000;
    await recorder.resume(tab);
    onFrame(frame(100, 1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "captured while the owner held the tab");
    onFrame(frame(600));
    assert.equal(recorder.freeze(tab)?.frames.length, 1);
  });

  it("drops a frame without a capture time that arrives soon after the agent resumes", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    recorder.pause(tab);
    clockNow += 5_000;
    await recorder.resume(tab);
    onFrame(unstamped(100));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "it may predate the resume");
    onFrame(frame(200));
    assert.equal(
      recorder.freeze(tab)?.frames.length,
      1,
      "a stamped frame after the resume is kept",
    );
    onFrame(unstamped(600));
    assert.equal(recorder.freeze(tab)?.frames.length, 2, "an unstamped frame 500 ms on is kept");
  });

  it("keeps a sensitive scope until a different main-frame document is confirmed", async () => {
    const { recorder, subscriptions } = setup();
    const page = new FakePage();
    const tab = tabOn(page);
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    onFrame(frame(0));
    const scope = recorder.beginSensitive(tab);
    page.emit("framenavigated", page.main);
    scope.release();
    await settle();
    onFrame(frame(1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "same document stays paused");

    page.navigate(2);
    await settle();
    onFrame(frame(2_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 1, "a new document resumes recording");
  });

  it("does not resume a sensitive scope when the page navigates while the fill is running", async () => {
    const { recorder, subscriptions } = setup();
    const page = new FakePage();
    const tab = tabOn(page);
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    const scope = recorder.beginSensitive(tab);
    // A same-origin navigation during the first fill; the fill keeps typing into the new document.
    page.navigate(2);
    await settle();
    onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "the fill has not finished");
    scope.release();
    await settle();
    onFrame(frame(1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "document 2 received the input");
    page.navigate(3);
    await settle();
    onFrame(frame(2_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 1, "a different document resumes recording");
  });

  it("resumes after a submit that navigates away from the last input's document", async () => {
    const { recorder, subscriptions } = setup();
    const page = new FakePage();
    const tab = tabOn(page);
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    const scope = recorder.beginSensitive(tab);
    await scope.typed();
    // The submit leaves the form for the next page before the scope is released.
    page.navigate(2);
    await settle();
    scope.release();
    await settle();
    onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 1, "the page after the submit records");
  });

  it("keeps a sensitive scope through an owner's return until the document changes", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    recorder.pause(tab);
    const scope = recorder.beginSensitive(tab);
    scope.release();
    await settle();
    await recorder.resume(tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 0);
  });

  it("holds a tab the owner typed in until a new document, not just until control returns", async () => {
    const { recorder, subscriptions } = setup();
    const page = new FakePage();
    const tab = tabOn(page);
    recorder.track(taskWith(), tab);
    const onFrame = subscriptions[0]!.onFrame;
    onFrame(frame(0));
    recorder.pause(tab);
    recorder.ownerInput(tab);
    await recorder.resume(tab);
    onFrame(frame(1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "typed values may still be on screen");
    page.navigate(2);
    await new Promise((resolve) => setImmediate(resolve));
    onFrame(frame(2_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 1, "a new document resumes recording");
  });

  it("resumes at once when the owner held the tab without typing", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    recorder.pause(tab);
    await recorder.resume(tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 1);
  });

  it("ignores owner input that arrives while the agent controls the tab", async () => {
    const { recorder, subscriptions } = setup();
    const tab = tabOn(new FakePage());
    recorder.track(taskWith(), tab);
    recorder.ownerInput(tab);
    recorder.pause(tab);
    await recorder.resume(tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 1);
  });

  it("reads the document again for each sensitive scope, not the first one's", async () => {
    const { recorder, subscriptions } = setup();
    const page = new FakePage();
    const tab = tabOn(page);
    recorder.track(taskWith(), tab);
    recorder.pause(tab);
    const first = recorder.beginSensitive(tab);
    first.release();
    await settle();
    // The owner's submit navigates while the owner still holds the tab; no lift happens then.
    page.navigate(2);
    const second = recorder.beginSensitive(tab);
    second.release();
    await settle();
    await recorder.resume(tab);
    await settle();
    subscriptions[0]!.onFrame(frame(0));
    assert.equal(recorder.freeze(tab)?.frames.length, 0, "document 2 is the current scope's");
    page.navigate(3);
    await settle();
    subscriptions[0]!.onFrame(frame(1_000));
    assert.equal(recorder.freeze(tab)?.frames.length, 1);
  });
});

describe("EvidenceRecorder saving", () => {
  it("writes an MP4 named for the tab and its window's time", async () => {
    const { recorder, subscriptions, stored } = setup();
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[0]!.onFrame(frame(1_000));
    const artifacts = await recorder.save(task, tab, undefined, "failed");
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]?.evidence, "recording", "the video is tagged as evidence");
    const stamp = new Date(clockNow).toISOString().replace(/[:.]/g, "-");
    assert.deepEqual(stored, [
      { name: `browser-recording-${tab.id}-${stamp}.mp4`, mediaType: "video/mp4" },
    ]);
  });

  it("names a WebM recording .webm when the browser has no H.264", async () => {
    const { recorder, subscriptions, stored } = setup({
      encode: async () => ({ bytes: Buffer.from("webm"), mediaType: "video/webm" }),
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[0]!.onFrame(frame(1_000));
    await recorder.save(task, tab, undefined, "failed");
    const stamp = new Date(clockNow).toISOString().replace(/[:.]/g, "-");
    assert.deepEqual(stored, [
      { name: `browser-recording-${tab.id}-${stamp}.webm`, mediaType: "video/webm" },
    ]);
  });

  it("allows one bundle per tab within a minute and five per task", async () => {
    const { recorder, subscriptions, advance, encodes } = setup();
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 1);
    subscriptions[0]!.onFrame(frame(1_000));
    assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 0);
    assert.equal(encodes.length, 1);
    for (let index = 0; index < 4; index++) {
      advance(60_000);
      subscriptions[0]!.onFrame(frame(index * 1_000));
      assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 1);
    }
    advance(60_000);
    subscriptions[0]!.onFrame(frame(4_000));
    assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 0);
  });

  it("keeps a reservation when encoding fails, so the failure is not retried at once", async () => {
    let attempts = 0;
    const { recorder, subscriptions } = setup({
      encode: async () => {
        attempts++;
        throw new Error("encoder down");
      },
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    await assert.rejects(recorder.save(task, tab, undefined, "failed"), /encoder down/);
    subscriptions[0]!.onFrame(frame(1_000));
    assert.deepEqual(await recorder.save(task, tab, undefined, "failed"), []);
    assert.equal(attempts, 1);
  });

  it("re-encodes at half bitrate once when the video is too large", async () => {
    const bitrates: (number | undefined)[] = [];
    const { recorder, subscriptions } = setup({
      encode: async (_page, _frames, options) => {
        bitrates.push(options?.bitrate);
        return {
          bytes: Buffer.alloc(bitrates.length === 1 ? 26 * 1024 * 1024 : 1024),
          mediaType: "video/mp4",
        };
      },
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 1);
    assert.deepEqual(bitrates, [undefined, 1_000_000]);
  });

  it("keeps the codec when it re-encodes a WebM at half bitrate", async () => {
    const codecs: (string | undefined)[] = [];
    const { recorder, subscriptions } = setup({
      encode: async (_page, _frames, options) => {
        codecs.push(options?.codec);
        const large = codecs.length === 1;
        return { bytes: Buffer.alloc(large ? 26 * 1024 * 1024 : 1024), mediaType: "video/webm" };
      },
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.equal((await recorder.save(task, tab, undefined, "failed")).length, 1);
    assert.deepEqual(codecs, [undefined, "vp8"]);
  });

  it("skips the video when the re-encode is still too large", async () => {
    const { recorder, subscriptions, stored } = setup({
      encode: async () => ({ bytes: Buffer.alloc(26 * 1024 * 1024), mediaType: "video/mp4" }),
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    assert.deepEqual(await recorder.save(task, tab, undefined, "failed"), []);
    assert.deepEqual(stored, []);
  });

  it("starts its own encoder browser at the first save and closes it with the recorder", async () => {
    const recorded = setup();
    const { recorder, subscriptions, encoderPage, encoderBrowser } = recorded;
    const task = taskWith();
    const first = tabOn(new FakePage());
    const second = tabOn(new FakePage());
    recorder.track(task, first);
    recorder.track(task, second);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[1]!.onFrame(frame(0));
    assert.equal(recorded.opened, 0, "recording alone starts no browser");
    await recorder.save(task, first, undefined, "failed");
    await recorder.save(task, second, undefined, "failed");
    assert.equal(recorded.opened, 1, "both saves encode on one browser");
    assert.equal(encoderPage.routes, 1, "on one secure page");
    assert.equal(encoderBrowser.closes, 0);
    await recorder.close();
    assert.equal(encoderBrowser.closes, 1);
  });

  it("closes its encoder browser after a minute without a save and starts one again", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const recorded = setup();
    const { recorder, subscriptions, encoderBrowser } = recorded;
    const task = taskWith();
    const first = tabOn(new FakePage());
    const second = tabOn(new FakePage());
    recorder.track(task, first);
    recorder.track(task, second);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[1]!.onFrame(frame(0));
    assert.equal((await recorder.save(task, first, undefined, "failed")).length, 1);
    t.mock.timers.tick(59_000);
    await settle();
    assert.equal(encoderBrowser.closes, 0, "still open within the minute");
    t.mock.timers.tick(1_000);
    await settle();
    assert.equal(encoderBrowser.closes, 1, "closed once idle");
    assert.equal((await recorder.save(task, second, undefined, "failed")).length, 1);
    assert.equal(recorded.opened, 2, "the next save starts it again");
    await recorder.close();
  });

  it("encodes no video without an encoder browser", async () => {
    const { recorder, subscriptions, stored, encodes } = setup({ noEncoderBrowser: true });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    // The page made no request either, so there is no network log to keep instead.
    assert.deepEqual(await recorder.save(task, tab, undefined, "failed"), []);
    assert.deepEqual(stored, []);
    assert.deepEqual(encodes, []);
  });
});

describe("EvidenceRecorder bounds and abandoned saves", () => {
  it("skips the video of a save once three encodes are queued or running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started: number[] = [];
    const { recorder, subscriptions } = setup({
      encode: async (_page, frames) => {
        started.push(frames.length);
        await gate;
        return VIDEO;
      },
    });
    const task = taskWith();
    const tabs = [0, 1, 2, 3].map(() => tabOn(new FakePage()));
    tabs.forEach((tab, index) => {
      recorder.track(task, tab);
      subscriptions[index]!.onFrame(frame(0));
    });
    const saves = tabs.map((tab) => recorder.save(task, tab, undefined, "failed"));
    await settle();
    release();
    const results = await Promise.all(saves);
    assert.deepEqual(
      results.map((artifacts) => artifacts.length),
      [1, 1, 1, 0],
      "the fourth save finds the queue full",
    );
    assert.equal(started.length, 3);
  });

  it("does not open the encoder page for an encode that was still queued at close", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started: number[] = [];
    const { recorder, subscriptions } = setup({
      encode: async (_page, frames) => {
        started.push(frames.length);
        await gate;
        return VIDEO;
      },
    });
    const task = taskWith();
    const first = tabOn(new FakePage());
    const second = tabOn(new FakePage());
    recorder.track(task, first);
    recorder.track(task, second);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[1]!.onFrame(frame(0));
    const saves = [
      recorder.save(task, first, undefined, "failed"),
      recorder.save(task, second, undefined, "failed"),
    ];
    await settle();
    const closing = recorder.close();
    release();
    await closing;
    await Promise.all(saves.map((save) => save.catch(() => [])));
    assert.equal(started.length, 1, "only the encode that was already running ran");
  });

  it("closes an encoder browser that opened after close", async () => {
    let open!: () => void;
    const openGate = new Promise<void>((resolve) => (open = resolve));
    const recorded = setup({ openGate });
    const { recorder, subscriptions, encoderBrowser } = recorded;
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    const saving = assert.rejects(recorder.save(task, tab, undefined, "failed"));
    await settle();
    assert.equal(recorded.opened, 1, "the encoder browser is starting");
    const closing = recorder.close();
    open();
    await closing;
    await saving;
    assert.equal(encoderBrowser.closes, 1, "the late browser is closed");
  });

  for (const cause of ["abort", "credential"] as const)
    it(`removes an artifact stored after its save was revoked by ${cause}`, async () => {
      let finishStore!: () => void;
      const storeGate = new Promise<void>((resolve) => (finishStore = resolve));
      const { recorder, subscriptions, storedArtifacts, discarded } = setup({ storeGate });
      const task = taskWith();
      const tab = tabOn(new FakePage());
      recorder.track(task, tab);
      subscriptions[0]!.onFrame(frame(0));
      const controller = new AbortController();
      const saving = recorder.save(task, tab, undefined, "failed", controller.signal);
      await settle();
      if (cause === "abort") controller.abort();
      else {
        task.secrets.add("newly-known-credential");
        recorder.credentialsChanged(task);
      }
      finishStore();
      assert.deepEqual(await saving, []);
      assert.equal(storedArtifacts.length, 1, "the file was written");
      assert.deepEqual(discarded, [storedArtifacts[0]!.id], "and removed again");
    });
});

describe("EvidenceRecorder deadlines and shutdown", () => {
  it("close stops a running encode and waits for it before the encoder page closes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let abortSeen = false;
    let pageOpenWhenAborted: boolean | undefined;
    const { recorder, subscriptions } = setup({
      encode: (page, _frames, options) =>
        new Promise<EncodedVideo>((resolve) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              abortSeen = true;
              pageOpenWhenAborted = !page.isClosed();
              resolve(VIDEO);
            },
            { once: true },
          );
        }),
    });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    void recorder.save(task, tab, undefined, "failed");
    await settle();
    await recorder.close();
    assert.equal(abortSeen, true, "the running encode was told to stop");
    assert.equal(pageOpenWhenAborted, true, "and it still had its encoder page");
  });

  it("a queued encode whose save hit its deadline gives back its slot", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started: number[] = [];
    const { recorder, subscriptions } = setup({
      encode: async (_page, frames) => {
        started.push(frames.length);
        await gate;
        return VIDEO;
      },
    });
    const task = taskWith();
    const tabs = [0, 1, 2, 3, 4].map(() => tabOn(new FakePage()));
    tabs.forEach((tab, index) => {
      recorder.track(task, tab);
      subscriptions[index]!.onFrame(frame(0));
    });
    // The first encode is running and blocked; the second waits behind it.
    void recorder.save(task, tabs[0]!, undefined, "failed");
    void recorder.save(task, tabs[1]!, undefined, "failed");
    await settle();
    t.mock.timers.tick(30_000);
    await settle();
    // With the second save's slot given back, two more fit behind the running encode.
    const later = [2, 3, 4].map((index) => recorder.save(task, tabs[index]!, undefined, "failed"));
    await settle();
    release();
    const results = await Promise.all(later);
    assert.deepEqual(
      results.map((artifacts) => artifacts.length),
      [1, 1, 0],
      "the fifth save finds the queue full",
    );
    assert.equal(started.length, 3, "the abandoned encode never started");
  });

  it("a hung encoder page open times out, so later saves still encode", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let hang = true;
    const { recorder, subscriptions, encoderPage } = setup();
    encoderPage.goto = async () => {
      if (hang) await new Promise(() => {});
    };
    const task = taskWith();
    const first = tabOn(new FakePage());
    const second = tabOn(new FakePage());
    recorder.track(task, first);
    recorder.track(task, second);
    subscriptions[0]!.onFrame(frame(0));
    subscriptions[1]!.onFrame(frame(0));
    const failed = recorder.save(task, first, undefined, "failed").catch(() => []);
    const later = recorder.save(task, second, undefined, "failed");
    await settle();
    hang = false;
    t.mock.timers.tick(15_000);
    await settle();
    const outcome = await Promise.race([
      later.then((artifacts) => artifacts.length),
      settle().then(() => "still queued"),
    ]);
    assert.equal(outcome, 1, "the second save encodes once the stuck open has timed out");
    await failed;
  });

  it("close returns only after an encoder browser that is still starting is closed", async () => {
    let open!: () => void;
    const openGate = new Promise<void>((resolve) => (open = resolve));
    const { recorder, subscriptions, encoderPage, encoderBrowser } = setup({ openGate });
    const task = taskWith();
    const tab = tabOn(new FakePage());
    recorder.track(task, tab);
    subscriptions[0]!.onFrame(frame(0));
    void recorder.save(task, tab, undefined, "failed").catch(() => []);
    await settle();
    const closing = recorder.close();
    open();
    await closing;
    assert.equal(
      encoderPage.closed,
      true,
      "the page opened during close was closed before it returned",
    );
    assert.equal(encoderBrowser.closes, 1, "with its browser");
  });
});
