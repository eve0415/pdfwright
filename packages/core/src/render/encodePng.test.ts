import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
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

describe('properties', () => {
  it('round-trips small images with generated encoding options', () => {
    const image = fc.tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 12 })).chain(([width, height]) =>
      fc.record({
        width: fc.constant(width),
        height: fc.constant(height),
        rgba: fc.uint8Array({ minLength: width * height * 4, maxLength: width * height * 4 }),
      }),
    );
    const level = fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
    fc.assert(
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
