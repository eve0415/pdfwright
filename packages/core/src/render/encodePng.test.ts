import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { decodePng, pngToRgba8 } from '../png/decodePng.ts';

import { encodePng } from './encodePng.ts';
import { RenderMemory } from './renderMemory.ts';

interface Chunk {
  readonly type: string;
  readonly data: Uint8Array;
}

const referenceCrc = (data: Uint8Array): number => {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xed_b8_83_20 : 0);
    }
  }
  return ~crc >>> 0;
};

const parseChunks = (png: Uint8Array): Array<Chunk> => {
  expect(png.subarray(0, 8)).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Array<Chunk> = [];
  let offset = 8;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const end = offset + 8 + length;
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    expect(view.getUint32(end)).toBe(referenceCrc(png.subarray(offset + 4, end)));
    chunks.push({ type, data: png.subarray(offset + 8, end) });
    offset = end + 4;
  }
  expect(offset).toBe(png.length);
  expect(chunks.map(chunk => chunk.type)).toEqual(['IHDR', 'sRGB', 'gAMA', 'cHRM', 'IDAT', 'IEND']);
  return chunks;
};

const filterTags = (chunks: ReadonlyArray<Chunk>, rowBytes: number): Array<number> => {
  const idat = chunks.find(chunk => chunk.type === 'IDAT');
  if (idat === undefined) {
    throw new Error('Missing IDAT');
  }
  const filtered = inflateZlib(idat.data).data;
  const tags: Array<number> = [];
  for (let offset = 0; offset < filtered.length; offset += rowBytes + 1) {
    tags.push(filtered[offset] ?? -1);
  }
  return tags;
};

// PNG Third Edition, 9.4, written out here so that the reference shares no code with the encoder.
const referencePaeth = (left: number, above: number, corner: number): number => {
  const estimate = left + above - corner;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toCorner = Math.abs(estimate - corner);
  if (toLeft <= toAbove && toLeft <= toCorner) {
    return left;
  }
  return toAbove <= toCorner ? above : corner;
};

// Filters each row under all five filters of PNG Third Edition, 9.2 to 9.4, and keeps the one whose bytes, read as signed, have the smallest sum of absolute values, ties going to the lowest filter number.
const referenceFiltered = (width: number, height: number, rgba: Uint8Array, channels: 3 | 4): Uint8Array => {
  const rowBytes = width * channels;
  const sample = (x: number, y: number, channel: number): number => (x < 0 || y < 0 ? 0 : (rgba[(y * width + x) * 4 + channel] ?? 0));
  const output = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    let best = new Uint8Array();
    let bestTag = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let tag = 0; tag < 5; tag++) {
      const row = new Uint8Array(rowBytes);
      for (let x = 0; x < width; x++) {
        for (let channel = 0; channel < channels; channel++) {
          const left = sample(x - 1, y, channel);
          const above = sample(x, y - 1, channel);
          const predictions = [0, left, above, Math.floor((left + above) / 2), referencePaeth(left, above, sample(x - 1, y - 1, channel))];
          row[x * channels + channel] = sample(x, y, channel) - (predictions[tag] ?? 0);
        }
      }
      const score = row.reduce((sum, byte) => sum + (byte < 128 ? byte : 256 - byte), 0);
      if (score < bestScore) {
        best = row;
        bestTag = tag;
        bestScore = score;
      }
    }
    output[y * (rowBytes + 1)] = bestTag;
    output.set(best, y * (rowBytes + 1) + 1);
  }
  return output;
};

interface FilteredStreams {
  readonly filtered: Uint8Array;
  readonly idat: Uint8Array;
}

interface ReferenceComparison {
  readonly actual: FilteredStreams;
  readonly expected: FilteredStreams;
}

