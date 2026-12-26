import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { decodePng, pngToRgba8 } from '../png/decodePng.ts';

import { encodePng } from './publicEncodePng.ts';

const MAX = Number.MAX_SAFE_INTEGER;

interface Chunk {
  readonly type: string;
  readonly data: Uint8Array;
}

const chunksOf = (png: Uint8Array): Array<Chunk> => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Array<Chunk> = [];
  let offset = 8;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    chunks.push({ type: String.fromCharCode(...png.subarray(offset + 4, offset + 8)), data: png.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return chunks;
};

// PNG Third Edition, 11.2.2: the IHDR data holds the width, the height, the bit depth and the colour type, after the signature and the chunk's length and type.
const headerOf = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20), bitDepth: png[24], colourType: png[25] };
};

// PNG Third Edition, 9.2 to 9.4, written out without the encoder's or the decoder's code.
const unfilter = (filtered: Uint8Array, width: number, height: number, bytesPerPixel: number) => {
  const stride = width * bytesPerPixel;
  expect(filtered).toHaveLength(height * (stride + 1));
  const samples = new Uint8Array(height * stride);
  const tags = new Set<number>();
  for (let row = 0; row < height; row++) {
    const tag = filtered[row * (stride + 1)] ?? -1;
    tags.add(tag);
    for (let x = 0; x < stride; x++) {
      const left = x >= bytesPerPixel ? (samples[row * stride + x - bytesPerPixel] ?? 0) : 0;
      const up = row > 0 ? (samples[(row - 1) * stride + x] ?? 0) : 0;
      const corner = row > 0 && x >= bytesPerPixel ? (samples[(row - 1) * stride + x - bytesPerPixel] ?? 0) : 0;
      const estimate = left + up - corner;
      const [distanceLeft, distanceUp, distanceCorner] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - corner)];
      let predicted = 0;
      switch (tag) {
        case 0:
          break;
        case 1:
          predicted = left;
          break;
        case 2:
          predicted = up;
          break;
        case 3:
          predicted = Math.floor((left + up) / 2);
          break;
        case 4:
          predicted = distanceLeft <= distanceUp && distanceLeft <= distanceCorner ? left : distanceUp <= distanceCorner ? up : corner;
          break;
        default:
          throw new RangeError(`filter type ${String(tag)}`);
      }
      samples[row * stride + x] = ((filtered[row * (stride + 1) + 1 + x] ?? 0) + predicted) & 255;
    }
  }
  return { samples, tags };
};

const samplesOf = (png: Uint8Array) => {
  const { width, height, colourType } = headerOf(png);
  const idat = chunksOf(png).filter(chunk => chunk.type === 'IDAT');
  const joined = new Uint8Array(idat.reduce((sum, chunk) => sum + chunk.data.length, 0));
  let at = 0;
  for (const chunk of idat) {
    joined.set(chunk.data, at);
    at += chunk.data.length;
  }
  return unfilter(inflateZlib(joined).data, width, height, colourType === 2 ? 3 : 4);
};

const noise = (length: number, seed: number): Uint8ClampedArray<ArrayBuffer> => {
  let state = seed;
  return Uint8ClampedArray.from({ length }, () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state >>> 24;
  });
};

const withAlpha = (rgba: Uint8ClampedArray<ArrayBuffer>, alpha: (pixel: number) => number): Uint8ClampedArray<ArrayBuffer> => {
  const copy = rgba.slice();
  for (let pixel = 0; pixel < copy.length / 4; pixel++) {
    copy[pixel * 4 + 3] = alpha(pixel);
  }
  return copy;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

// A caller without type checking can pass any value, so the tests do.
const attempt = (page: unknown, options?: unknown): Uint8Array<ArrayBuffer> => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return encodePng(page, options);
};

const encodes =
  (page: unknown, options?: unknown): (() => void) =>
  () => {
    attempt(page, options);
  };

// What the call throws for each value: the error when it is an InvalidArgumentError, else what happened instead.
const refusals = (values: ReadonlyArray<unknown>, call: (value: unknown) => Uint8Array): Array<InvalidArgumentError | string> =>
  values.map((value): InvalidArgumentError | string => {
    try {
      call(value);
      return 'returned';
    } catch (error: unknown) {
      return error instanceof InvalidArgumentError ? error : `threw ${String(error)}`;
    }
  });

// `count` InvalidArgumentErrors of `reason` that name `argument`, as refusals gives them.
const refusedWith = (count: number, reason: 'invalid-limit' | 'png-page' | 'png-options', argument: string): Array<unknown> => {
  const expected: unknown = expect.objectContaining({ reason, argument });
  return Array.from({ length: count }, () => expected);
};

