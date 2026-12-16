import type { DeflateOptions } from '../flate/deflate.ts';

import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { paeth } from '../filter/predictor.ts';
import { createDeflateStream } from '../flate/deflate.ts';
import { crc32 } from '../png/crc32.ts';

import { RenderMemory } from './renderMemory.ts';

interface EncodePngOptions {
  /** Writes RGB when every alpha sample is 255. Defaults to RGBA even for opaque images. */
  readonly opaque?: boolean;
  /** Zlib compression level from 0 (stored blocks) to 9. Defaults to 1. */
  readonly level?: DeflateOptions['level'];
  /** Defaults to adaptive filtering by the smallest sum of absolute signed residuals, breaking ties by the lowest filter number. Use 'none' to write every scanline without prediction. */
  readonly filter?: 'adaptive' | 'none';
  /** Shares the working buffer limit, which defaults to 32 MiB. */
  readonly memory?: RenderMemory;
}

type RgbaSamples = Uint8Array | Uint8ClampedArray;
type FilterTag = 0 | 1 | 2 | 3 | 4;

// PNG Third Edition, 5.2 and 11.2.1.
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const MAX_DIMENSION = 2_147_483_647;
const PNG_OVERHEAD = SIGNATURE.length + 6 * 12 + 13 + 1 + 4 + 32;
const FILTER_CHUNK_BYTES = 65_536;

const dimensionIsValid = (value: number): boolean => Number.isInteger(value) && value > 0 && value <= MAX_DIMENSION;

const isOpaque = (rgba: RgbaSamples): boolean => {
  for (let index = 3; index < rgba.length; index += 4) {
    if (rgba[index] !== 255) {
      return false;
    }
  }
  return true;
};

// PNG Third Edition, 12.7 scores the filtered bytes as signed differences: |((d + 128) & 255) - 128| for a difference d.
const residualCost = (difference: number): number => {
  const shifted = (difference + 128) & 255;
  return shifted < 128 ? 128 - shifted : shifted - 128;
};

// Whether the row from `start` repeats the row above it in every byte, alpha included.
const repeatsAbove = (rgba: RgbaSamples, start: number, stride: number): boolean => {
  if (start === 0) {
    return false;
  }
  for (let index = start, end = start + stride; index < end; index++) {
    if (rgba[index] !== rgba[index - stride]) {
      return false;
    }
  }
  return true;
};

// Whether every colour sample of the row from `start` is 0.
const zeroRow = (rgba: RgbaSamples, start: number, stride: number, channels: number): boolean => {
  for (let pixel = start, end = start + stride; pixel < end; pixel += 4) {
    for (let channel = 0; channel < channels; channel++) {
      if (rgba[pixel + channel] !== 0) {
        return false;
      }
    }
  }
  return true;
};

// Whether the pixel at `index` repeats its left, upper and upper-left neighbours in every byte, alpha included, so that Sub, Up, Average and Paeth all predict it exactly (PNG Third Edition, 9.2 to 9.4); never called on the first row or column.
const flatPixel = (rgba: RgbaSamples, index: number, stride: number): boolean => {
  for (let channel = 0; channel < 4; channel++) {
    const value = rgba[index + channel];
    if (value !== rgba[index + channel - 4] || value !== rgba[index + channel - stride] || value !== rgba[index + channel - 4 - stride]) {
      return false;
    }
  }
  return true;
};