// The PNG's filtered scanlines and IDAT data, beside the reference's scanlines and their zlib stream at level 1, the level these tests encode at.
const againstReference = (png: Uint8Array, width: number, height: number, rgba: Uint8Array, opaque: boolean): ReferenceComparison => {
  const idat = parseChunks(png).find(chunk => chunk.type === 'IDAT');
  if (idat === undefined) {
    throw new Error('Missing IDAT');
  }
  const filtered = referenceFiltered(width, height, rgba, opaque ? 3 : 4);
  return { actual: { filtered: inflateZlib(idat.data).data, idat: idat.data }, expected: { filtered, idat: deflateZlib(filtered, { level: 1 }) } };
};

const noise = (length: number): Uint8Array<ArrayBuffer> => {
  let state = 0x12_34_56_78;
  return Uint8Array.from({ length }, () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state >>> 24;
  });
};

const gradient = Uint8Array.from({ length: 5 * 4 * 4 }, (_, index) => {
  const c = index % 4;
  const x = Math.floor(index / 4) % 5;
  const y = Math.floor(index / 20);
  return 18 + x * (5 + c * 5) + y * (16 - c * 4) + c * 9;
});

const rowA = [96, 50, 200, 44, 194, 70, 40, 220, 76, 36, 100, 80];
const rowB = [48, 25, 100, 22, 121, 47, 70, 121, 98, 41, 85, 100];

const fixtures = [
  { name: 'gradient', width: 5, height: 4, rgba: gradient, tags: [1, 4, 4, 4], hash: '35d0922966e6380c2fd6e9c6ad9a06f55b88f6e295b68e0eab533c5812693ac8' },
  { name: 'noise', width: 7, height: 3, rgba: noise(7 * 3 * 4), tags: [3, 1, 0], hash: '1cc3a90fc5616c5d26d5e55718be3b392ab11fec33a0eef0784da457b13eccd1' },
  {
    name: 'one pixel',
    width: 1,
    height: 1,
    rgba: Uint8Array.of(71, 19, 240, 0),
    tags: [0],
    hash: '7683459dea8ee962825f7e048e62cd0a0996e00336aea6e85eb5de223aa62859',
  },
  {
    name: 'one row',
    width: 3,
    height: 1,
    rgba: Uint8Array.of(5, 150, 250, 200, 20, 151, 255, 200, 31, 152, 1, 200),
    tags: [1],
    hash: '39122c0eda996513bdedbd6bb8b596d78942f8902cc7fd585859ebcd5bdb0dbd',
  },
  {
    name: 'one column',
    width: 1,
    height: 3,
    rgba: Uint8Array.of(25, 55, 95, 240, 25, 55, 95, 240, 24, 56, 98, 0),
    tags: [0, 2, 2],
    hash: 'a65792075d0d15c27303da56c0215df8d54f18aae892d3a401d24212d9f8be7d',
  },
  {
    name: 'alternating rows',
    width: 3,
    height: 4,
    rgba: Uint8Array.of(...rowA, ...rowB, ...rowA, ...rowB),
    tags: [3, 3, 2, 3],
    hash: '85179aa85c64f83c1c78cee71d320a1b8c51419cf500d4834c66614ddb6dbc88',
  },
  {
    // The first row's average residuals score lowest only with the predictor rounded down, and scoring alpha would change the choice.
    name: 'opaque rows',
    width: 3,
    height: 3,
    rgba: Uint8Array.of(
      50,
      2,
      67,
      255,
      79,
      157,
      235,
      255,
      19,
      244,
      142,
      255,
      198,
      245,
      44,
      255,
      215,
      57,
      190,
      255,
      138,
      55,
      195,
      255,
      219,
      163,
      121,
      255,
      109,
      136,
      152,
      255,
      214,
      118,
      152,
      255,
    ),
    opaque: true,
    tags: [3, 1, 4],
    hash: '82142959b2c11f003229a5fd6488ab2fbfb040b98319fe531df246c06e042895',
  },
];

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it.each(fixtures)('encodes $name with the selected row filters and exact PNG bytes', async ({ width, height, rgba, opaque = false, tags, hash }) => {
  const png = encodePng(width, height, rgba, { opaque });
  const chunks = parseChunks(png);
  expect(filterTags(chunks, width * (opaque ? 3 : 4))).toEqual(tags);
  const decoded = decodePng(png);
  expect(decoded).toMatchObject({ width, height, colorType: opaque ? 'rgb' : 'rgba', bitDepth: 8 });
  expect(pngToRgba8(decoded)).toEqual(rgba);
  expect(await sha256(png)).toBe(hash);
});

