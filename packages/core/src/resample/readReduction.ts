import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { optionReader } from '../error/optionReader.ts';
import { ParseError } from '../error/parseError.ts';
import { shownValue } from '../error/shownValue.ts';

// What a reduction calls the values of a sample: `components` leaves out the alpha that `channels` counts.
type CountField = 'components' | 'channels';

/** The options `resampleRows` and `subsampleRows` have in common, each checked; `count` is the value of the option either names its own way. */
export interface Reduction {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  readonly bits: number;
  readonly targetWidth: number;
  readonly targetHeight: number;
}

type ReductionOptions<Field extends CountField> = Readonly<Record<Field | 'width' | 'height' | 'bitsPerComponent' | 'targetWidth' | 'targetHeight', number>>;

/** Checks the rows and options `call` was given, naming the option refused, before it asks the rows for anything. */
export const readReduction = <Field extends CountField>(
  call: 'resampleRows' | 'subsampleRows',
  rows: Iterable<Uint8Array>,
  options: ReductionOptions<Field>,
  field: Field,
): Reduction => {
  const reader = optionReader(call, 'resample-options');
  const source: unknown = rows;
  if (typeof source !== 'object' || source === null || !(Symbol.iterator in source) || typeof source[Symbol.iterator] !== 'function') {
    throw new InvalidArgumentError(`${call}: rows ${shownValue(source)} is not iterable`, 'resample-rows', 'rows');
  }
  reader.object(options);
  const width = reader.requiredPositive('width', options.width);
  const height = reader.requiredPositive('height', options.height);
  const count = reader.requiredPositive(field, options[field]);
  const bits: unknown = options.bitsPerComponent;
  if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8 && bits !== 16) {
    throw reader.refused('bitsPerComponent', bits, '1, 2, 4, 8 or 16');
  }
  const targetWidth = reader.requiredPositive('targetWidth', options.targetWidth);
  if (targetWidth > width) {
    throw reader.refused('targetWidth', targetWidth, `at most the width, ${String(width)}`);
  }
  const targetHeight = reader.requiredPositive('targetHeight', options.targetHeight);
  if (targetHeight > height) {
    throw reader.refused('targetHeight', targetHeight, `at most the height, ${String(height)}`);
  }
  return { width, height, count, bits, targetWidth, targetHeight };
};

/** Row `index` of the source, refused unless it is a Uint8Array of `bytes` bytes. */
export const sourceRow = (call: string, row: unknown, index: number, bytes: number): Uint8Array => {
  if (!isUint8Array(row) || row.length !== bytes) {
    throw new InvalidArgumentError(`${call}: row ${String(index)} ${shownValue(row)} is not a Uint8Array of ${String(bytes)} bytes`, 'resample-rows', 'rows');
  }
  return row;
};

/** The error for a source that ended after `received` of its `height` rows of `bytes` bytes. */
export const rowsEnded = (call: string, received: number, height: number, bytes: number): ParseError =>
  new ParseError(`${call}: the rows ended after ${String(received)} of ${String(height)}`, received * bytes, 'image-truncated');