// PNG Third Edition, 12.7: the filter with the smallest sum of absolute signed residuals, ties going to the lowest filter number.
const chooseFilter = (rgba: RgbaSamples, start: number, stride: number, channels: number, repeated: boolean): FilterTag => {
  // A repeated row scores 0 under Up, the least any filter scores. None and Sub score 0 only when every colour sample is 0, and None, the lowest filter number, then wins the tie.
  if (repeated) {
    return zeroRow(rgba, start, stride, channels) ? 0 : 2;
  }
  let none = 0;
  let sub = 0;
  let up = 0;
  let average = 0;
  let paethScore = 0;
  const end = start + stride;
  const firstRow = start === 0;
  for (let pixel = start; pixel < end; pixel += 4) {
    const firstPixel = pixel === start;
    if (!firstPixel && !firstRow && flatPixel(rgba, pixel, stride)) {
      // Every filter but None leaves a residual of 0, so only None's score grows.
      for (let channel = 0; channel < channels; channel++) {
        none += residualCost(rgba[pixel + channel] ?? 0);
      }
      continue;
    }
    for (let channel = 0; channel < channels; channel++) {
      const index = pixel + channel;
      const value = rgba[index] ?? 0;
      const left = firstPixel ? 0 : (rgba[index - 4] ?? 0);
      const above = firstRow ? 0 : (rgba[index - stride] ?? 0);
      const corner = firstPixel || firstRow ? 0 : (rgba[index - 4 - stride] ?? 0);
      none += residualCost(value);
      sub += residualCost(value - left);
      up += residualCost(value - above);
      average += residualCost(value - ((left + above) >> 1));
      paethScore += residualCost(value - paeth(left, above, corner));
    }
  }
  const minimum = Math.min(none, sub, up, average, paethScore);
  if (none === minimum) {
    return 0;
  }
  if (sub === minimum) {
    return 1;
  }
  if (up === minimum) {
    return 2;
  }
  if (average === minimum) {
    return 3;
  }
  return 4;
};

// PNG Third Edition, 9.2 to 9.4: predict from unfiltered neighbours, using zero outside the image, then subtract; the caller stores the difference modulo 256.
const filtered = (tag: FilterTag, value: number, left: number, above: number, corner: number): number => {
  switch (tag) {
    case 0:
      return value;
    case 1:
      return value - left;
    case 2:
      return value - above;
    case 3:
      return value - ((left + above) >> 1);
    case 4:
      return value - paeth(left, above, corner);
  }
};

const compressRows = (
  rgba: RgbaSamples,
  stride: number,
  channels: number,
  filteredBytes: number,
  level: NonNullable<DeflateOptions['level']>,
  adaptive: boolean,
): Array<Uint8Array<ArrayBuffer>> => {
  const deflater = createDeflateStream({ level });
  const parts: Array<Uint8Array<ArrayBuffer>> = [];
  const buffer = allocate(Uint8Array, Math.min(filteredBytes, FILTER_CHUNK_BYTES), 'a chunk of filtered PNG rows');
  let used = 0;
  const flush = (): void => {
    parts.push(...deflater.push(buffer));
    used = 0;
  };
  const zeros = (count: number): void => {
    let left = count;
    while (left > 0) {
      const run = Math.min(left, buffer.length - used);
      buffer.fill(0, used, used + run);
      used += run;
      left -= run;
      if (used === buffer.length) {
        flush();
      }
    }
  };
  const rowBytes = (stride / 4) * channels;
  for (let start = 0; start < rgba.length; start += stride) {
    const repeated = adaptive && repeatsAbove(rgba, start, stride);
    const tag = adaptive ? chooseFilter(rgba, start, stride, channels, repeated) : 0;
    buffer[used++] = tag;
    if (used === buffer.length) {
      flush();
    }
    // A repeated row filters to zeros under Up, and None is chosen for it only when its samples are all zeros.
    if (repeated) {
      zeros(rowBytes);
      continue;
    }
    const firstRow = start === 0;
    for (let pixel = start, end = start + stride; pixel < end; pixel += 4) {
      const firstPixel = pixel === start;
      // A flat pixel filters to zeros under every filter but None; one that would cross the end of the buffer takes the general path, which writes the same zeros.
      if (tag !== 0 && !firstPixel && !firstRow && used + channels <= buffer.length && flatPixel(rgba, pixel, stride)) {
        for (let channel = 0; channel < channels; channel++) {
          buffer[used++] = 0;
        }
        if (used === buffer.length) {
          flush();
        }
        continue;
      }
      for (let channel = 0; channel < channels; channel++) {
        const index = pixel + channel;
        const left = firstPixel ? 0 : (rgba[index - 4] ?? 0);
        const above = firstRow ? 0 : (rgba[index - stride] ?? 0);
        const corner = firstPixel || firstRow ? 0 : (rgba[index - 4 - stride] ?? 0);
        buffer[used++] = filtered(tag, rgba[index] ?? 0, left, above, corner);
        if (used === buffer.length) {
          flush();
        }
      }
    }
  }
  parts.push(...deflater.push(buffer.subarray(0, used)), deflater.finish());
  return parts;
};

