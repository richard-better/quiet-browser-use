import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
} from "mediabunny";
import type { Page } from "patchright";

/**
 * Encodes timed JPEG frames to a video file, for failure recordings.
 *
 * The pixels are encoded in the browser with WebCodecs, because the sandbox image has no ffmpeg
 * and Chromium already ships the encoders. H.264 is preferred because Safari and iOS play only
 * MP4 (AVPlayer does not play WebM); VP8 is the fallback for browsers without H.264. The container
 * is written in Node with mediabunny, because the page cannot hand back a finished file without a
 * second copy of every frame. Each frame keeps its original timeline (`at`, in milliseconds since
 * the first frame), and encoding runs faster than real time because frames are not paced.
 */

const BATCH_FRAMES = 20;
const LAST_PACKET_SECONDS = 0.25;
const DEFAULT_BITRATE = 2_000_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_MS = 5_000;

declare global {
  interface Window {
    /** Encoder state of the page's current encode. One encode runs per page at a time. */
    __quietVideoEncoder?: PageEncoderState;
  }
}

export type EncodeFrame = {
  /** JPEG bytes. */
  data: Buffer;
  /** Capture time in milliseconds. Must strictly increase between frames. */
  at: number;
};

export type EncodeVideoOptions = {
  /** Target bitrate in bits per second. Defaults to 2 Mbps, enough for 1280x960 screen content. */
  bitrate?: number;
  signal?: AbortSignal;
  /** Maximum total time for the encode, checked between batches. Defaults to 30 s. */
  timeoutMs?: number;
  /** How long the page gets to stop its encoder after the encode, so cleanup cannot hang. */
  cleanupTimeoutMs?: number;
  /**
   * `auto` (default) uses H.264 when the browser encodes it and VP8 otherwise. `vp8` skips H.264,
   * so the WebM path can be tested in browsers that have both.
   */
  codec?: "auto" | "vp8";
};

export type EncodedVideo = {
  bytes: Buffer;
  mediaType: "video/mp4" | "video/webm";
};

type PageChunk = {
  data: string;
  timestamp: number;
  duration?: number;
  type: "key" | "delta";
};

type PageDecoderConfig = {
  codec: string;
  codedWidth?: number;
  codedHeight?: number;
  colorSpace?: VideoColorSpaceInit;
  description?: string;
};

type PageBatchInput = {
  frames: { data: string; at: number }[];
  firstAt: number;
  bitrate: number;
  codec: "auto" | "vp8";
};

type PageBatchResult = {
  chunks: PageChunk[];
  decoderConfig?: PageDecoderConfig;
};

type PageEncoderState = {
  encoder?: VideoEncoder;
  width: number;
  height: number;
  count: number;
  lastKeyTimestamp: number;
  error?: string;
  chunks: PageChunk[];
  decoderConfig?: PageDecoderConfig;
  canvas?: OffscreenCanvas;
};

/**
 * Encodes `frames` to a video on `page`, which the caller provides (an about:blank page in a
 * disposable context). The page must be a secure context (https or localhost): WebCodecs is hidden
 * from about:blank. Throws an Error naming what is missing when the page has no `VideoEncoder`
 * or cannot encode either codec.
 */
