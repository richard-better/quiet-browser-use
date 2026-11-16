import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { decodeJpeg } from "./jpeg";

// Chromium's screenshot at quality 70 of a 96x40 page: green left half, blue right half, and an
// orange 20x16 box at (60, 12). The expected pixels are what Chromium itself decodes there; it
// interpolates the half-resolution colour planes, the decoder takes their nearest sample, so the
// two differ by a few levels near an edge.
const fixture = readFileSync(new URL("./fixtures/three-colours.jpg", import.meta.url));

test("a Chromium screenshot decodes to the pixels Chromium decodes", () => {
  const pixels = decodeJpeg(fixture);
  expect([pixels.width, pixels.height]).toEqual([96, 40]);
  const chromium: [number, number, number[]][] = [
    [10, 10, [0, 129, 2]],
    [30, 30, [0, 129, 2]],
    [55, 5, [4, 0, 254]],
    [70, 20, [250, 167, 1]],
    [90, 35, [0, 0, 254]],
  ];
  for (const [x, y, expected] of chromium)
    pixels.rgb(x, y).forEach((value, channel) => {
      expect(Math.abs(value - expected[channel]!)).toBeLessThanOrEqual(6);
    });
});

test("anything but a baseline JPEG is refused", () => {
  expect(() => decodeJpeg(Buffer.from("not an image"))).toThrow("Not a JPEG.");
  const progressive = Buffer.from(fixture);
  const frame = progressive.indexOf(Buffer.from([0xff, 0xc0]));
  progressive[frame + 1] = 0xc2;
  expect(() => decodeJpeg(progressive)).toThrow("Only baseline JPEGs are supported.");
});
