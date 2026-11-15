import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny";
import { chromium, type Browser, type BrowserContext, type Page } from "patchright";
import { encodeVideo, type EncodeFrame } from "./encoder";

const FRAME_COUNT = 40;
const STEP_MS = 250;
const WIDTH = 640;
const HEIGHT = 480;
const TOLERANCE = 32;

type Rgb = [number, number, number];

// Each frame is a solid colour, distinct enough to tell apart after lossy coding.
function colourFor(index: number): Rgb {
  return [(40 + index * 6) % 256, (210 - index * 5 + 256) % 256, (30 + index * 7) % 256];
}

describe("encodeVideo", () => {
  let browser: Browser;
  let context: BrowserContext;

  before(async () => {
    browser = await chromium.launch({
      channel: "chromium",
      executablePath: process.env.QUIET_TEST_CHROME,
    });
    context = await browser.newContext();
  });

  after(async () => {
    await browser?.close();
  });

  for (const testCase of [
    { codec: "auto" as const, mediaType: "video/mp4" as const, expected: "avc" },
    { codec: "vp8" as const, mediaType: "video/webm" as const, expected: "vp8" },
  ]) {
    it(`keeps the timeline and the frame colours in the ${testCase.mediaType} (${testCase.codec})`, async (t) => {
      const page = await encoderPage(context);
      const jpegs = await page.evaluate(renderJpegs, {
        colours: Array.from({ length: FRAME_COUNT }, (_, index) => colourFor(index)),
        width: WIDTH,
        height: HEIGHT,
      });
      const frames: EncodeFrame[] = jpegs.map((data, index) => ({
        data: Buffer.from(data, "base64"),
        at: 1_000 + index * STEP_MS,
      }));

      const started = performance.now();
      const video = await encodeVideo(page, frames, { codec: testCase.codec });
      const encodeMs = performance.now() - started;
      assert.equal(video.mediaType, testCase.mediaType);
      t.diagnostic(
        `${testCase.mediaType}: encoded ${FRAME_COUNT} frames (${WIDTH}x${HEIGHT}) to ${video.bytes.length} bytes in ${Math.round(encodeMs)} ms`,
      );

      if (video.mediaType === "video/mp4") {
        const boxes = topLevelBoxes(video.bytes);
        t.diagnostic(`MP4 top-level boxes ${boxes.join(", ")}`);
        assert.equal(boxes[0], "ftyp", "the MP4 starts with ftyp");
        assert.ok(boxes.indexOf("moov") > 0, "the MP4 has a moov box");
        assert.ok(
          boxes.indexOf("moov") < boxes.indexOf("mdat"),
          "moov comes before mdat, so the file plays before it is fully read",
        );
      }

      const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(video.bytes) });
      try {
        const containerDuration = await input.getDurationFromMetadata();
        const packetDuration = await input.computeDuration();
        t.diagnostic(
          `container duration ${containerDuration?.toFixed(3)} s, last packet end ${packetDuration.toFixed(3)} s`,
        );
        assert.ok(containerDuration !== null && Math.abs(containerDuration - 10) <= 0.5);
        assert.ok(Math.abs(packetDuration - 10) <= 0.5, `packet duration was ${packetDuration}`);

        const track = await input.getPrimaryVideoTrack();
        assert.ok(track, "the file has a video track");
        assert.equal(await track.getCodec(), testCase.expected);
        const packets = [];
        for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet);
        assert.equal(packets.length, FRAME_COUNT);
        packets.forEach((packet, index) => {
          assert.ok(
            Math.abs(packet.timestamp - index * (STEP_MS / 1000)) < 0.001,
            `packet ${index} is at ${packet.timestamp}`,
          );
        });
      } finally {
        input.dispose();
      }

      const { duration, samples } = await page.evaluate(sampleVideo, {
        bytes: video.bytes.toString("base64"),
        mediaType: video.mediaType,
        times: [0, 5, 9.9],
      });
      t.diagnostic(`<video> duration ${duration} s, sampled colours ${JSON.stringify(samples)}`);
      assert.ok(Math.abs(duration - 10) <= 0.5, `element duration was ${duration}`);
      assert.equal(samples.length, 3);
      assertClose(samples[0]!, colourFor(0), "first frame");
      assertClose(samples[1]!, colourFor(20), "frame 20");
      assertClose(samples[2]!, colourFor(FRAME_COUNT - 1), "last frame");
      await page.close();
    });
  }

  it("fails with a clear error when VideoEncoder is missing", async () => {
    const page = await encoderPage(context);
    await page.evaluate(() => Reflect.deleteProperty(window, "VideoEncoder"));
    await assert.rejects(
      encodeVideo(page, [{ data: await oneJpeg(page), at: 0 }]),
      /VideoEncoder is not available/,
    );
    await page.close();
  });

  it("fails with a clear error when the browser cannot encode vp8", async () => {
    const page = await encoderPage(context);
    await page.evaluate(() => {
      VideoEncoder.isConfigSupported = async (config) => ({ supported: false, config });
    });
    await assert.rejects(
      encodeVideo(page, [{ data: await oneJpeg(page), at: 0 }]),
      /cannot encode H\.264 or vp8/,
    );
    await page.close();
  });

  it("stops when aborted or out of time", async () => {
    const page = await encoderPage(context);
    const frames = [{ data: await oneJpeg(page), at: 0 }];
    const controller = new AbortController();
    controller.abort(new Error("caller stopped"));
    await assert.rejects(
      encodeVideo(page, frames, { signal: controller.signal }),
      /caller stopped/,
    );
    await assert.rejects(encodeVideo(page, frames, { timeoutMs: 0 }), /timed out/);
    await page.close();
  });
});