export async function encodeVideo(
  page: Page,
  frames: readonly EncodeFrame[],
  options: EncodeVideoOptions = {},
): Promise<EncodedVideo> {
  if (frames.length === 0) throw new Error("encodeVideo needs at least one frame");
  for (let index = 1; index < frames.length; index++) {
    if (!(frames[index]!.at > frames[index - 1]!.at)) {
      throw new Error(
        `frame ${index} is at ${frames[index]!.at} ms, which is not after the previous frame`,
      );
    }
  }
  const bitrate = options.bitrate ?? DEFAULT_BITRATE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cleanupMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS;
  const codec = options.codec ?? "auto";
  const deadline = Date.now() + timeoutMs;
  const firstAt = frames[0]!.at;

  await withDeadline(
    page.evaluate(startEncoderInPage),
    timeoutMs,
    `video encoding timed out after ${timeoutMs} ms`,
  );
  const chunks: PageChunk[] = [];
  let decoderConfig: PageDecoderConfig | undefined;
  try {
    for (let start = 0; start < frames.length; start += BATCH_FRAMES) {
      options.signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`video encoding timed out after ${timeoutMs} ms`);
      const input: PageBatchInput = {
        firstAt,
        bitrate,
        codec,
        frames: frames.slice(start, start + BATCH_FRAMES).map((frame) => ({
          data: frame.data.toString("base64"),
          at: frame.at,
        })),
      };
      const result = await withDeadline(
        page.evaluate(encodeBatchInPage, input),
        remaining,
        `video encoding timed out after ${timeoutMs} ms`,
      );
      decoderConfig ??= result.decoderConfig;
      chunks.push(...result.chunks);
    }
  } finally {
    // A page that cannot clean up must not hold the encode, and so the queue behind it, forever.
    await withDeadline(
      page.evaluate(stopEncoderInPage),
      cleanupMs,
      "encoder cleanup timed out",
    ).catch(() => {});
  }

  if (chunks.length === 0) throw new Error("the browser produced no encoded video chunks");
  if (!decoderConfig) throw new Error("the VideoEncoder reported no decoder config");
  return muxVideo(chunks, decoderConfig);
}

async function muxVideo(
  chunks: PageChunk[],
  decoderConfig: PageDecoderConfig,
): Promise<EncodedVideo> {
  // H.264 goes in MP4 with the moov box first, so a player can start before the file is read.
  const h264 = decoderConfig.codec.startsWith("avc1.");
  const target = new BufferTarget();
  const output = new Output({
    format: h264 ? new Mp4OutputFormat({ fastStart: "in-memory" }) : new WebMOutputFormat(),
    target,
  });
  const source = new EncodedVideoPacketSource(h264 ? "avc" : "vp8");
  output.addVideoTrack(source);
  await output.start();
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!;
    const packet = new EncodedPacket(
      base64ToBytes(chunk.data),
      chunk.type,
      chunk.timestamp / 1e6,
      packetDurationSeconds(chunks, index),
    );
    await source.add(
      packet,
      index === 0 ? { decoderConfig: toDecoderConfig(decoderConfig) } : undefined,
    );
  }
  await output.finalize();
  return {
    bytes: Buffer.from(target.buffer!),
    mediaType: h264 ? "video/mp4" : "video/webm",
  };
}

// A chunk lasts until the next chunk starts; the last one gets a fixed tail so the file covers it.
function packetDurationSeconds(chunks: readonly PageChunk[], index: number): number {
  const chunk = chunks[index]!;
  if (chunk.duration !== undefined) return chunk.duration / 1e6;
  const next = chunks[index + 1];
  if (!next) return LAST_PACKET_SECONDS;
  return (next.timestamp - chunk.timestamp) / 1e6;
}

function toDecoderConfig(config: PageDecoderConfig): VideoDecoderConfig {
  return {
    codec: config.codec,
    codedWidth: config.codedWidth,
    codedHeight: config.codedHeight,
    colorSpace: config.colorSpace,
    description: config.description ? base64ToBytes(config.description) : undefined,
  };
}

function base64ToBytes(data: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(data, "base64"));
}

export function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

// The functions below run inside the page. They must not reference anything from this module,
// so the page-side constants (framerate 4, keyframe every 2 s of timestamps, the H.264 profiles)
// are literals.

function startEncoderInPage(): void {
  if (!window.isSecureContext) {
    throw new Error(
      "the encoder page is not a secure context, so WebCodecs is hidden; about:blank is not one, open the page on an https or localhost origin first",
    );
  }
  if (!("VideoEncoder" in window) || !("VideoFrame" in window)) {
    throw new Error(
      "VideoEncoder is not available in this browser page, so the recording cannot be encoded",
    );
  }
  const state: PageEncoderState = {
    width: 0,
    height: 0,
    count: 0,
    lastKeyTimestamp: 0,
    chunks: [],
  };
  window.__quietVideoEncoder = state;
}

