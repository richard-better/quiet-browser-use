/**
 * Enough of a JPEG decoder for the scripted model to look at a screenshot: baseline Huffman
 * coding, 8-bit samples, one greyscale or three YCbCr components in one interleaved scan, any
 * sampling factors and restart intervals, which is what Chromium's screenshots are. Anything else,
 * such as a progressive JPEG, is refused.
 */
export type Pixels = { width: number; height: number; rgb(x: number, y: number): number[] };

/** Natural index of each zigzag position. */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
  13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52,
  45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

/** `COSINES[x * 8 + u]`: the inverse DCT's basis, with its 1/sqrt(2) for u = 0 and its 1/2. */
const COSINES = Float64Array.from({ length: 64 }, (_, index) => {
  const [x, u] = [Math.floor(index / 8), index % 8];
  return ((u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
});

type Huffman = Map<number, number>;
type Component = {
  id: number;
  h: number;
  v: number;
  table: number;
  plane: Uint8Array;
  width: number;
};

/** Canonical codes from the counts of each length, keyed by `length << 16 | code`. */
function huffman(counts: Uint8Array, symbols: Uint8Array): Huffman {
  const table: Huffman = new Map();
  let code = 0;
  let at = 0;
  for (let length = 1; length <= 16; length++) {
    for (let n = 0; n < counts[length - 1]!; n++)
      table.set((length << 16) | code++, symbols[at++]!);
    code <<= 1;
  }
  return table;
}

class Bits {
  #byte = 0;
  #left = 0;
  constructor(
    private readonly data: Buffer,
    public at: number,
  ) {}

  bit() {
    if (this.#left === 0) {
      const byte = this.data[this.at++] ?? 0;
      // A stuffed zero after 0xFF is data; any other byte there is a marker, which ends the scan.
      if (byte === 0xff) {
        const next = this.data[this.at]!;
        if (next !== 0) throw new Error(`Unexpected JPEG marker FF${next.toString(16)} in a scan.`);
        this.at++;
      }
      this.#byte = byte;
      this.#left = 8;
    }
    this.#left -= 1;
    return (this.#byte >> this.#left) & 1;
  }

  /** `length` bits as a signed coefficient, as the format extends them. */
  receive(length: number) {
    let value = 0;
    for (let n = 0; n < length; n++) value = (value << 1) | this.bit();
    return length && value < 1 << (length - 1) ? value - (1 << length) + 1 : value;
  }

  decode(table: Huffman) {
    let code = 0;
    for (let length = 1; length <= 16; length++) {
      code = (code << 1) | this.bit();
      const symbol = table.get((length << 16) | code);
      if (symbol !== undefined) return symbol;
    }
    throw new Error("Bad Huffman code in JPEG data.");
  }

  /** Skips to the next byte and past the restart marker there. */
  restart() {
    this.#left = 0;
    if (this.data[this.at] !== 0xff || (this.data[this.at + 1]! & 0xf8) !== 0xd0)
      throw new Error("Missing JPEG restart marker.");
    this.at += 2;
  }
}

function idct(coefficients: Float64Array, out: Uint8Array, stride: number, offset: number) {
  const rows = new Float64Array(64);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) sum += COSINES[x * 8 + u]! * coefficients[y * 8 + u]!;
      rows[y * 8 + x] = sum;
    }
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) sum += COSINES[y * 8 + v]! * rows[v * 8 + x]!;
      out[offset + y * stride + x] = Math.max(0, Math.min(255, Math.round(sum + 128)));
    }
}

