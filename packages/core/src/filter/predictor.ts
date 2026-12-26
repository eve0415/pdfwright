import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';

import { allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { STOP_POLL_BYTES } from '../error/workBudget.ts';

/** The predictor entries of ISO 32000-1:2008, 7.4.4.3, Table 8, with their defaults applied. */
export interface PredictorParameters {
  readonly predictor: number;
  readonly colors: number;
  readonly bitsPerComponent: number;
  readonly columns: number;
}

// ISO 32000-1:2008, 7.4.4.4, Table 10 gives 1 for no prediction and 2 for TIFF Predictor 2. A value of 10 or higher uses PNG prediction.
export const validatePredictor = ({ predictor, colors, bitsPerComponent, columns }: PredictorParameters): void => {
  if (predictor === 1) {
    return;
  }
  // Table 8: Colors "1 or greater (PDF 1.3)"; BitsPerComponent "Valid values are 1, 2, 4, 8, and (PDF 1.5) 16"; Columns "The number of samples in each row".
  if (!Number.isSafeInteger(colors) || colors < 1 || !Number.isSafeInteger(columns) || columns < 1 || ![1, 2, 4, 8, 16].includes(bitsPerComponent)) {
    throw new ParseError('predictor parameters outside ISO 32000-1 Table 8', 0, 'stream-filter');
  }
  if (predictor === 2 || predictor >= 10) {
    return;
  }
  throw new UnsupportedFeatureError(`predictor ${String(predictor)} is not defined by ISO 32000-1 Table 10`, 'stream-filter');
};

// PNG Third Edition, 9.4: the Paeth predictor picks whichever of left, above and upper left is closest to left + above - upper left, preferring them in that order.
export const paeth = (left: number, above: number, upperLeft: number): number => {
  const estimate = left + above - upperLeft;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toUpperLeft = Math.abs(estimate - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) {
    return left;
  }
  return toAbove <= toUpperLeft ? above : upperLeft;
};

/** The bytes of a predictor row, without a PNG row's tag: Columns samples of Colors components of BitsPerComponent bits, rounded up to whole bytes (ISO 32000-1:2008, 7.4.4.3, Table 8). */
export const predictorRowBytes = ({ colors, bitsPerComponent, columns }: PredictorParameters): number => Math.ceil((colors * bitsPerComponent * columns) / 8);

/** Largest predictor input that can decode to maxDecodedBytes, including any PNG row tags, for parameters validatePredictor accepts. */
export const predictorInputLimit = (parameters: PredictorParameters, maxDecodedBytes: number): number => {
  if (parameters.predictor < 10) {
    return maxDecodedBytes;
  }
  // The decoder accepts a partial last row, including a tag followed by no samples.
  return Math.min(Number.MAX_SAFE_INTEGER, maxDecodedBytes + Math.floor(maxDecodedBytes / predictorRowBytes(parameters)) + 1);
};

const copyBytes = (source: Uint8Array, sourceStart: number, target: Uint8Array, targetStart: number, from: number, to: number): void => {
  if (source === target && sourceStart === targetStart) {
    return;
  }
  for (let index = from; index < to; index++) {
    target[targetStart + index] = source[sourceStart + index] ?? 0;
  }
};

/**
 * Undoes the PNG filter type `tag`, 0 to 4, on the bytes `from` to `to` of a row, given that those before `from` are undone (ISO 32000-1:2008, 7.4.4.4; PNG Third Edition, 9.2 to 9.4): byte i is `source[sourceStart + i]` plus its prediction, modulo 256, written to `target[targetStart + i]`.
 * The prediction reads the undone byte `bytesPerPixel` before in `target` and the bytes of the row above from `aboveStart` in `above`, which is undefined for the first row. `source` may be `target` with the same start, which undoes the row in place.
 */
export const undoPngBytes = (
  tag: number,
  source: Uint8Array,
  sourceStart: number,
  target: Uint8Array,
  targetStart: number,
  above: Uint8Array | undefined,
  aboveStart: number,
  from: number,
  to: number,
  bytesPerPixel: number,
): void => {
  // "All colour components of samples outside the image (which are necessary for predictions near the boundaries) shall be 0": the bytes before `lead` have 0 to their left and upper left, and those from `rest` on have both.
  const lead = Math.min(to, bytesPerPixel);
  const rest = Math.max(from, bytesPerPixel);
  if (above === undefined) {
    // With the row above all 0, Up predicts 0, Average half the byte to the left, and Paeth the byte to the left as Sub does.
    if (tag === 1 || tag === 4) {
      copyBytes(source, sourceStart, target, targetStart, from, lead);
      for (let index = rest; index < to; index++) {
        target[targetStart + index] = ((source[sourceStart + index] ?? 0) + (target[targetStart + index - bytesPerPixel] ?? 0)) & 0xff;
      }
    } else if (tag === 3) {
      copyBytes(source, sourceStart, target, targetStart, from, lead);
      for (let index = rest; index < to; index++) {
        target[targetStart + index] = ((source[sourceStart + index] ?? 0) + ((target[targetStart + index - bytesPerPixel] ?? 0) >> 1)) & 0xff;
      }
    } else {
      copyBytes(source, sourceStart, target, targetStart, from, to);
    }
    return;
  }
  if (tag === 1) {
    copyBytes(source, sourceStart, target, targetStart, from, lead);
    for (let index = rest; index < to; index++) {
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + (target[targetStart + index - bytesPerPixel] ?? 0)) & 0xff;
    }
  } else if (tag === 2) {
    for (let index = from; index < to; index++) {
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + (above[aboveStart + index] ?? 0)) & 0xff;
    }
  } else if (tag === 3) {
    for (let index = from; index < lead; index++) {
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + ((above[aboveStart + index] ?? 0) >> 1)) & 0xff;
    }
    for (let index = rest; index < to; index++) {
      const left = target[targetStart + index - bytesPerPixel] ?? 0;
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + ((left + (above[aboveStart + index] ?? 0)) >> 1)) & 0xff;
    }
  } else if (tag === 4) {
    // With 0 to the left and upper left, Paeth predicts the byte above.
    for (let index = from; index < lead; index++) {
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + (above[aboveStart + index] ?? 0)) & 0xff;
    }
    for (let index = rest; index < to; index++) {
      const left = target[targetStart + index - bytesPerPixel] ?? 0;
      const up = above[aboveStart + index] ?? 0;
      const upperLeft = above[aboveStart + index - bytesPerPixel] ?? 0;
      target[targetStart + index] = ((source[sourceStart + index] ?? 0) + paeth(left, up, upperLeft)) & 0xff;
    }
  } else {
    copyBytes(source, sourceStart, target, targetStart, from, to);
  }
};