async function encodeBatchInPage(input: PageBatchInput): Promise<PageBatchResult> {
  const state = window.__quietVideoEncoder;
  if (!state) throw new Error("the video encoder was not started in this page");

  for (const frame of input.frames) {
    const bitmap = await createImageBitmap(
      new Blob([Uint8Array.from(atob(frame.data), (char) => char.charCodeAt(0))], {
        type: "image/jpeg",
      }),
    );
    try {
      if (!state.encoder) {
        const width = Math.max(2, bitmap.width - (bitmap.width % 2));
        const height = Math.max(2, bitmap.height - (bitmap.height % 2));
        // H.264 Main first, then High. Level 4.0 is needed for 1280x960; level 3.1 rejects it.
        const common = {
          width,
          height,
          bitrate: input.bitrate,
          framerate: 4,
          latencyMode: "quality" as const,
        };
        let config: VideoEncoderConfig | undefined;
        if (input.codec === "auto") {
          for (const codec of ["avc1.4d0028", "avc1.640028"]) {
            const candidate: VideoEncoderConfig = { ...common, codec, avc: { format: "avc" } };
            if ((await VideoEncoder.isConfigSupported(candidate)).supported) {
              config = candidate;
              break;
            }
          }
        }
        if (!config) {
          const vp8: VideoEncoderConfig = { ...common, codec: "vp8" };
          if (!(await VideoEncoder.isConfigSupported(vp8)).supported) {
            const wanted = input.codec === "auto" ? "H.264 or vp8" : "vp8";
            throw new Error(
              `this browser cannot encode ${wanted} video at ${width}x${height} with VideoEncoder`,
            );
          }
          config = vp8;
        }
        state.width = width;
        state.height = height;
        state.encoder = new VideoEncoder({
          output(chunk, metadata) {
            if (!state.decoderConfig && metadata?.decoderConfig) {
              const decoder = metadata.decoderConfig;
              state.decoderConfig = {
                codec: decoder.codec,
                codedWidth: decoder.codedWidth,
                codedHeight: decoder.codedHeight,
                // Without the colour space the file has no colour metadata, and players decode
                // the colours with a different matrix (a visible shift on saturated colours).
                colorSpace: decoder.colorSpace
                  ? {
                      primaries: decoder.colorSpace.primaries,
                      transfer: decoder.colorSpace.transfer,
                      matrix: decoder.colorSpace.matrix,
                      fullRange: decoder.colorSpace.fullRange,
                    }
                  : undefined,
                description: decoder.description
                  ? bytesToBase64(viewBytes(decoder.description))
                  : undefined,
              };
            }
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            state.chunks.push({
              data: bytesToBase64(bytes),
              timestamp: chunk.timestamp,
              // Chromium reports 0 for the last chunk, which is no duration at all.
              duration: chunk.duration || undefined,
              type: chunk.type,
            });
          },
          error(error) {
            state.error = error.message;
          },
        });
        state.encoder.configure(config);
      }

      const timestamp = Math.round((frame.at - input.firstAt) * 1000);
      let source: ImageBitmap | OffscreenCanvas = bitmap;
      if (bitmap.width !== state.width || bitmap.height !== state.height) {
        state.canvas ??= new OffscreenCanvas(state.width, state.height);
        const context = state.canvas.getContext("2d");
        if (!context) throw new Error("could not get a 2d context to resize a frame");
        context.drawImage(bitmap, 0, 0, state.width, state.height);
        source = state.canvas;
      }
      const videoFrame = new VideoFrame(source, { timestamp });
      try {
        const keyFrame = state.count === 0 || timestamp - state.lastKeyTimestamp >= 2_000_000;
        if (keyFrame) state.lastKeyTimestamp = timestamp;
        state.encoder.encode(videoFrame, { keyFrame });
        state.count++;
      } finally {
        videoFrame.close();
      }
    } finally {
      bitmap.close();
    }
  }

  if (state.encoder) await state.encoder.flush();
  if (state.error) throw new Error(`VideoEncoder failed: ${state.error}`);
  const chunks = state.chunks.splice(0);
  return { chunks, decoderConfig: state.decoderConfig };

  function viewBytes(source: AllowSharedBufferSource): Uint8Array {
    return ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
  }

  function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }
}

function stopEncoderInPage(): void {
  const state = window.__quietVideoEncoder;
  if (state?.encoder && state.encoder.state !== "closed") state.encoder.close();
  delete window.__quietVideoEncoder;
}
