import type { WorkMeter } from '../error/workBudget.ts';
import type { SegmentedStreamBytes, StreamBytes } from '../object/streamBytes.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { SpanCursor } from '../bytes/spanCursor.ts';
import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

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

// RFC 2083, 6.6: the Paeth predictor picks whichever of left, above and upper left is closest to left + above - upper left, preferring them in that order.
const paeth = (left: number, above: number, upperLeft: number): number => {
  const estimate = left + above - upperLeft;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toUpperLeft = Math.abs(estimate - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) {
    return left;
  }
  return toAbove <= toUpperLeft ? above : upperLeft;
};

const pngRowBytes = ({ colors, bitsPerComponent, columns }: PredictorParameters): number => Math.ceil((colors * bitsPerComponent * columns) / 8);

/** Largest predictor input that can decode to maxDecodedBytes, including any PNG row tags. */
export const predictorInputLimit = (parameters: PredictorParameters, maxDecodedBytes: number): number => {
  if (parameters.predictor < 10) {
    return maxDecodedBytes;
  }
  validatePredictor(parameters);
  // The decoder accepts a partial last row, including a tag followed by no samples.
  return Math.min(Number.MAX_SAFE_INTEGER, maxDecodedBytes + Math.floor(maxDecodedBytes / pngRowBytes(parameters)) + 1);
};

// ISO 32000-1:2008, 7.4.4.4: "The postprediction data for each PNG-predicted row shall begin with an explicit algorithm tag", and the PNG group predicts each byte from the corresponding byte of earlier samples.
const undoPng = (data: Uint8Array, parameters: PredictorParameters, meter: WorkMeter | undefined): Uint8Array => {
  const rowBytes = pngRowBytes(parameters);
  const bytesPerPixel = Math.max(1, Math.ceil((parameters.colors * parameters.bitsPerComponent) / 8));
  const rowCount = Math.ceil(data.length / (rowBytes + 1));
  meter?.charge(data.length - rowCount);
  const output = new Uint8Array(data.length - rowCount);
  let previous = -1;
  for (let row = 0; row < rowCount; row++) {
    const input = row * (rowBytes + 1);
    const tag = data[input] ?? 0;
    if (tag > 4) {
      throw new ParseError(`unknown PNG predictor tag ${String(tag)}`, input);
    }
    const start = row * rowBytes;
    const width = Math.min(rowBytes, data.length - input - 1);
    for (let index = 0; index < width; index++) {
      // "All colour components of samples outside the image (which are necessary for predictions near the boundaries) shall be 0."
      const left = index >= bytesPerPixel ? (output[start + index - bytesPerPixel] ?? 0) : 0;
      const above = previous >= 0 ? (output[previous + index] ?? 0) : 0;
      const upperLeft = previous >= 0 && index >= bytesPerPixel ? (output[previous + index - bytesPerPixel] ?? 0) : 0;
      let prediction = 0;
      if (tag === 1) {
        prediction = left;
      } else if (tag === 2) {
        prediction = above;
      } else if (tag === 3) {
        prediction = Math.floor((left + above) / 2);
      } else if (tag === 4) {
        prediction = paeth(left, above, upperLeft);
      }
      output[start + index] = ((data[input + 1 + index] ?? 0) + prediction) % 256;
    }
    previous = start;
  }
  return output;
};

const undoPngRow = (
  data: Uint8Array,
  input: number,
  output: Uint8Array,
  start: number,
  previous: number,
  width: number,
  bytesPerPixel: number,
  tag: number,
): void => {
  for (let index = 0; index < width; index++) {
    // "All colour components of samples outside the image (which are necessary for predictions near the boundaries) shall be 0."
    const left = index >= bytesPerPixel ? (output[start + index - bytesPerPixel] ?? 0) : 0;
    const above = previous >= 0 ? (output[previous + index] ?? 0) : 0;
    const upperLeft = previous >= 0 && index >= bytesPerPixel ? (output[previous + index - bytesPerPixel] ?? 0) : 0;
    let prediction = 0;
    if (tag === 1) {
      prediction = left;
    } else if (tag === 2) {
      prediction = above;
    } else if (tag === 3) {
      prediction = Math.floor((left + above) / 2);
    } else if (tag === 4) {
      prediction = paeth(left, above, upperLeft);
    }
    output[start + index] = ((data[input + index] ?? 0) + prediction) % 256;
  }
};