// Seven by five pixels of noise, with alpha samples 0, 1, 254 and 255 among them.
const noisy = noise(7 * 5 * 4, 0x2a_d1_77_05);
const translucent = withAlpha(noisy, pixel => [0, 254, 255, 1, 255][pixel % 5] ?? 0);
const opaque = withAlpha(noisy, () => 255);
const small = { width: 2, height: 1, rgba: Uint8ClampedArray.of(9, 8, 7, 255, 6, 5, 4, 255) };

describe('encodePng page', () => {
  it('refuses a page that is not an object, naming it', () => {
    const pages = [null, undefined, 5, 'page', true, () => undefined, Symbol('page')];
    expect(refusals(pages, page => attempt(page))).toStrictEqual(refusedWith(pages.length, 'png-page', 'page'));
  });

  it('refuses a width that is not a positive safe integer, naming it, whatever the length of rgba', () => {
    const widths = [0, -1, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '2', null, undefined, [2]];
    expect(refusals(widths, width => attempt({ ...small, width }))).toStrictEqual(refusedWith(widths.length, 'png-page', 'page.width'));
    // These pages' rgba has exactly width × height × 4 bytes, so only the width itself can refuse them.
    const exact = [
      { width: 0, height: 1, rgba: new Uint8ClampedArray(0) },
      { width: -1, height: -1, rgba: new Uint8ClampedArray(4) },
      { width: 1.5, height: 2, rgba: new Uint8ClampedArray(12) },
    ];
    expect(refusals(exact, page => attempt(page))).toStrictEqual(refusedWith(exact.length, 'png-page', 'page.width'));
  });

  it('refuses a height that is not a positive safe integer, naming it, whatever the length of rgba', () => {
    const heights = [0, -1, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '1', null, undefined, [1]];
    expect(refusals(heights, height => attempt({ ...small, height }))).toStrictEqual(refusedWith(heights.length, 'png-page', 'page.height'));
    const exact = [
      { width: 1, height: 0, rgba: new Uint8ClampedArray(0) },
      { width: 2, height: 1.5, rgba: new Uint8ClampedArray(12) },
    ];
    expect(refusals(exact, page => attempt(page))).toStrictEqual(refusedWith(exact.length, 'png-page', 'page.height'));
  });

  it('refuses an rgba that is not a Uint8ClampedArray, naming it', () => {
    const bytes = [9, 8, 7, 255, 6, 5, 4, 255];
    const samples = [
      Uint8Array.from(bytes),
      bytes,
      Float32Array.from(bytes),
      new Uint8ClampedArray(bytes).buffer,
      new DataView(new ArrayBuffer(8)),
      null,
      undefined,
      'rgba',
    ];
    expect(refusals(samples, rgba => attempt({ ...small, rgba }))).toStrictEqual(refusedWith(samples.length, 'png-page', 'page.rgba'));
  });

  it('refuses an rgba one byte short or one byte long, naming it, and accepts the exact length', () => {
    const lengths = [0, 4, 7, 9, 12];
    expect(refusals(lengths, length => attempt({ ...small, rgba: new Uint8ClampedArray(Number(length)) }))).toStrictEqual(
      refusedWith(lengths.length, 'png-page', 'page.rgba'),
    );
    const png = encodePng({ ...small, rgba: Uint8ClampedArray.from(small.rgba) });
    expect(headerOf(png)).toStrictEqual({ width: 2, height: 1, bitDepth: 8, colourType: 2 });
  });

  it('reads an rgba by its own length, not by the length of the buffer behind it', () => {
    const wide = new Uint8ClampedArray(16);
    wide.set(small.rgba, 4);
    const view = wide.subarray(4, 12);
    expect(samplesOf(encodePng({ ...small, rgba: view })).samples).toStrictEqual(Uint8Array.of(9, 8, 7, 6, 5, 4));
    const views = [wide.subarray(4, 11), wide.subarray(4, 13)];
    expect(refusals(views, rgba => attempt({ ...small, rgba }))).toStrictEqual(refusedWith(views.length, 'png-page', 'page.rgba'));
  });
});