it('writes a perceptual sRGB chunk with its standard gamma and chromaticities', () => {
  const chunks = parseChunks(encodePng(1, 1, Uint8Array.of(200, 101, 17, 0)));
  expect(chunks.filter(chunk => chunk.type !== 'IDAT')).toEqual([
    { type: 'IHDR', data: Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0) },
    { type: 'sRGB', data: Uint8Array.of(0) },
    { type: 'gAMA', data: Uint8Array.of(0, 0, 177, 143) },
    {
      type: 'cHRM',
      data: Uint8Array.from('00007a26000080840000fa00000080e8000075300000ea6000003a9800001770'.match(/../gu) ?? [], byte => Number.parseInt(byte, 16)),
    },
    { type: 'IEND', data: new Uint8Array() },
  ]);
});

it('omits alpha only when enabled and every pixel is opaque', () => {
  const rgba = Uint8ClampedArray.of(3, 132, 251, 255, 20, 4, 8, 255, 39, 52, 95, 255, 244, 17, 15, 255);
  expect(decodePng(encodePng(2, 2, rgba)).colorType).toBe('rgba');
  const opaque = decodePng(encodePng(2, 2, rgba, { opaque: true }));
  expect(opaque.colorType).toBe('rgb');
  expect(opaque.samples).toEqual(Uint8Array.of(3, 132, 251, 20, 4, 8, 39, 52, 95, 244, 17, 15));
  rgba[15] = 254;
  const translucent = decodePng(encodePng(2, 2, rgba, { opaque: true }));
  expect(translucent.colorType).toBe('rgba');
  expect(pngToRgba8(translucent)).toEqual(Uint8Array.from(rgba));
});

it('keeps alpha when only the first pixel is translucent', () => {
  const rgba = Uint8ClampedArray.of(3, 132, 251, 254, 20, 4, 8, 255, 39, 52, 95, 255, 244, 17, 15, 255);
  const decoded = decodePng(encodePng(2, 2, rgba, { opaque: true }));
  expect(decoded.colorType).toBe('rgba');
  expect(pngToRgba8(decoded)).toEqual(Uint8Array.from(rgba));
});

it('can store every row without filtering or compression', () => {
  const png = encodePng(5, 4, gradient, { filter: 'none', level: 0 });
  const chunks = parseChunks(png);
  expect(filterTags(chunks, 5 * 4)).toEqual([0, 0, 0, 0]);
  expect(chunks.find(chunk => chunk.type === 'IDAT')?.data[2]).toBe(1);
  expect(pngToRgba8(decodePng(png))).toEqual(gradient);
});

it('preserves filters and samples when an RGB row crosses a compression block', async () => {
  const width = 350_000;
  const rgba = noise(width * 4);
  for (let index = 3; index < rgba.length; index += 4) {
    rgba[index] = 255;
  }
  const decoded = decodePng(encodePng(width, 1, rgba, { opaque: true, level: 1 }));
  expect(decoded).toMatchObject({ width, height: 1, colorType: 'rgb' });
  expect(await sha256(pngToRgba8(decoded))).toBe(await sha256(rgba));
});

it('accepts exactly 2,097,152 pixels and rejects the next pixel', async () => {
  const rgba = new Uint8Array(2_097_152 * 4);
  const decoded = decodePng(encodePng(2048, 1024, rgba, { filter: 'none', level: 1 }));
  expect(decoded).toMatchObject({ width: 2048, height: 1024 });
  expect(await sha256(pngToRgba8(decoded))).toBe(await sha256(rgba));
  const over = (): Uint8Array => encodePng(2_097_153, 1, rgba);
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
});

