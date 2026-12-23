import type { CellGrid } from './boxReducer.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';

import { BoxReducer } from './boxReducer.ts';
import { codeOf, rowBytes, sampleAt, unpackRow } from './samples.ts';

/** Options for resampleRows: the layout of the source rows, under the names of the layout fields of the generator `LoadedDocument.imageRows` returns, and the size of the target. Other fields are ignored. */
export interface ResampleRowsOptions {
  /** Samples in a source row, a positive safe integer. */
  readonly width: number;
  /** Source rows, a positive safe integer. */
  readonly height: number;
  /** Colour components of each sample, a positive safe integer, not counting alpha, for which width × channels × bitsPerComponent, channels counting alpha, the bits of a row, is a safe integer. */
  readonly components: number;
  /** Bits of each component and of alpha: 1, 2, 4, 8 or 16, packed from the most significant bit, each row starting on a byte and a 16-bit value taking two bytes, high byte first (ISO 32000-1:2008, 8.9.3). */
  readonly bitsPerComponent: number;
  /** `'last'` when each sample carries a straight (unpremultiplied) alpha after its colour components, as WHATWG `ImageData` and `pngToRgba8` give it; by default `'none'`, every sample opaque. */
  readonly alpha?: 'none' | 'last';
  /** Samples in a target row, from 1 to `width`. */
  readonly targetWidth: number;
  /** Target rows, from 1 to `height`. */
  readonly targetHeight: number;
}

// A cell's sums reach width × height units of area, times the 255 of an opaque alpha, times the 255 of the largest code.
const WHOLE_CELL = 255 * 255;

const refusedOption = (name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`resampleRows: ${name} ${shownValue(value)} is not ${expected}`, 'resample-options', name === 'options' ? name : `options.${name}`);

const positive = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw refusedOption(name, value, 'a positive safe integer');
  }
  return value;
};

/**
 * Reduces rows of samples onto `targetWidth` by `targetHeight` samples with box-filter weights, the reduction `renderPage` applies to an image before it converts its colours: each target sample is the mean of the source samples it covers, each weighted by the area it shares with the target sample and, with `alpha: 'last'`, by its alpha, so that a transparent sample adds no colour, rounded half up to an 8-bit code. The target's alpha is the area-weighted mean of the source's alpha. Each n-bit value is first taken to the nearest 8-bit code, floor((255 × c + h) / (2^n − 1)) with h = floor((2^n − 1) / 2), which is exact for 1, 2, 4 and 8 bits.
 *
 * It yields `targetHeight` rows, top first, each a fresh `Uint8Array<ArrayBuffer>` of `targetWidth × (components + 1)` codes with alpha `'last'`, the alpha last, or `targetWidth × components` without. The arithmetic is the same in every runtime, and `RENDER_REVISION` covers its output.
 *
 * The codes are averaged as given, so a caller applies what maps them to colours after it reduces them. Decode (ISO 32000-1:2008, 8.9.5.2) is linear and applies after averaging: a DeviceGray image with `/Decode [1 0]` reads code 0 as white, so its reduced code c stands for the grey 1 − c / 255. An Indexed image's samples are indices into its lookup table (8.6.6.3), which cannot be averaged: the caller expands them through the table first, recognising them by the layout's `colorSpaceFamily`, and passes the base space's codes, or reduces the indices themselves with `subsampleRows`, which keeps the image Indexed. A 16-bit `decodePng` result is a `Uint16Array` in the platform's byte order, so the caller writes each value as two bytes, high byte first, to pass it here; its codes are then rounded, where `pngToRgba8` takes the high byte, so the two can differ by one.
 *
 * Only reduction is offered: a target larger than the source on either axis is refused (CWE-770). Besides the rows it yields, a call holds working sums, two rows of `targetWidth` target samples of `components + 1` doubles and one row of codes, about 17 × `targetWidth` × (`components` + 1) bytes, and one source row unpacked to one byte for each value, which it allocates when the first row is asked for.
 *
 * The call checks its arguments and refuses before asking the rows for anything. It then asks the source for exactly `height` rows, one each time a target row needs it, and closes it with `return()` after the last, before yielding the last target row; the source is also closed when the caller stops the generator early or a row is refused. A source that ends before `height` rows yields the target rows already complete and then throws `ParseError` with reason `image-truncated`, whose `offset` is the bytes of the rows received. An error the source throws propagates unchanged after the target rows complete before it.
 *
 * Throws InvalidArgumentError with reason `resample-rows` for rows that are not iterable or a row that is not a `Uint8Array` of ceil(width × channels × bitsPerComponent / 8) bytes, channels counting alpha, with `argument` `rows`; with reason `resample-options` for options that are not an object (an array included), an option outside its domain or a target larger than the source on either axis, `argument` naming the option, such as `options.targetWidth`; and ResourceLimitError with reason `resample-weights` when width × height × 65,025, width × targetWidth or height × targetHeight passes 2^53 − 1, past which the weights would no longer be exact. The first row asked for throws ResourceLimitError with reason `allocation-failed`, before the source is asked for anything, when the engine cannot allocate the working sums or the unpacked row.
 */