describe('encodePng options', () => {
  it('refuses options that are not an object, an array among them, naming them', () => {
    const given = [null, 5, 'level', true, () => undefined, Symbol('options'), [], [1]];
    expect(refusals(given, options => attempt(small, options))).toStrictEqual(refusedWith(given.length, 'png-options', 'options'));
  });

  it('encodes with no options and with empty options as with level 1', () => {
    const given = encodePng(small, { level: 1 });
    expect(encodePng(small)).toStrictEqual(given);
    expect(encodePng(small, {})).toStrictEqual(given);
    // Level 0 stores the data in a stored block, which a compressed block does not.
    expect(encodePng(small, { level: 0 })).not.toStrictEqual(given);
  });

  it('refuses a level that is not an integer from 0 to 9, naming it', () => {
    const levels = [-1, 10, 1.5, 0.5, 9.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 32 + 1, '1', true, [1], {}, null];
    expect(refusals(levels, level => attempt(small, { level }))).toStrictEqual(refusedWith(levels.length, 'png-options', 'options.level'));
  });

  it.each([0, 9])('accepts level %i, with the same samples', level => {
    // 16 by 16 identical pixels: stored blocks hold every sample, and a compressed block holds far fewer bytes.
    const flat = { width: 16, height: 16, rgba: Uint8ClampedArray.from({ length: 16 * 16 * 4 }, (_, index) => [200, 100, 50, 255][index % 4] ?? 0) };
    const png = encodePng(flat, { level });
    const idat = chunksOf(png).find(chunk => chunk.type === 'IDAT');
    // 16 rows of 1 tag byte and 48 sample bytes, in a zlib stream of a 2 byte header, 5 bytes of block header and a 4 byte checksum for a stored block.
    const stored = 2 + 5 + 16 * 49 + 4;
    const length = idat?.data.length ?? 0;
    expect([length === stored, length < stored / 4]).toStrictEqual(level === 0 ? [true, false] : [false, true]);
    expect(samplesOf(png).samples).toStrictEqual(Uint8Array.from({ length: 16 * 16 * 3 }, (_, index) => [200, 100, 50][index % 3] ?? 0));
  });

  it.each(['maxPixels', 'maxRenderBytes'])('refuses a %s that is not a non-negative safe integer, naming it', option => {
    const values = [-1, -MAX, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '10', null, [10], true];
    expect(refusals(values, value => attempt(small, { [option]: value }))).toStrictEqual(refusedWith(values.length, 'invalid-limit', `options.${option}`));
  });

  it('accepts a maxPixels at the image area and refuses one pixel under it, and so refuses 0', () => {
    // The image is 7 by 5 pixels, 35 in all.
    expect(headerOf(encodePng({ width: 7, height: 5, rgba: translucent }, { maxPixels: 35 }))).toMatchObject({ width: 7, height: 5 });
    for (const maxPixels of [34, 0]) {
      const encode = encodes({ width: 7, height: 5, rgba: translucent }, { maxPixels });
      expect(encode).toThrow(ResourceLimitError);
      expect(encode).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    }
    // A transposed image has the same area, and 35 pixels is the limit whichever way they are laid out.
    expect(headerOf(encodePng({ width: 5, height: 7, rgba: translucent }, { maxPixels: 35 }))).toMatchObject({ width: 5, height: 7 });
    expect(headerOf(encodePng({ width: 35, height: 1, rgba: translucent }, { maxPixels: 35 }))).toMatchObject({ width: 35, height: 1 });
    expect(headerOf(encodePng({ width: 7, height: 5, rgba: translucent }, { maxPixels: MAX }))).toMatchObject({ width: 7, height: 5 });
  });

  it('refuses a maxRenderBytes of 0, and accepts the largest safe integer', () => {
    const encode = encodes(small, { maxRenderBytes: 0 });
    expect(encode).toThrow(ResourceLimitError);
    expect(encode).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect(headerOf(encodePng(small, { maxRenderBytes: MAX }))).toMatchObject({ width: 2, height: 1 });
  });

  it('takes 2,097,152 pixels by default and refuses one pixel more', () => {
    expect(headerOf(encodePng({ width: 2048, height: 1024, rgba: new Uint8ClampedArray(2048 * 1024 * 4) }))).toMatchObject({ width: 2048, height: 1024 });
    const encode = encodes({ width: 2_097_153, height: 1, rgba: new Uint8ClampedArray(2_097_153 * 4) });
    expect(encode).toThrow(ResourceLimitError);
    expect(encode).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
  });
});

