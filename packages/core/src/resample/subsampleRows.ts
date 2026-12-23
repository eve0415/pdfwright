import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';

import { rowBytes, sampleAt } from './samples.ts';

/** Options for subsampleRows: the layout of the source rows and the size of the target. Other fields are ignored. */
export interface SubsampleRowsOptions {
  /** Samples in a source row, a positive safe integer. */
  readonly width: number;
  /** Source rows, a positive safe integer. */
  readonly height: number;
  /** Values of each sample, a positive safe integer counting any alpha, for which width × channels × bitsPerComponent, the bits of a row, is a safe integer. */
  readonly channels: number;
  /** Bits of each value: 1, 2, 4, 8 or 16, packed from the most significant bit, each row starting on a byte and a 16-bit value taking two bytes, high byte first (ISO 32000-1:2008, 8.9.3). */
  readonly bitsPerComponent: number;
  /** Samples in a target row, from 1 to `width`. */
  readonly targetWidth: number;
  /** Target rows, from 1 to `height`. */
  readonly targetHeight: number;
}

/** The source index each target index takes along one axis of `source` samples reduced onto `target`, in order: floor((2i + 1) × source / (2 × target)), the source sample under the centre of target sample i. Internal. */
export interface NearestSteps {
  /** The source index of the next target index. */
  next(): number;
}

/**
 * Steps through floor((2i + 1) × source / (2 × target)) for i = 0, 1, … with integers only: the quotient and remainder of (2i + 1) × source by 2 × target, which grow by floor(source / target) and 2 × (source mod target) each step, carrying once when the remainder reaches 2 × target.
 * For i below target, each index it returns is below source and each remainder below 4 × target, so those are exact while 4 × target and source are at most 2^53. Internal.
 */
export const nearestSteps = (source: number, target: number): NearestSteps => {
  const twice = target * 2;
  let remainder = source % twice;
  let quotient = (source - remainder) / twice;
  const stepRemainder = (source % target) * 2;
  const stepQuotient = (source - (source % target)) / target;
  return {
    next: () => {
      const index = quotient;
      quotient += stepQuotient;
      remainder += stepRemainder;
      if (remainder >= twice) {
        remainder -= twice;
        quotient += 1;
      }
      return index;
    },
  };
};

const refusedOption = (name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`subsampleRows: ${name} ${shownValue(value)} is not ${expected}`, 'resample-options', name === 'options' ? name : `options.${name}`);

const positive = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw refusedOption(name, value, 'a positive safe integer');
  }
  return value;
};

// Writes into `out` the samples of `row` the target columns take, packed as the source packs them, leaving the pad bits of a fresh row zero (ISO 32000-1:2008, 8.9.3).
const pick = (row: Uint8Array, width: number, targetWidth: number, channels: number, bits: number, out: Uint8Array): void => {
  // floor((i + 1/2) × width / targetWidth) is unchanged by dropping a half unit from the numerator.
  // The numerator stays below width × targetWidth, a safe integer, so division cannot round a non-integer up to the next integer (the gap is at least 1 / targetWidth).
  const centre = Math.floor(width / 2);
  if (bits >= 8) {
    const sampleBytes = (channels * bits) / 8;
    let at = 0;
    for (let target = 0; target < targetWidth; target++) {
      const from = Math.floor((target * width + centre) / targetWidth) * sampleBytes;
      for (let byte = 0; byte < sampleBytes; byte++) {
        out[at++] = row[from + byte] ?? 0;
      }
    }
    return;
  }
  // A byte index and a shift rather than one bit index, which int32 bit operations would wrap past 2^31 bits; `bits` divides 8, so the shift reaches 0 exactly.
  let at = 0;
  let shift = 8 - bits;
  for (let target = 0; target < targetWidth; target++) {
    const first = Math.floor((target * width + centre) / targetWidth) * channels;
    for (let channel = 0; channel < channels; channel++) {
      out[at] = (out[at] ?? 0) | (sampleAt(row, first + channel, bits) << shift);
      if (shift === 0) {
        at++;
        shift = 8 - bits;
      } else {
        shift -= bits;
      }
    }
  }
};