it('takes the pixel limit from the render memory it is given', () => {
  const memory = new RenderMemory({ maxPixels: 10 });
  const rgba = noise(10 * 4);
  expect(pngToRgba8(decodePng(encodePng(5, 2, rgba, { memory })))).toEqual(rgba);
  const over = (): Uint8Array => encodePng(11, 1, noise(11 * 4), { memory });
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
  // A raised pixel limit lets the encoder reach its byte reservation, which a zero byte limit refuses.
  const raised = new RenderMemory({ maxPixels: 2_097_153, maxRenderBytes: 0 });
  const beyondDefault = (): Uint8Array => encodePng(2_097_153, 1, new Uint8Array(2_097_153 * 4), { memory: raised });
  expect(beyondDefault).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
});

it('rejects invalid PNG dimensions', () => {
  const rgba = new Uint8Array();
  for (const [width, height] of [
    [0, 1],
    [1, -1],
    [1.5, 1],
    [1, Number.NaN],
    [2_147_483_648, 1],
  ] as const) {
    const encode = (): Uint8Array => encodePng(width, height, rgba);
    expect(encode).toThrow(InvalidArgumentError);
    expect(encode).toThrow(expect.objectContaining({ reason: 'invalid-image-options' }));
  }
  const withinPng = (): Uint8Array => encodePng(1, 2_147_483_647, rgba);
  expect(withinPng).toThrow(ResourceLimitError);
  expect(withinPng).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
});

it('requires exactly four samples per pixel', () => {
  for (const length of [7, 9]) {
    const encode = (): Uint8Array => encodePng(1, 2, new Uint8Array(length));
    expect(encode).toThrow(InvalidArgumentError);
    expect(encode).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
  }
});

it('reserves the encoding buffers for the duration of encoding', () => {
  const rgba = Uint8Array.of(1, 2, 3, 4);
  const memory = new RenderMemory({ maxRenderBytes: 1_048_576 });
  const nested = (): Uint8Array => memory.withBytes(1_048_576, () => encodePng(1, 1, rgba, { memory }));
  expect(nested).toThrow(ResourceLimitError);
  expect(nested).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  expect(pngToRgba8(decodePng(encodePng(1, 1, rgba, { memory })))).toEqual(rgba);
});

// One by one RGBA at level 1 filters F = 5 bytes, bounded by C = ceil((9F + 10) / 8) + 6 = 13 compressed bytes; compression's C + 14F + 524,288 = 524,371 exceeds assembly's 2C + 130 + 50 = 206.
it('reserves the compression bound of a small image exactly', () => {
  const rgba = Uint8Array.of(1, 2, 3, 4);
  expect(pngToRgba8(decodePng(encodePng(1, 1, rgba, { memory: new RenderMemory({ maxRenderBytes: 524_371 }) })))).toEqual(rgba);
  const under = (): Uint8Array => encodePng(1, 1, rgba, { memory: new RenderMemory({ maxRenderBytes: 524_370 }) });
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
});

// 2,000 by 2,000 RGBA at level 0 filters F = 16,002,000 bytes in 245 stored blocks, so C = F + 5 × 245 + 6 = 16,003,231.
// Assembly's 2C + 130 + 50 = 32,006,642 exceeds compression's C + 14 × 1,048,576 + 524,288 = 31,207,583.
it('reserves the assembly bound of a large stored image exactly', () => {
  const rgba = new Uint8Array(2000 * 2000 * 4);
  const encode = (maxRenderBytes: number): Uint8Array =>
    encodePng(2000, 2000, rgba, { level: 0, filter: 'none', memory: new RenderMemory({ maxPixels: 4_000_000, maxRenderBytes }) });
  expect(encode(32_006_642)).toHaveLength(16_003_231 + 130);
  const under = (): Uint8Array => encode(32_006_641);
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
});