// Runs the meter's stop checks each time the bytes undone pass a multiple of STOP_POLL_BYTES: a predictor charges its whole output before it allocates it, so no charge runs them while it undoes the rows.
const stopChecks = (meter: WorkMeter | undefined): ((undone: number) => void) => {
  let next = STOP_POLL_BYTES;
  return undone => {
    if (undone >= next) {
      next = undone - (undone % STOP_POLL_BYTES) + STOP_POLL_BYTES;
      meter?.poll();
    }
  };
};

// ISO 32000-1:2008, 7.4.4.4: "The postprediction data for each PNG-predicted row shall begin with an explicit algorithm tag", and the PNG group predicts each byte from the corresponding byte of earlier samples.
const undoPng = (data: Uint8Array, parameters: PredictorParameters, meter: WorkMeter | undefined, held: HeldCount | undefined): Uint8Array<ArrayBuffer> => {
  const rowBytes = predictorRowBytes(parameters);
  const bytesPerPixel = Math.max(1, Math.ceil((parameters.colors * parameters.bitsPerComponent) / 8));
  const rowCount = Math.ceil(data.length / (rowBytes + 1));
  meter?.charge(data.length - rowCount);
  held?.reserve(data.length - rowCount);
  const output = allocateBytes(data.length - rowCount, 'the data a PNG predictor undoes');
  const poll = stopChecks(meter);
  let previous = -1;
  for (let row = 0; row < rowCount; row++) {
    const input = row * (rowBytes + 1);
    const tag = data[input] ?? 0;
    if (tag > 4) {
      throw new ParseError(`unknown PNG predictor tag ${String(tag)}`, input, 'stream-data');
    }
    const start = row * rowBytes;
    const width = Math.min(rowBytes, data.length - input - 1);
    const above = previous >= 0 ? output : undefined;
    for (let from = 0; from < width; from += STOP_POLL_BYTES) {
      const to = Math.min(width, from + STOP_POLL_BYTES);
      undoPngBytes(tag, data, input + 1, output, start, above, previous, from, to, bytesPerPixel);
      poll(start + to);
    }
    previous = start;
  }
  return output;
};

/**
 * Undoes TIFF Predictor 2 in place on the components `from` to `to` of the row that starts at byte `start` of `data`, each of `bits` bits, given that those before `from` are undone: ISO 32000-1:2008, 7.4.4.4, NOTE 1, each component of a sample is predicted from the same component of the sample to its left, so each is the sum of its own value and that one's, modulo 2^bits, and the first sample's `colors` components have nothing to their left.
 * The components are packed from the high-order bit (7.4.4.4: "Samples and their components shall be packed into bytes from high-order to low-order bits"), and the bits after the last component of a row are left as they are.
 */
