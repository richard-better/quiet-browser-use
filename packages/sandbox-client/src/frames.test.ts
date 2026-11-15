import { describe, expect, test } from "bun:test";
import { encodeFrame, FrameDecoder, FrameError, MAX_BODY_BYTES, MAX_HEADER_BYTES } from "./frames";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("frames", () => {
  test("round-trips a header and body", () => {
    const frame = encodeFrame({ id: 1, op: "write" }, bytes("payload"));
    const [decoded] = new FrameDecoder().push(frame);
    expect(decoded?.header).toEqual({ id: 1, op: "write" });
    expect(new TextDecoder().decode(decoded?.body)).toBe("payload");
  });

  test("encodes lengths as big-endian u32 prefixes", () => {
    const frame = encodeFrame({ a: 1 }, bytes("xy"));
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint32(0)).toBe(bytes('{"a":1}').length);
    expect(view.getUint32(4)).toBe(2);
  });

  test("reassembles a frame delivered one byte at a time", () => {
    const frame = encodeFrame({ id: 7, type: "result" }, bytes("body bytes"));
    const decoder = new FrameDecoder();
    const decoded = [];
    for (const byte of frame) decoded.push(...decoder.push(Uint8Array.of(byte)));
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.header).toEqual({ id: 7, type: "result" });
    expect(new TextDecoder().decode(decoded[0]?.body)).toBe("body bytes");
  });

  test("returns several frames from one chunk in order", () => {
    const first = encodeFrame({ id: 1 });
    const second = encodeFrame({ id: 2 }, bytes("two"));
    const chunk = new Uint8Array(first.length + second.length);
    chunk.set(first, 0);
    chunk.set(second, first.length);
    const decoded = new FrameDecoder().push(chunk);
    expect(decoded.map((frame) => frame.header.id)).toEqual([1, 2]);
    expect(new TextDecoder().decode(decoded[1]?.body)).toBe("two");
  });

  test("rejects an oversized header from its prefix alone", () => {
    const prefix = new Uint8Array(8);
    new DataView(prefix.buffer).setUint32(0, MAX_HEADER_BYTES + 1);
    expect(() => new FrameDecoder().push(prefix)).toThrow(FrameError);
  });

  test("rejects an oversized body from its prefix alone", () => {
    const prefix = new Uint8Array(8);
    new DataView(prefix.buffer).setUint32(4, MAX_BODY_BYTES + 1);
    expect(() => new FrameDecoder().push(prefix)).toThrow(FrameError);
  });

  test("rejects a header that is not a JSON object", () => {
    const arrayHeader = new Uint8Array(8 + 2);
    new DataView(arrayHeader.buffer).setUint32(0, 2);
    arrayHeader.set(bytes("[]"), 8);
    expect(() => new FrameDecoder().push(arrayHeader)).toThrow(FrameError);
  });

  test("rejects invalid JSON in a header", () => {
    const invalid = new Uint8Array(8 + 3);
    new DataView(invalid.buffer).setUint32(0, 3);
    invalid.set(bytes("{x:"), 8);
    expect(() => new FrameDecoder().push(invalid)).toThrow(FrameError);
  });

  test("a failed decoder refuses further input", () => {
    const decoder = new FrameDecoder();
    const prefix = new Uint8Array(8);
    new DataView(prefix.buffer).setUint32(0, MAX_HEADER_BYTES + 1);
    expect(() => decoder.push(prefix)).toThrow(FrameError);
    expect(() => decoder.push(encodeFrame({ id: 1 }))).toThrow(FrameError);
  });

  test("refuses to encode an oversized header", () => {
    expect(() => encodeFrame({ text: "x".repeat(MAX_HEADER_BYTES) })).toThrow(FrameError);
  });
});
