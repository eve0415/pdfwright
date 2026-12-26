import type { ColorTransform } from '../color/createColorTransform.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { EvaluationCharge } from '../color/rowConversion.ts';
import { allocate, allocateBytes } from '../error/allocation.ts';
import { SpanCursor } from '../object/spanCursor.ts';
import { isSourceStreamBytes } from '../object/streamBytes.ts';

/** The matte a row was preblended with and the decoded soft-mask alpha of each of its pixels. */
export interface RowMatte {
  readonly values: ReadonlyArray<number>;
  readonly alpha: Float64Array;
}

export interface RowParameters {
  readonly width: number;
  readonly channels: number;
  readonly bits: number;
  readonly transform: ColorTransform;
  readonly decode: ReadonlyArray<number> | undefined;
  readonly matte?: RowMatte | undefined;
}

export const readImageSample = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 8) {
    return row[index] ?? 0;
  }
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  const bit = index * bits;
  const shift = 8 - bits - (bit % 8);
  return Math.floor((row[Math.floor(bit / 8)] ?? 0) / 2 ** shift) % 2 ** bits;
};

// ISO 32000-1:2008, 11.6.5.3: a preblended component is c' = m + alpha * (c - m), so c = m + (c' - m) / alpha. A pixel with alpha 0 is fully transparent and keeps its stored components.
const unblendPixel = (components: Float64Array, matte: ReadonlyArray<number>, alpha: number): void => {
  if (alpha <= 0) {
    return;
  }
  for (let channel = 0; channel < components.length; channel++) {
    const background = matte[channel] ?? 0;
    components[channel] = Math.min(1, Math.max(0, background + ((components[channel] ?? 0) - background) / alpha));
  }
};

const convertRow16 = (input: Uint8Array, parameters: RowParameters, result: Uint8Array): void => {
  const { width, channels, transform } = parameters;
  const source = allocate(Uint16Array, width * channels, "a row of an image's 16-bit samples");
  const converted = allocate(Uint16Array, width * 4, "a row of an image's converted 16-bit samples");
  for (let index = 0; index < source.length; index++) {
    source[index] = readImageSample(input, index, 16);
  }
  transform.convertRow16(source, converted, width);
  for (let index = 0; index < converted.length; index++) {
    result[index * 2] = Math.floor((converted[index] ?? 0) / 256);
    result[index * 2 + 1] = (converted[index] ?? 0) % 256;
  }
};

/** Returns a reader that decodes one pixel's components into a reused buffer. */
const pixelDecoder = (parameters: Pick<RowParameters, 'channels' | 'bits' | 'decode' | 'matte'>): ((input: Uint8Array, pixel: number) => Float64Array) => {
  const { channels, bits, decode, matte } = parameters;
  const maximum = 2 ** bits - 1;
  const source = new Float64Array(channels);
  return (input, pixel) => {
    for (let channel = 0; channel < channels; channel++) {
      const value = readImageSample(input, pixel * channels + channel, bits) / maximum;
      const start = decode?.[channel * 2] ?? 0;
      const end = decode?.[channel * 2 + 1] ?? 1;
      source[channel] = start + value * (end - start);
    }
    if (matte !== undefined) {
      unblendPixel(source, matte.values, matte.alpha[pixel] ?? 0);
    }
    return source;
  };
};

export const convertImageRow = (input: Uint8Array, parameters: RowParameters): Uint8Array => {
  const { width, bits, transform, decode, matte } = parameters;
  const outputBits = bits === 16 ? 16 : 8;
  const result = allocateBytes(width * 4 * (outputBits / 8), "a row of an image's converted samples");
  if (decode === undefined && matte === undefined && bits === 8) {
    transform.convertRow8(input, result, width);
    return result;
  }
  if (decode === undefined && matte === undefined && bits === 16) {
    convertRow16(input, parameters, result);
    return result;
  }
  const decodePixel = pixelDecoder(parameters);
  const converted = new Float64Array(4);
  // The components of the pixel before, of which a gray image has one.
  let [lastFirst, lastSecond, lastThird]: [number, number | undefined, number | undefined] = [Number.NaN, undefined, undefined];
  const charge = new EvaluationCharge();
  for (let pixel = 0; pixel < width; pixel++) {
    const components = decodePixel(input, pixel);
    const [first = 0, second, third] = components;
    // A pixel of the colour before it takes what that one gave, so that a flat area costs one evaluation.
    if (first !== lastFirst || second !== lastSecond || third !== lastThird) {
      transform.convert(components, converted);
      charge.add();
      lastFirst = first;
      lastSecond = second;
      lastThird = third;
    }
    for (let channel = 0; channel < 4; channel++) {
      const value = Math.round((converted[channel] ?? 0) * (2 ** outputBits - 1));
      const index = pixel * 4 + channel;
      if (outputBits === 8) {
        result[index] = value;
      } else {
        result[index * 2] = Math.floor(value / 256);
        result[index * 2 + 1] = value % 256;
      }
    }
  }
  charge.end();
  return result;
};

/** Writes into `target` the gray that `gray` gives each pixel of a row of three components, clipped to 0 to 1, as 16 bits for a row of 16-bit samples and as 8 for any other. */
export const grayImageRow = (
  input: Uint8Array,
  parameters: Pick<RowParameters, 'width' | 'bits' | 'decode'> & { readonly gray: (values: ReadonlyArray<number>) => number },
  target: Uint8Array,
): void => {
  const { width, bits, decode, gray } = parameters;
  const decodePixel = pixelDecoder({ channels: 3, bits, decode, matte: undefined });
  const maximum = bits === 16 ? 65_535 : 255;
  const values = [Number.NaN, Number.NaN, Number.NaN];
  let sample = 0;
  for (let pixel = 0; pixel < width; pixel++) {
    const [first = 0, second = 0, third = 0] = decodePixel(input, pixel);
    // A pixel of the colour before it takes what that one gave.
    if (first !== values[0] || second !== values[1] || third !== values[2]) {
      values[0] = first;
      values[1] = second;
      values[2] = third;
      sample = Math.round(Math.min(1, Math.max(0, gray(values))) * maximum);
    }
    if (bits === 16) {
      target[pixel * 2] = Math.floor(sample / 256);
      target[pixel * 2 + 1] = sample % 256;
    } else {
      target[pixel] = sample;
    }
  }
};

/** Borrows complete rows from their spans and assembles at most one split row at a time. The caller has checked the total byte count. */
export const imageByteRows = function* (input: StreamBytes, rowBytes: number): Generator<Uint8Array> {
  // Data within one page of a source read in pages is read whole, as the view a segment gives; data across pages is read a page at a time.
  const data = isSourceStreamBytes(input) && input.spanCount === 1 ? input.bytes() : input;
  if (isUint8Array(data)) {
    const length = checkByteLength(data).length;
    for (let start = 0; start < length; start += rowBytes) {
      yield data.subarray(start, start + rowBytes);
      checkByteLength(data, length);
    }
    return;
  }
  const cursor = new SpanCursor(data);
  while (cursor.remaining > 0) {
    cursor.checkCurrentSpan();
    const first = cursor.take(rowBytes);
    if (first.length === rowBytes) {
      yield first;
      continue;
    }
    const row = allocateBytes(rowBytes, 'an image row split across spans');
    row.set(first);
    let filled = first.length;
    while (filled < rowBytes) {
      const rest = cursor.take(rowBytes - filled);
      row.set(rest, filled);
      filled += rest.length;
    }
    yield row;
  }
};