const undoPngSpans = (data: SegmentedStreamBytes, parameters: PredictorParameters, meter: WorkMeter | undefined): Uint8Array => {
  const rowBytes = pngRowBytes(parameters);
  const bytesPerPixel = Math.max(1, Math.ceil((parameters.colors * parameters.bitsPerComponent) / 8));
  const rowCount = Math.ceil(data.byteLength / (rowBytes + 1));
  meter?.charge(data.byteLength - rowCount);
  const output = new Uint8Array(data.byteLength - rowCount);
  const cursor = new SpanCursor(data);
  let previous = -1;
  let start = 0;
  while (cursor.remaining > 0) {
    const input = cursor.position;
    const tag = cursor.read() ?? 0;
    if (tag > 4) {
      throw new ParseError(`unknown PNG predictor tag ${String(tag)}`, input);
    }
    const width = Math.min(rowBytes, cursor.remaining);
    cursor.copyInto(output, start, width);
    undoPngRow(output, start, output, start, previous, width, bytesPerPixel, tag);
    previous = start;
    start += width;
  }
  return output;
};

interface Component {
  readonly index: number;
  readonly bits: number;
}

const readComponent = (row: Uint8Array, { index, bits }: Component): number => {
  if (bits === 8) {
    return row[index] ?? 0;
  }
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  // "Samples and their components shall be packed into bytes from high-order to low-order bits."
  const bit = index * bits;
  const shift = 8 - bits - (bit % 8);
  return Math.floor((row[Math.floor(bit / 8)] ?? 0) / 2 ** shift) % 2 ** bits;
};

const writeComponent = (row: Uint8Array, { index, bits }: Component, value: number): void => {
  if (bits === 8) {
    row[index] = value;
  } else if (bits === 16) {
    row[index * 2] = Math.floor(value / 256);
    row[index * 2 + 1] = value % 256;
  } else {
    const bit = index * bits;
    const shift = 8 - bits - (bit % 8);
    const byte = Math.floor(bit / 8);
    const current = row[byte] ?? 0;
    const cleared = current - (Math.floor(current / 2 ** shift) % 2 ** bits) * 2 ** shift;
    row[byte] = cleared + value * 2 ** shift;
  }
};

// ISO 32000-1:2008, 7.4.4.4, NOTE 1: "TIFF Predictor 2 predicts that each colour component of a sample is the same as the corresponding colour component of the sample immediately to its left."
const undoTiff = (data: StreamBytes, parameters: PredictorParameters, meter: WorkMeter | undefined): Uint8Array => {
  const { colors, bitsPerComponent: bits, columns } = parameters;
  const rowBytes = Math.ceil((colors * bits * columns) / 8);
  meter?.charge(data.byteLength);
  let output: Uint8Array;
  if (isUint8Array(data)) {
    output = Uint8Array.from(data);
  } else {
    output = new Uint8Array(data.byteLength);
    new SpanCursor(data).copyInto(output, 0, output.length);
  }
  const modulus = 2 ** bits;
  for (let start = 0; start + rowBytes <= output.length; start += rowBytes) {
    const row = output.subarray(start, start + rowBytes);
    for (let index = colors; index < colors * columns; index++) {
      const component = { index, bits };
      writeComponent(row, component, (readComponent(row, component) + readComponent(row, { index: index - colors, bits })) % modulus);
    }
  }
  return output;
};

/**
 * Reverses the predictor an LZWDecode or FlateDecode stream was encoded with (ISO 32000-1:2008, 7.4.4.4, Table 10).
 * With a meter, the output length is charged to it before the output is allocated; standalone image decoding passes none, since its own limits bound it.
 */
export function undoPredictor(data: Uint8Array, parameters: PredictorParameters, meter: WorkMeter | undefined): Uint8Array;
export function undoPredictor(data: StreamBytes, parameters: PredictorParameters, meter: WorkMeter | undefined): StreamBytes;
export function undoPredictor(data: StreamBytes, parameters: PredictorParameters, meter: WorkMeter | undefined): StreamBytes {
  if (parameters.predictor === 1) {
    return data;
  }
  validatePredictor(parameters);
  if (parameters.predictor === 2) {
    return undoTiff(data, parameters, meter);
  }
  return isUint8Array(data) ? undoPng(data, parameters, meter) : undoPngSpans(data, parameters, meter);
}