describe('encodePng samples', () => {
  it('writes truecolour when every alpha sample is 255, whatever the other samples', () => {
    const png = encodePng({ width: 7, height: 5, rgba: opaque });
    expect(headerOf(png)).toStrictEqual({ width: 7, height: 5, bitDepth: 8, colourType: 2 });
    const { samples, tags } = samplesOf(png);
    expect(samples).toStrictEqual(Uint8Array.from(opaque.filter((_, index) => index % 4 !== 3)));
    // The noise is filtered by more than one filter, so that unfiltering has more than the none filter to get wrong.
    expect(tags.size).toBeGreaterThan(1);
  });

  it('writes truecolour with alpha when any alpha sample is below 255, with the samples as given', () => {
    const png = encodePng({ width: 7, height: 5, rgba: translucent });
    expect(headerOf(png)).toStrictEqual({ width: 7, height: 5, bitDepth: 8, colourType: 6 });
    expect(samplesOf(png).samples).toStrictEqual(Uint8Array.from(translucent));
    expect(pngToRgba8(decodePng(png))).toStrictEqual(Uint8Array.from(translucent));
  });

  it.each([
    { name: 'the first pixel', pixel: 0 },
    { name: 'a pixel in the middle', pixel: 17 },
    { name: 'the last pixel', pixel: 34 },
  ])('writes alpha when only $name is translucent, by one level or all of them', ({ pixel }) => {
    const pages = [254, 0].map(alpha => {
      const rgba = opaque.slice();
      rgba[pixel * 4 + 3] = alpha;
      return { width: 7, height: 5, rgba };
    });
    const pngs = pages.map(page => encodePng(page));
    expect(pngs.map(png => headerOf(png).colourType)).toStrictEqual([6, 6]);
    expect(pngs.map(png => samplesOf(png).samples)).toStrictEqual(pages.map(page => Uint8Array.from(page.rgba)));
  });

  it('takes only every fourth sample for alpha, whatever the colour samples are', () => {
    // A colour sample of 255 or 254 in the position of an alpha sample must not count: only every fourth sample decides.
    const rgba = opaque.slice();
    for (let index = 0; index < rgba.length; index++) {
      if (index % 4 !== 3) {
        rgba[index] = 254;
      }
    }
    expect(headerOf(encodePng({ width: 7, height: 5, rgba })).colourType).toBe(2);
    const colour = opaque.slice();
    for (let index = 0; index < colour.length; index++) {
      if (index % 4 !== 3) {
        colour[index] = 255;
      }
    }
    expect(headerOf(encodePng({ width: 7, height: 5, rgba: colour })).colourType).toBe(2);
  });

  it('unfilters every row of a gradient, which the encoder filters with the sub and Paeth filters', () => {
    // Each sample grows linearly with the column and the row, by an amount that differs for each of the four channels, so that the Paeth predictor beats the others from the second row.
    const gradient = Uint8ClampedArray.from({ length: 5 * 4 * 4 }, (_, index) => {
      const channel = index % 4;
      const column = Math.floor(index / 4) % 5;
      const row = Math.floor(index / 20);
      return 18 + column * (5 + channel * 5) + row * (16 - channel * 4) + channel * 9;
    });
    const { samples, tags } = samplesOf(encodePng({ width: 5, height: 4, rgba: gradient }));
    expect(samples).toStrictEqual(Uint8Array.from(gradient));
    expect([...tags].toSorted((a, b) => a - b)).toStrictEqual([1, 4]);
  });

  it('keeps a single column and a single row exact', () => {
    const column = { width: 1, height: 5, rgba: translucent.subarray(0, 20) };
    expect(samplesOf(encodePng(column)).samples).toStrictEqual(Uint8Array.from(column.rgba));
    const row = { width: 7, height: 1, rgba: opaque.subarray(0, 28) };
    expect(samplesOf(encodePng(row)).samples).toStrictEqual(Uint8Array.from(row.rgba.filter((_, index) => index % 4 !== 3)));
  });

  it('writes the sRGB chunk, so that the samples are read as sRGB', () => {
    expect(chunksOf(encodePng(small)).map(chunk => chunk.type)).toStrictEqual(['IHDR', 'sRGB', 'gAMA', 'cHRM', 'IDAT', 'IEND']);
  });
});

// A page encoded at exactly the bytes reserved, and refused one byte under.
const reserves = (
  page: { width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> },
  options: Record<string, number>,
  bytes: number,
): Uint8Array => {
  const png = encodePng(page, { ...options, maxRenderBytes: bytes });
  const under = encodes(page, { ...options, maxRenderBytes: bytes - 1 });
  expect(under).toThrow(ResourceLimitError);
  expect(under).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  return png;
};