export const undoTiffComponents = (data: Uint8Array, start: number, colors: number, bits: number, from: number, to: number): void => {
  const first = Math.max(from, colors);
  if (bits === 8) {
    for (let at = start + first; at < start + to; at++) {
      data[at] = ((data[at] ?? 0) + (data[at - colors] ?? 0)) & 0xff;
    }
    return;
  }
  if (bits === 16) {
    for (let at = start + first * 2; at < start + to * 2; at += 2) {
      const left = at - colors * 2;
      const sum = (((data[at] ?? 0) + (data[left] ?? 0)) << 8) + (data[at + 1] ?? 0) + (data[left + 1] ?? 0);
      data[at] = sum >>> 8;
      data[at + 1] = sum;
    }
    return;
  }
  // Of 1, 2 or 4 bits: the byte that holds each component and the one to its left, and how far each is from the byte's low-order end.
  const mask = (1 << bits) - 1;
  const highest = 8 - bits;
  const firstBit = first * bits;
  const leftBit = (first - colors) * bits;
  let at = start + Math.floor(firstBit / 8);
  let shift = highest - (firstBit % 8);
  let leftAt = start + Math.floor(leftBit / 8);
  let leftShift = highest - (leftBit % 8);
  for (let index = first; index < to; index++) {
    const byte = data[at] ?? 0;
    const sum = ((byte >>> shift) + ((data[leftAt] ?? 0) >>> leftShift)) & mask;
    data[at] = (byte & ~(mask << shift)) | (sum << shift);
    shift -= bits;
    if (shift < 0) {
      shift = highest;
      at++;
    }
    leftShift -= bits;
    if (leftShift < 0) {
      leftShift = highest;
      leftAt++;
    }
  }
};

/** The components of `length` bytes of a TIFF Predictor 2 row of `parameters` whose bits have all arrived: all of them for a whole row, and for a partial one each whose last bit it holds. */
export const wholeTiffComponents = ({ colors, bitsPerComponent, columns }: PredictorParameters, length: number): number =>
  Math.min(colors * columns, Math.floor((length * 8) / bitsPerComponent));

// ISO 32000-1:2008, 7.4.4.4 does not say how a partial last row is undone: it is undone as far as its whole components go, as a PNG-predicted one is and as MuPDF undoes it, and the part of a 16-bit component after them is left as it is.
const undoTiff = (data: Uint8Array, parameters: PredictorParameters, meter: WorkMeter | undefined, held: HeldCount | undefined): Uint8Array<ArrayBuffer> => {
  const rowBytes = predictorRowBytes(parameters);
  meter?.charge(data.byteLength);
  held?.reserve(data.byteLength);
  const output = allocateBytes(data.length, 'the data a TIFF predictor undoes');
  output.set(data);
  // A row of one sample has nothing to its left.
  if (parameters.columns === 1) {
    return output;
  }
  const { colors, bitsPerComponent: bits } = parameters;
  const poll = stopChecks(meter);
  const piece = (STOP_POLL_BYTES * 8) / bits;
  for (let start = 0; start < output.length; start += rowBytes) {
    const components = wholeTiffComponents(parameters, Math.min(rowBytes, output.length - start));
    for (let from = 0; from < components; from += piece) {
      const to = Math.min(components, from + piece);
      undoTiffComponents(output, start, colors, bits, from, to);
      poll(start + (to * bits) / 8);
    }
  }
  return output;
};

/**
 * Reverses the predictor an LZWDecode or FlateDecode stream was encoded with (ISO 32000-1:2008, 7.4.4.4, Table 10).
 * With a meter, the output length is charged to it before the output is allocated; image colour conversion passes none, since it charges an image before it undoes the rows one at a time.
 * With `held`, a new output is taken through it before it is allocated, beside `data`, which the caller gives back once it drops it; Predictor 1 returns `data` itself and takes nothing.
 */
export const undoPredictor = <Backing extends ArrayBufferLike>(
  data: Uint8Array<Backing>,
  parameters: PredictorParameters,
  meter: WorkMeter | undefined,
  held?: HeldCount,
): Uint8Array<Backing | ArrayBuffer> => {
  if (parameters.predictor === 1) {
    return data;
  }
  validatePredictor(parameters);
  if (parameters.predictor === 2) {
    return undoTiff(data, parameters, meter, held);
  }
  return undoPng(data, parameters, meter, held);
};