export const resampleRows = (rows: Iterable<Uint8Array>, options: ResampleRowsOptions): Generator<Uint8Array<ArrayBuffer>> => {
  const source: unknown = rows;
  if (typeof source !== 'object' || source === null || !(Symbol.iterator in source) || typeof source[Symbol.iterator] !== 'function') {
    throw new InvalidArgumentError(`resampleRows: rows ${shownValue(source)} is not iterable`, 'resample-rows', 'rows');
  }
  const given: unknown = options;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    throw refusedOption('options', given, 'an object');
  }
  const width = positive('width', options.width);
  const height = positive('height', options.height);
  const components = positive('components', options.components);
  const bits: unknown = options.bitsPerComponent;
  if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8 && bits !== 16) {
    throw refusedOption('bitsPerComponent', bits, '1, 2, 4, 8 or 16');
  }
  const alphaOption: unknown = options.alpha;
  if (alphaOption !== undefined && alphaOption !== 'none' && alphaOption !== 'last') {
    throw refusedOption('alpha', alphaOption, "'none' or 'last'");
  }
  const alpha = alphaOption === 'last';
  const channels = components + (alpha ? 1 : 0);
  const targetWidth = positive('targetWidth', options.targetWidth);
  if (targetWidth > width) {
    throw refusedOption('targetWidth', targetWidth, `at most the width, ${String(width)}`);
  }
  const targetHeight = positive('targetHeight', options.targetHeight);
  if (targetHeight > height) {
    throw refusedOption('targetHeight', targetHeight, `at most the height, ${String(height)}`);
  }
  // The weights BoxReducer sums: the constructor's counts along each axis, and a cell's sums, which reach width × height × 255 × 255 whatever the grid.
  if (!Number.isSafeInteger(width * height * WHOLE_CELL) || !Number.isSafeInteger(width * targetWidth) || !Number.isSafeInteger(height * targetHeight)) {
    throw new ResourceLimitError(
      'resample-weights',
      `resampleRows: the weights of ${String(width)} by ${String(height)} samples onto ${String(targetWidth)} by ${String(targetHeight)} pass 2^53 - 1`,
    );
  }
  // Past the weights check, a row of bits that is not a safe integer can only come of `components`.
  if (!Number.isSafeInteger(width * channels * bits)) {
    throw refusedOption('components', components, `a count whose rows of ${String(width)} samples hold a safe integer of bits`);
  }
  const bytes = rowBytes(width, channels, bits);
  const grid: CellGrid = {
    columns: targetWidth,
    rows: targetHeight,
    window: { columns: { start: 0, end: targetWidth }, rows: { start: 0, end: targetHeight } },
  };
  const read = function* (): Generator<Uint8Array<ArrayBuffer>> {
    // 8-bit samples without alpha are codes already, and BoxReducer reads them from the row itself.
    const codes = bits === 8 && !alpha ? undefined : allocate(Uint8Array, width * components, 'the codes of a source row');
    const opacity = alpha ? allocate(Uint8Array, width, 'the alpha of a source row') : undefined;
    // The target row the last source row completed, not yet yielded: a target row is never taller than a source row, so each source row completes at most one.
    const pending: { row: Uint8Array<ArrayBuffer> | undefined } = { row: undefined };
    const reducer = new BoxReducer(width, height, grid, components, (_, cellCodes, cellAlpha) => {
      const out = allocate(Uint8Array, targetWidth * channels, 'a resampled row');
      if (alpha) {
        for (let cell = 0; cell < targetWidth; cell++) {
          for (let component = 0; component < components; component++) {
            out[cell * channels + component] = cellCodes[cell * components + component] ?? 0;
          }
          out[cell * channels + components] = cellAlpha[cell] ?? 0;
        }
      } else {
        out.set(cellCodes);
      }
      pending.row = out;
    });
    const columns = { start: 0, end: width };
    let received = 0;
    for (const row of rows) {
      const value: unknown = row;
      if (!isUint8Array(value) || value.length !== bytes) {
        throw new InvalidArgumentError(
          `resampleRows: row ${String(received)} ${shownValue(value)} is not a Uint8Array of ${String(bytes)} bytes`,
          'resample-rows',
          'rows',
        );
      }
      if (opacity !== undefined && codes !== undefined) {
        for (let sample = 0; sample < width; sample++) {
          for (let component = 0; component < components; component++) {
            codes[sample * components + component] = codeOf(sampleAt(value, sample * channels + component, bits), bits);
          }
          opacity[sample] = codeOf(sampleAt(value, sample * channels + components, bits), bits);
        }
      } else if (codes !== undefined) {
        unpackRow(value, columns, components, bits, 'codes', codes);
      }
      reducer.add(received, codes ?? value, opacity);
      received++;
      if (received === height) {
        break;
      }
      if (pending.row !== undefined) {
        const out = pending.row;
        pending.row = undefined;
        yield out;
      }
    }
    if (pending.row !== undefined) {
      yield pending.row;
    }
    if (received < height) {
      throw new ParseError(`resampleRows: the rows ended after ${String(received)} of ${String(height)}`, received * bytes, 'image-truncated');
    }
  };
  return read();
};