// Bounds live byte buffers for F filtered bytes, B = min(F, 1 MiB), and at most C compressed bytes.
const workingBytes = (filteredBytes: number, level: number): number => {
  const block = Math.min(filteredBytes, 1_048_576);
  // Fixed codes cost at most 9 bits per input byte plus 10 bits per block, and dynamic codes are only written when smaller.
  const compressed =
    level === 0
      ? filteredBytes + 5 * Math.ceil(filteredBytes / 65_535) + 6
      : Math.ceil((9 * filteredBytes + 10 * Math.ceil(filteredBytes / 1_048_576)) / 8) + 6;
  // Compression retains C bytes, at most 14B for input growth, tokens, LZ77 links and writer buffers, and 512 KiB for the hash table, filter chunk and fixed buffers.
  // Assembly retains the compressed pieces and the final PNG, plus at most 50 bytes of metadata payloads.
  return Math.max(compressed + 14 * block + 524_288, 2 * compressed + PNG_OVERHEAD + 50);
};

const bigEndian = (values: ReadonlyArray<number>): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (const [index, value] of values.entries()) {
    view.setUint32(index * 4, value);
  }
  return bytes;
};

const assemblePng = (width: number, height: number, colorType: 2 | 6, compressed: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const length = compressed.reduce((sum, part) => sum + part.length, 0);
  const png = allocate(Uint8Array, PNG_OVERHEAD + length, 'a PNG file');
  const view = new DataView(png.buffer);
  png.set(SIGNATURE);
  let offset = SIGNATURE.length;

  // PNG Third Edition, 5.3 and 5.5: write length, type, and data, then CRC-32 over the type and data.
  const writeChunk = (type: string, parts: ReadonlyArray<Uint8Array>, size: number): void => {
    view.setUint32(offset, size);
    offset += 4;
    const crcStart = offset;
    for (let index = 0; index < 4; index++) {
      png[offset++] = type.charCodeAt(index);
    }
    for (const part of parts) {
      png.set(part, offset);
      offset += part.length;
    }
    view.setUint32(offset, crc32(png.subarray(crcStart, offset)));
    offset += 4;
  };

  // PNG Third Edition, 11.2: 8-bit truecolour, optionally with alpha, using deflate, filter method 0 and no interlace.
  const header = new Uint8Array(13);
  header.set(bigEndian([width, height]));
  header[8] = 8;
  header[9] = colorType;
  writeChunk('IHDR', [header], 13);
  // PNG Third Edition, 11.3.2.5, Tables 16 and 17: perceptual intent and the sRGB gamma and chromaticities.
  writeChunk('sRGB', [Uint8Array.of(0)], 1);
  writeChunk('gAMA', [bigEndian([45_455])], 4);
  writeChunk('cHRM', [bigEndian([31_270, 32_900, 64_000, 33_000, 30_000, 60_000, 15_000, 6000])], 32);
  writeChunk('IDAT', compressed, length);
  writeChunk('IEND', [], 0);
  return png;
};

/** Encodes tightly packed, straight-alpha 8-bit sRGB samples, up to the memory's pixel limit, by default 2,097,152 pixels (max-render-pixels). */
export const encodePng = (
  width: number,
  height: number,
  rgba: RgbaSamples,
  { opaque = false, level = 1, filter = 'adaptive', memory = new RenderMemory() }: EncodePngOptions = {},
): Uint8Array<ArrayBuffer> => {
  if (!dimensionIsValid(width) || !dimensionIsValid(height)) {
    throw new InvalidArgumentError('PNG dimensions must be integers from 1 to 2,147,483,647.', 'invalid-image-options');
  }
  const pixels = width * height;
  memory.checkPixels(pixels);
  if (!(isUint8Array(rgba) || isUint8ClampedArray(rgba)) || rgba.length !== pixels * 4) {
    throw new InvalidArgumentError('PNG samples must contain four bytes per pixel.', 'invalid-stream-data');
  }
  const samples = rgba.subarray(0, pixels * 4);
  const channels = opaque && isOpaque(samples) ? 3 : 4;
  const filteredBytes = pixels * channels + height;
  return memory.withBytes(workingBytes(filteredBytes, level), () => {
    const compressed = compressRows(samples, width * 4, channels, filteredBytes, level, filter === 'adaptive');
    return assemblePng(width, height, channels === 3 ? 2 : 6, compressed);
  });
};