// A row that repeats the row above scores 0 under Up, and None takes the tie only where every written sample is 0.
it.each([
  { name: 'black RGB rows', rgba: [0, 0, 0, 255], opaque: true, tags: [0, 0, 0] },
  { name: 'transparent black rows', rgba: [0, 0, 0, 0], opaque: false, tags: [0, 0, 0] },
  { name: 'opaque black RGBA rows', rgba: [0, 0, 0, 255], opaque: false, tags: [1, 2, 2] },
  { name: 'rows of one alpha sample', rgba: [0, 0, 0, 1], opaque: false, tags: [1, 2, 2] },
])('chooses filter $tags for repeated $name', ({ rgba: pixel, opaque, tags }) => {
  const rgba = Uint8Array.from({ length: 3 * 3 * 4 }, (_, index) => pixel[index % 4] ?? 0);
  const png = encodePng(3, 3, rgba, { opaque });
  expect(filterTags(parseChunks(png), 3 * (opaque ? 3 : 4))).toEqual(tags);
  const { actual, expected } = againstReference(png, 3, 3, rgba, opaque);
  expect(actual).toEqual(expected);
});

// Each image sits one step from a shortcut's condition, so a shortcut taken on it can write different bytes, though not on every image: where left equals above, Paeth returns left whatever the corner (PNG Third Edition, 9.4). The row of 1s, 1s and 0s ties None with Sub, so None filters its flat pixel of 1s.
// In the last two images Sub wins the second row by 2 points and Paeth by 1, so a flat pixel that added a point per sample to that filter's score would change the row's tag.
it.each([
  { name: 'rows that differ in their last byte', width: 3, rgba: [9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 6, 9, 8, 7, 5] },
  { name: 'rows that differ in one alpha sample', width: 2, rgba: [40, 41, 42, 200, 40, 41, 42, 200, 40, 41, 42, 201, 40, 41, 42, 200] },
  { name: 'a pixel that differs from its neighbours in alpha only', width: 2, rgba: [3, 200, 9, 128, 3, 200, 9, 128, 3, 200, 9, 128, 3, 200, 9, 0] },
  { name: 'a flat pixel in a row that None filters', width: 3, rgba: [1, 1, 1, 1, 1, 1, 1, 1, 128, 128, 128, 128, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0] },
  { name: 'one column', width: 1, rgba: [30, 0, 0, 255, 30, 0, 0, 255, 30, 0, 1, 255, 0, 0, 0, 255] },
  { name: 'one row', width: 4, rgba: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 6] },
  {
    name: 'a row that Sub filters by a narrow margin',
    width: 4,
    rgba: [5, 0, 2, 5, 0, 255, 5, 1, 5, 5, 5, 5, 5, 5, 5, 5, 5, 1, 5, 2, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
  },
  {
    name: 'a row that Paeth filters by a narrow margin',
    width: 5,
    rgba: [...Array.from({ length: 28 }, () => 5), 5, 5, 5, 1, 5, 5, 4, 1, 3, 1, 3, 9],
  },
])('filters $name as the reference does', ({ width, rgba: samples }) => {
  const rgba = Uint8Array.from(samples);
  const height = rgba.length / 4 / width;
  const { actual, expected } = againstReference(encodePng(width, height, rgba), width, height, rgba, false);
  expect(actual).toEqual(expected);
});

