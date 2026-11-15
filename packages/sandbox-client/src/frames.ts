import type { JsonValue } from "@earendil-works/chord/json";
import { z } from "zod";

/** Largest header the protocol accepts, in bytes. */
export const MAX_HEADER_BYTES = 1024 * 1024;
/** Largest body the protocol accepts, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

const PREFIX_BYTES = 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const headerSchema = z.record(z.string(), z.json());

/** A JSON object sent ahead of a body. */
export type FrameHeader = Record<string, JsonValue>;

export interface Frame {
  header: FrameHeader;
  body: Uint8Array;
}

/** A malformed or oversized frame. The stream cannot be resynchronised after one. */
export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

/** Encode one frame: `u32 BE header length`, `u32 BE body length`, JSON header, raw body. */
export function encodeFrame(header: FrameHeader, body: Uint8Array = new Uint8Array()): Uint8Array {
  const headerBytes = encoder.encode(JSON.stringify(header));
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new FrameError(
      `Frame header is ${headerBytes.length} bytes, maximum is ${MAX_HEADER_BYTES}`,
    );
  }
  if (body.length > MAX_BODY_BYTES) {
    throw new FrameError(`Frame body is ${body.length} bytes, maximum is ${MAX_BODY_BYTES}`);
  }
  const frame = new Uint8Array(PREFIX_BYTES + headerBytes.length + body.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, headerBytes.length);
  view.setUint32(4, body.length);
  frame.set(headerBytes, PREFIX_BYTES);
  frame.set(body, PREFIX_BYTES + headerBytes.length);
  return frame;
}

/**
 * Incremental decoder. Feed it bytes as they arrive; it returns every frame completed by the bytes so far.
 * After a `FrameError` the decoder is unusable and the connection must be closed.
 */
export class FrameDecoder {
  private buffer = new Uint8Array(0);
  private length = 0;
  private failed = false;

  push(chunk: Uint8Array): Frame[] {
    if (this.failed) throw new FrameError("Frame decoder already failed");
    this.append(chunk);
    const frames: Frame[] = [];
    try {
      for (;;) {
        const frame = this.next();
        if (frame === undefined) return frames;
        frames.push(frame);
      }
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  private next(): Frame | undefined {
    if (this.length < PREFIX_BYTES) return undefined;
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, PREFIX_BYTES);
    const headerLength = view.getUint32(0);
    const bodyLength = view.getUint32(4);
    // Check the limits as soon as the prefix arrives, so an oversized frame is rejected unbuffered.
    if (headerLength > MAX_HEADER_BYTES) {
      throw new FrameError(`Frame header is ${headerLength} bytes, maximum is ${MAX_HEADER_BYTES}`);
    }
    if (bodyLength > MAX_BODY_BYTES) {
      throw new FrameError(`Frame body is ${bodyLength} bytes, maximum is ${MAX_BODY_BYTES}`);
    }
    const total = PREFIX_BYTES + headerLength + bodyLength;
    if (this.length < total) return undefined;

    const header = parseHeader(this.buffer.subarray(PREFIX_BYTES, PREFIX_BYTES + headerLength));
    const body = this.buffer.slice(PREFIX_BYTES + headerLength, total);
    this.consume(total);
    return { header, body };
  }

  private append(chunk: Uint8Array): void {
    const needed = this.length + chunk.length;
    if (needed > this.buffer.length) {
      // Grow geometrically so that many small chunks of one large body stay linear.
      const grown = new Uint8Array(Math.max(needed, this.buffer.length * 2, 4096));
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.length);
    this.length = needed;
  }

  private consume(count: number): void {
    this.buffer.copyWithin(0, count, this.length);
    this.length -= count;
  }
}

function parseHeader(bytes: Uint8Array): FrameHeader {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new FrameError("Frame header is not valid UTF-8");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new FrameError("Frame header is not valid JSON");
  }
  const parsed = headerSchema.safeParse(json);
  if (!parsed.success) throw new FrameError("Frame header must be a JSON object");
  return parsed.data;
}
