import type { FlateWarning } from '../flate/inflate.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { StreamFilter } from './decodeStream.ts';
import type { PredictorParameters } from './predictor.ts';

import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { nameIs } from '../object/nameBytes.ts';
import { pdfName } from '../object/pdfObject.ts';

import { validatePredictor } from './predictor.ts';

/** Follows an indirect reference one step. */
export type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

// The decode parameters each implemented filter reads, in the order it reads them: ISO 32000-1:2008, 7.4.4.3, Table 8 for FlateDecode and LZWDecode, and 7.4.10, Table 14 for Crypt.
const PREDICTOR_KEYS = ['Predictor', 'Colors', 'BitsPerComponent', 'Columns'];
export const DECODER_KEYS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ['FlateDecode', PREDICTOR_KEYS],
  ['LZWDecode', ['EarlyChange', ...PREDICTOR_KEYS]],
  ['ASCIIHexDecode', []],
  ['ASCII85Decode', []],
  ['RunLengthDecode', []],
  ['Crypt', ['Name']],
]);

/** The decode parameters a filter reads, each followed one step; undefined for one the dictionary omits. */
export type DecoderValues = ReadonlyMap<string, PdfObject | undefined>;

export interface DecoderStep extends StreamFilter {
  readonly values: DecoderValues;
}

/** A filter of a chain with the decode parameters it reads, or the error a decode throws when it reaches that filter. */
export type PlannedFilter = DecoderStep | ParseError;

export const unsupportedFilter = (name: string): UnsupportedFeatureError =>
  new UnsupportedFeatureError(`the ${name} filter is not supported for decoding`, 'stream-filter');

/** The refusal of a Crypt filter at any position but the first, where `index` counts from 0: ISO 32000-1:2008, 7.4.10, "The Crypt filter shall be the first filter in the Filter array entry." */
export const misplacedCrypt = (name: string, index: number): ParseError | undefined =>
  name === 'Crypt' && index !== 0 ? new ParseError('the Crypt filter is not the first filter', 0, 'stream-filter') : undefined;

export const readDecoderValues = (step: StreamFilter, keys: ReadonlyArray<string>, deref: Deref): DecoderValues =>
  new Map(keys.map(key => [key, deref(step.parameters?.get(pdfName(key).bytes))]));

// ISO 32000-1:2008, 7.4.10, Table 14: Name defaults to Identity, and 7.6.5, Table 26: Identity passes the data through unchanged.
// ISO 32000-1:2008, 7.3.9: a null value, or a reference to a nonexistent object, is the same as omitting the entry.
const cryptFilter = (name: PdfObject | undefined): 'identity' | 'other' | 'not-a-name' => {
  if (name === undefined || name.kind === 'null') {
    return 'identity';
  }
  if (name.kind !== 'name') {
    return 'not-a-name';
  }
  return nameIs(name.bytes, 'Identity') ? 'identity' : 'other';
};

/** The error a decode throws at a Crypt filter with these parameters, or undefined for the identity filter. */
export const cryptError = (values: DecoderValues): ParseError | UnsupportedFeatureError | undefined => {
  const filter = cryptFilter(values.get('Name'));
  if (filter === 'not-a-name') {
    return new ParseError('the Crypt filter Name is not a name', 0, 'stream-filter');
  }
  // Every other crypt filter needs the document's security handler.
  return filter === 'other' ? new UnsupportedFeatureError('the Crypt filter needs decryption, which pdfwright does not perform', 'crypt-filter') : undefined;
};

// ISO 32000-1:2008, 7.3.9: a null value is the same as omitting the entry, and 7.3.10 reads a reference to a nonexistent object as null.
const integerOrAbsent = (value: PdfObject | undefined): boolean => value === undefined || value.kind === 'null' || value.kind === 'integer';

/**
 * Reads through `deref`, one step each, the decode parameters each filter of a chain reads, in chain order, before any filter runs.
 * It stops after the first filter a decode refuses: a malformed one, one with a decode parameter of the wrong type, one that is not implemented, or a Crypt filter that comes after the first or needs decryption. The filters after it are never applied, so nothing they would read is read.
 */
export const planFilters = (chain: ReadonlyArray<StreamFilter | ParseError>, deref: Deref): ReadonlyArray<PlannedFilter> => {
  const planned: Array<PlannedFilter> = [];
  for (const [index, step] of chain.entries()) {
    if (step instanceof ParseError) {
      planned.push(step);
      break;
    }
    const misplaced = misplacedCrypt(step.name, index);
    if (misplaced !== undefined) {
      planned.push(misplaced);
      break;
    }
    const keys = DECODER_KEYS.get(step.name);
    const values = readDecoderValues(step, keys ?? [], deref);
    planned.push({ ...step, values });
    const refused = step.name === 'Crypt' ? cryptFilter(values.get('Name')) !== 'identity' : [...values.values()].some(value => !integerOrAbsent(value));
    if (keys === undefined || refused) {
      break;
    }
  }
  return planned;
};

export const integerParameter = (values: DecoderValues, key: string, fallback: number): number => {
  const value = values.get(key);
  if (!integerOrAbsent(value)) {
    throw new ParseError(`the decode parameter ${key} is not an integer`, 0, 'stream-filter');
  }
  return value?.kind === 'integer' ? value.value : fallback;
};

/** A FlateDecode or LZWDecode filter's predictor entries with their defaults, checked as validatePredictor checks them, so that a decode refuses them before the filter reads any data. */
export const predictorParameters = (values: DecoderValues): PredictorParameters => {
  // ISO 32000-1:2008, 7.4.4.3, Table 8: Predictor defaults to 1, Colors to 1, BitsPerComponent to 8 and Columns to 1.
  const parameters = {
    predictor: integerParameter(values, 'Predictor', 1),
    colors: integerParameter(values, 'Colors', 1),
    bitsPerComponent: integerParameter(values, 'BitsPerComponent', 8),
    columns: integerParameter(values, 'Columns', 1),
  };
  validatePredictor(parameters);
  return parameters;
};

const FLATE_WARNINGS = {
  'trailing-data': 'flate-trailing-data',
  'truncated-trailer': 'flate-truncated-trailer',
  'checksum-mismatch': 'flate-checksum-mismatch',
} as const;

/** The load warning a decode reports for an inflater's trailer finding. */
export const flateWarning = ({ code, offset }: FlateWarning): LoadWarning => ({
  code: FLATE_WARNINGS[code],
  detail: `FlateDecode data: ${code} at byte ${String(offset)}`,
});