// Filtered bytes reach the compressor in chunks of 65,536. The widths put a filter tag at offset 65,535 or 65,536 of the filtered stream, or end a chunk inside a pixel.
describe.each([
  { width: 1456, opaque: true, at: 'a filter tag at offset 65,535' },
  { width: 1365, opaque: true, at: 'a filter tag at offset 65,536' },
  { width: 1092, opaque: false, at: 'a filter tag at offset 65,535' },
  { width: 1000, opaque: true, at: 'offset 65,536 inside a pixel' },
  { width: 1000, opaque: false, at: 'offset 65,536 inside a pixel' },
])('with $at, width $width and opaque $opaque', ({ width, opaque }) => {
  const height = 24;
  const alpha = (value: number): number => (opaque ? 255 : value);
  it('filters rows that repeat a noisy first row as the reference does', () => {
    const first = noise(width * 4);
    const rgba = Uint8Array.from({ length: width * height * 4 }, (_, index) =>
      index % 4 === 3 ? alpha(first[index % (width * 4)] ?? 0) : (first[index % (width * 4)] ?? 0),
    );
    const { actual, expected } = againstReference(encodePng(width, height, rgba, { opaque }), width, height, rgba, opaque);
    expect(actual).toEqual(expected);
  });
  it('filters flat rows with one changed pixel each as the reference does', () => {
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        rgba.set(x === (y * 3) % 7 ? [11, 200, 30, alpha(127)] : [10, 200, 30, alpha(128)], (y * width + x) * 4);
      }
    }
    const { actual, expected } = againstReference(encodePng(width, height, rgba, { opaque }), width, height, rgba, opaque);
    expect(actual).toEqual(expected);
  });
});

describe('properties', () => {
  it('filters images of repeated rows, flat areas and noise as the reference does', async () => {
    const value = fc.constantFrom(0, 1, 127, 128, 129, 255);
    const image = fc.tuple(fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 16 })).chain(([width, height]) =>
      fc.record({
        width: fc.constant(width),
        height: fc.constant(height),
        opaque: fc.boolean(),
        rows: fc.array(
          fc.record({
            kind: fc.constantFrom('repeat', 'flat', 'change', 'palette', 'noise'),
            pixel: fc.array(value, { minLength: 4, maxLength: 4 }),
            at: fc.nat({ max: width - 1 }),
            palette: fc.array(value, { minLength: width * 4, maxLength: width * 4 }),
            noise: fc.uint8Array({ minLength: width * 4, maxLength: width * 4 }),
          }),
          { minLength: height, maxLength: height },
        ),
      }),
    );
    await fc.assert(
      fc.property(image, ({ width, height, opaque, rows }) => {
        const stride = width * 4;
        const rgba = new Uint8Array(width * height * 4);
        for (const [y, row] of rows.entries()) {
          const start = y * stride;
          const above = y === 0 ? new Uint8Array(stride) : rgba.slice(start - stride, start);
          if (row.kind === 'repeat' || row.kind === 'change') {
            rgba.set(above, start);
          }
          if (row.kind === 'change') {
            rgba.set(row.pixel, start + row.at * 4);
          }
          if (row.kind === 'flat') {
            for (let x = 0; x < width; x++) {
              rgba.set(row.pixel, start + x * 4);
            }
          }
          if (row.kind === 'palette') {
            rgba.set(row.palette, start);
          }
          if (row.kind === 'noise') {
            rgba.set(row.noise, start);
          }
        }
        if (opaque) {
          for (let index = 3; index < rgba.length; index += 4) {
            rgba[index] = 255;
          }
        }
        const { actual, expected } = againstReference(encodePng(width, height, rgba, { opaque }), width, height, rgba, opaque);
        expect(actual).toEqual(expected);
      }),
    );
  });

  it('round-trips small images with generated encoding options', async () => {
    const image = fc.tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 12 })).chain(([width, height]) =>
      fc.record({
        width: fc.constant(width),
        height: fc.constant(height),
        rgba: fc.uint8Array({ minLength: width * height * 4, maxLength: width * height * 4 }),
      }),
    );
    const level = fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
    await fc.assert(
      fc.property(image, level, fc.constantFrom('adaptive', 'none'), fc.boolean(), ({ width, height, rgba }, chosenLevel, filter, opaque) => {
        if (opaque) {
          for (let index = 3; index < rgba.length; index += 4) {
            rgba[index] = 255;
          }
        }
        const decoded = decodePng(encodePng(width, height, rgba, { level: chosenLevel, filter, opaque }));
        expect(decoded).toMatchObject({ width, height, colorType: opaque ? 'rgb' : 'rgba' });
        expect(pngToRgba8(decoded)).toEqual(rgba);
      }),
    );
  });
});