/**
 * Reduces rows of samples onto `targetWidth` by `targetHeight` samples by nearest selection: target sample (i, j) is the whole source sample (floor((2i + 1) × width / (2 × targetWidth)), floor((2j + 1) × height / (2 × targetHeight))), the one under its centre, every value unchanged, an alpha among them. This is the reduction for samples that cannot be averaged: an Indexed image's indices into its lookup table (ISO 32000-1:2008, 8.6.6.3), a stencil mask or an explicit mask kept as 1-bit samples (8.9.6.2, 8.9.6.3), and an image whose colour-key Mask compares raw samples before Decode (8.9.6.4). Decode itself is linear (8.9.5.2), so an image that only has one can be reduced with `resampleRows`, which averages. Image editors and PDF writers select the centre sample the same way for such images: Pillow's `Image.resize` for its 1-bit and palette modes and Ghostscript's Subsample filter.
 *
 * It yields `targetHeight` rows, top first, each a fresh `Uint8Array<ArrayBuffer>` packed as the source rows are, `bitsPerComponent` bits for each of `channels` values of each sample, ceil(targetWidth × channels × bitsPerComponent / 8) bytes with zero pad bits, so that the rows can be written back as an image with the same ColorSpace, BitsPerComponent, Decode and Mask. The arithmetic is exact in every runtime, and `RENDER_REVISION` covers its output.
 *
 * Only reduction is offered: a target larger than the source on either axis is refused (CWE-770). Besides the rows it yields, a call holds nothing whose size the input sets.
 *
 * The call checks its arguments and refuses before asking the rows for anything. It then asks the source for exactly `height` rows and closes it with `return()` after the last, before yielding the last target row; the source is also closed when the caller stops the generator early or a row is refused. A source that ends before `height` rows yields the target rows already complete and then throws `ParseError` with reason `image-truncated`, whose `offset` is the bytes of the rows received. An error the source throws propagates unchanged, and a refused row throws, only after the target rows complete before it have been yielded, the last one included.
 *
 * Throws InvalidArgumentError with reason `resample-rows` for rows that are not iterable or a row that is not a `Uint8Array` of ceil(width × channels × bitsPerComponent / 8) bytes, with `argument` `rows`; with reason `resample-options` for options that are not an object (an array included), an option outside its domain or a target larger than the source on either axis, `argument` naming the option, such as `options.targetWidth`; and ResourceLimitError with reason `resample-weights` when width × targetWidth or height × targetHeight passes 2^53 − 1, past which the selection would no longer be exact. A target row the engine cannot allocate throws ResourceLimitError with reason `allocation-failed`.
 */
export const subsampleRows = (rows: Iterable<Uint8Array>, options: SubsampleRowsOptions): Generator<Uint8Array<ArrayBuffer>> => {
  const source: unknown = rows;
  if (typeof source !== 'object' || source === null || !(Symbol.iterator in source) || typeof source[Symbol.iterator] !== 'function') {
    throw new InvalidArgumentError(`subsampleRows: rows ${shownValue(source)} is not iterable`, 'resample-rows', 'rows');
  }
  const given: unknown = options;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw refusedOption('options', given, 'an object');
  }
  const width = positive('width', options.width);
  const height = positive('height', options.height);
  const channels = positive('channels', options.channels);
  const bits: unknown = options.bitsPerComponent;
  if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8 && bits !== 16) {
    throw refusedOption('bitsPerComponent', bits, '1, 2, 4, 8 or 16');
  }
  const targetWidth = positive('targetWidth', options.targetWidth);
  if (targetWidth > width) {
    throw refusedOption('targetWidth', targetWidth, `at most the width, ${String(width)}`);
  }
  const targetHeight = positive('targetHeight', options.targetHeight);
  if (targetHeight > height) {
    throw refusedOption('targetHeight', targetHeight, `at most the height, ${String(height)}`);
  }
  // The numerators pick divides stay below width × targetWidth, and with the target at most the source, these also bound the 4 × target that nearestSteps reaches: 4T ≤ T × T ≤ source × T for T ≥ 4, and 4T < 16 below.
  if (!Number.isSafeInteger(width * targetWidth) || !Number.isSafeInteger(height * targetHeight)) {
    throw new ResourceLimitError(
      'resample-weights',
      `subsampleRows: the selection of ${String(width)} by ${String(height)} samples onto ${String(targetWidth)} by ${String(targetHeight)} passes 2^53 - 1`,
    );
  }
  if (!Number.isSafeInteger(width * channels * bits)) {
    throw refusedOption('channels', channels, `a count whose rows of ${String(width)} samples hold a safe integer of bits`);
  }
  const bytes = rowBytes(width, channels, bits);
  const targetBytes = rowBytes(targetWidth, channels, bits);
  const read = function* (): Generator<Uint8Array<ArrayBuffer>> {
    const lines = nearestSteps(height, targetHeight);
    let wanted = lines.next();
    let picked = 0;
    // The last target row, held until the source is closed.
    let last: Uint8Array<ArrayBuffer> | undefined;
    let received = 0;
    try {
      for (const row of rows) {
        const value: unknown = row;
        if (!isUint8Array(value) || value.length !== bytes) {
          throw new InvalidArgumentError(
            `subsampleRows: row ${String(received)} ${shownValue(value)} is not a Uint8Array of ${String(bytes)} bytes`,
            'resample-rows',
            'rows',
          );
        }
        // A target row is never taller than a source row, so each source row is taken by at most one.
        const out = received === wanted ? allocateBytes(targetBytes, 'a subsampled row') : undefined;
        received++;
        if (out !== undefined) {
          pick(value, width, targetWidth, channels, bits, out);
          picked++;
          wanted = lines.next();
          if (picked === targetHeight) {
            last = out;
          } else {
            yield out;
          }
        }
        if (received === height) {
          break;
        }
      }
    } catch (error) {
      // The target rows complete before an error are yielded before it, including the last one, held until the source is closed.
      if (last !== undefined) {
        yield last;
      }
      throw error;
    }
    if (last !== undefined) {
      yield last;
    }
    if (received < height) {
      throw new ParseError(`subsampleRows: the rows ended after ${String(received)} of ${String(height)}`, received * bytes, 'image-truncated');
    }
  };
  return read();
};