// about:blank is not a secure context, so WebCodecs is hidden there. An https origin answered by
// a route stub gives a secure page without network access.
async function encoderPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.route("https://encoder.invalid/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>encoder</title>" }),
  );
  await page.goto("https://encoder.invalid/");
  return page;
}

async function oneJpeg(page: Page): Promise<Buffer> {
  const [jpeg] = await page.evaluate(renderJpegs, {
    colours: [[10, 20, 30]],
    width: 16,
    height: 16,
  });
  return Buffer.from(jpeg!, "base64");
}

// The top-level box types of an ISO BMFF file, in file order.
function topLevelBoxes(bytes: Buffer): string[] {
  const types: string[] = [];
  for (let offset = 0; offset + 8 <= bytes.length;) {
    let size = bytes.readUInt32BE(offset);
    if (size === 1) size = Number(bytes.readBigUInt64BE(offset + 8));
    else if (size === 0) size = bytes.length - offset;
    types.push(bytes.toString("latin1", offset + 4, offset + 8));
    if (size < 8) break;
    offset += size;
  }
  return types;
}

function assertClose(actual: Rgb, expected: Rgb, label: string): void {
  for (let channel = 0; channel < 3; channel++) {
    assert.ok(
      Math.abs(actual[channel]! - expected[channel]!) <= TOLERANCE,
      `${label}: got ${actual} expected ${expected}`,
    );
  }
}

// The functions below run inside the page.

function renderJpegs(input: { colours: number[][]; width: number; height: number }): string[] {
  const canvas = document.createElement("canvas");
  canvas.width = input.width;
  canvas.height = input.height;
  const context = canvas.getContext("2d")!;
  return input.colours.map(([red, green, blue]) => {
    context.fillStyle = `rgb(${red}, ${green}, ${blue})`;
    context.fillRect(0, 0, input.width, input.height);
    const url = canvas.toDataURL("image/jpeg", 0.95);
    return url.slice(url.indexOf(",") + 1);
  });
}

async function sampleVideo(input: {
  bytes: string;
  mediaType: string;
  times: number[];
}): Promise<{ duration: number; samples: [number, number, number][] }> {
  const bytes = Uint8Array.from(atob(input.bytes), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: input.mediaType }));
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () =>
        reject(new Error(`the browser could not play the ${input.mediaType} file`));
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d")!;
    const samples: [number, number, number][] = [];
    for (const time of input.times) {
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        video.currentTime = time;
      });
      context.drawImage(video, 0, 0);
      const [red, green, blue] = context.getImageData(
        canvas.width >> 1,
        canvas.height >> 1,
        1,
        1,
      ).data;
      samples.push([red!, green!, blue!]);
    }
    return { duration: video.duration, samples };
  } finally {
    URL.revokeObjectURL(url);
  }
}