export function decodeJpeg(jpeg: Buffer): Pixels {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("Not a JPEG.");
  const quantization = new Map<number, Uint16Array>();
  const dc = new Map<number, Huffman>();
  const ac = new Map<number, Huffman>();
  let components: Component[] = [];
  let width = 0;
  let height = 0;
  let restartInterval = 0;
  let at = 2;
  while (at < jpeg.length) {
    if (jpeg[at] !== 0xff) throw new Error("Bad JPEG segment.");
    const marker = jpeg[at + 1]!;
    if (marker === 0xd9) break;
    const length = jpeg.readUInt16BE(at + 2);
    const body = jpeg.subarray(at + 4, at + 2 + length);
    at += 2 + length;
    if (marker === 0xdb) {
      for (let offset = 0; offset < body.length;) {
        const wide = body[offset]! >> 4;
        const table = new Uint16Array(64);
        for (let n = 0; n < 64; n++)
          table[ZIGZAG[n]!] = wide ? body.readUInt16BE(offset + 1 + 2 * n) : body[offset + 1 + n]!;
        quantization.set(body[offset]! & 15, table);
        offset += 1 + 64 * (wide ? 2 : 1);
      }
    } else if (marker === 0xc4) {
      for (let offset = 0; offset < body.length;) {
        const counts = body.subarray(offset + 1, offset + 17);
        const total = counts.reduce((sum, count) => sum + count, 0);
        const table = huffman(counts, body.subarray(offset + 17, offset + 17 + total));
        (body[offset]! >> 4 ? ac : dc).set(body[offset]! & 15, table);
        offset += 17 + total;
      }
    } else if (marker === 0xdd) restartInterval = body.readUInt16BE(0);
    else if (marker === 0xc0 || marker === 0xc1) {
      if (body[0] !== 8) throw new Error("Only 8-bit JPEGs are supported.");
      height = body.readUInt16BE(1);
      width = body.readUInt16BE(3);
      components = Array.from({ length: body[5]! }, (_, n) => ({
        id: body[6 + 3 * n]!,
        h: body[7 + 3 * n]! >> 4,
        v: body[7 + 3 * n]! & 15,
        table: body[8 + 3 * n]!,
        plane: new Uint8Array(),
        width: 0,
      }));
      if (components.length !== 1 && components.length !== 3)
        throw new Error("Only greyscale and YCbCr JPEGs are supported.");
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc)
      throw new Error("Only baseline JPEGs are supported.");
    else if (marker === 0xda) {
      const scan = Array.from({ length: body[0]! }, (_, n) => ({
        component: components.find((component) => component.id === body[1 + 2 * n])!,
        dc: dc.get(body[2 + 2 * n]! >> 4)!,
        ac: ac.get(body[2 + 2 * n]! & 15)!,
      }));
      if (scan.length !== components.length)
        throw new Error("Only one interleaved scan of every component is supported.");
      const hMax = Math.max(...components.map((component) => component.h));
      const vMax = Math.max(...components.map((component) => component.v));
      const across = Math.ceil(width / (8 * hMax));
      const down = Math.ceil(height / (8 * vMax));
      for (const component of components) {
        component.width = across * component.h * 8;
        component.plane = new Uint8Array(component.width * down * component.v * 8);
      }
      const bits = new Bits(jpeg, at);
      const predictions = scan.map(() => 0);
      const coefficients = new Float64Array(64);
      for (let mcu = 0; mcu < across * down; mcu++) {
        if (restartInterval && mcu > 0 && mcu % restartInterval === 0) {
          bits.restart();
          predictions.fill(0);
        }
        const [column, row] = [mcu % across, Math.floor(mcu / across)];
        scan.forEach(({ component, dc: dcTable, ac: acTable }, index) => {
          const table = quantization.get(component.table)!;
          for (let v = 0; v < component.v; v++)
            for (let h = 0; h < component.h; h++) {
              coefficients.fill(0);
              predictions[index]! += bits.receive(bits.decode(dcTable));
              coefficients[0] = predictions[index]! * table[0]!;
              for (let k = 1; k < 64;) {
                const symbol = bits.decode(acTable);
                const [run, size] = [symbol >> 4, symbol & 15];
                if (size === 0) {
                  if (run !== 15) break;
                  k += 16;
                  continue;
                }
                k += run;
                coefficients[ZIGZAG[k]!] = bits.receive(size) * table[ZIGZAG[k]!]!;
                k += 1;
              }
              const x = (column * component.h + h) * 8;
              const y = (row * component.v + v) * 8;
              idct(coefficients, component.plane, component.width, y * component.width + x);
            }
        });
      }
      const sample = (component: Component, x: number, y: number) =>
        component.plane[
          Math.floor((y * component.v) / vMax) * component.width +
            Math.floor((x * component.h) / hMax)
        ]!;
      return {
        width,
        height,
        rgb(x, y) {
          const [luma, blue, red] = components.map((component) => sample(component, x, y));
          if (blue === undefined || red === undefined) return [luma!, luma!, luma!];
          const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
          return [
            clamp(luma! + 1.402 * (red - 128)),
            clamp(luma! - 0.344136 * (blue - 128) - 0.714136 * (red - 128)),
            clamp(luma! + 1.772 * (blue - 128)),
          ];
        },
      };
    }
  }
  throw new Error("The JPEG has no scan.");
}