// The encoder reserves max(C + 14B + 524,288, 2C + 130 + 50) bytes, for F filtered bytes (width × height × 3 or 4 colour samples, and one tag per row), B = min(F, 1,048,576) and C the largest compressed size.
// At level 0, C = F + 5 × ceil(F / 65,535) + 6.
// At any other level, C = ceil((9F + 10 × ceil(F / 1,048,576)) / 8) + 6.
// The first term is the compressor's and the second the assembly's, 130 being the signature, the six chunk headers and checksums, the IHDR data and the other fixed bytes of the PNG.
describe('encodePng working bytes', () => {
  // One by one RGBA at level 1: F = 4 + 1 = 5, B = 5, C = ceil((45 + 10) / 8) + 6 = 13, so the compressor's 13 + 14 × 5 + 524,288 = 524,371 exceeds the assembly's 2 × 13 + 180 = 206.
  it('reserves 524,371 bytes for one translucent pixel at level 1', () => {
    const page = { width: 1, height: 1, rgba: Uint8ClampedArray.of(1, 2, 3, 4) };
    expect(samplesOf(reserves(page, {}, 524_371)).samples).toStrictEqual(Uint8Array.of(1, 2, 3, 4));
  });

  // One by one RGB at level 1: F = 3 + 1 = 4, B = 4, C = ceil((36 + 10) / 8) + 6 = 12, so the compressor's 12 + 14 × 4 + 524,288 = 524,356 exceeds the assembly's 2 × 12 + 180 = 204.
  it('reserves 524,356 bytes, 15 fewer, for one opaque pixel, which is written without alpha', () => {
    const page = { width: 1, height: 1, rgba: Uint8ClampedArray.of(1, 2, 3, 255) };
    expect(samplesOf(reserves(page, {}, 524_356)).samples).toStrictEqual(Uint8Array.of(1, 2, 3));
  });

  // One by one RGBA at level 0: F = 5, B = 5, C = 5 + 5 × 1 + 6 = 16, so the compressor's 16 + 70 + 524,288 = 524,374 exceeds the assembly's 2 × 16 + 180 = 212.
  it('reserves 524,374 bytes at level 0, 3 more than at level 1', () => {
    const page = { width: 1, height: 1, rgba: Uint8ClampedArray.of(1, 2, 3, 4) };
    expect(samplesOf(reserves(page, { level: 0 }, 524_374)).samples).toStrictEqual(Uint8Array.of(1, 2, 3, 4));
    // The level 1 reservation is not enough at level 0.
    const encode = encodes(page, { level: 0, maxRenderBytes: 524_371 });
    expect(encode).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });

  // 1,024 by 1,024 RGBA at level 1: F = 4,194,304 + 1,024 = 4,195,328 passes the 1,048,576 byte block, so B = 1,048,576, and C = ceil((9 × 4,195,328 + 10 × 5) / 8) + 6 = ceil(37,758,002 / 8) + 6 = 4,719,757.
  // The compressor's 4,719,757 + 14 × 1,048,576 + 524,288 = 19,924,109 exceeds the assembly's 2 × 4,719,757 + 180 = 9,439,694.
  it('reserves 19,924,109 bytes for a 1,024 by 1,024 translucent image at level 1, whose block is capped at 1 MiB', async () => {
    const rgba = new Uint8ClampedArray(1024 * 1024 * 4);
    const png = reserves({ width: 1024, height: 1024, rgba }, {}, 19_924_109);
    expect(headerOf(png)).toStrictEqual({ width: 1024, height: 1024, bitDepth: 8, colourType: 6 });
    expect(await sha256(pngToRgba8(decodePng(png)))).toBe(await sha256(Uint8Array.from(rgba)));
  });

  // 2,048 by 2,048 RGBA at level 0: F = 16,777,216 + 2,048 = 16,779,264 in ceil(16,779,264 / 65,535) = 257 stored blocks, so C = 16,779,264 + 5 × 257 + 6 = 16,780,555.
  // The assembly's 2 × 16,780,555 + 180 = 33,561,290 exceeds the compressor's 16,780,555 + 14 × 1,048,576 + 524,288 = 31,984,907, and the default 33,554,432 byte limit.
  it('reserves 33,561,290 bytes for a 2,048 by 2,048 translucent image at level 0, whose assembly outweighs its compression', () => {
    const page = { width: 2048, height: 2048, rgba: new Uint8ClampedArray(2048 * 2048 * 4) };
    const png = reserves(page, { level: 0, maxPixels: 4_194_304 }, 33_561_290);
    expect(headerOf(png)).toStrictEqual({ width: 2048, height: 2048, bitDepth: 8, colourType: 6 });
    expect(png).toHaveLength(16_780_555 + 130);
    // The default limit of 33,554,432 bytes is 6,858 bytes short.
    const byDefault = encodes(page, { level: 0, maxPixels: 4_194_304 });
    expect(byDefault).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
  });
});
