import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { PredictorParameters } from './predictor.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { InflateOutput, inflateZlibInto } from '../flate/inflate.ts';
import { pdfName } from '../object/pdfObject.ts';

import { decodeAscii85 } from './ascii85.ts';
import { decodeAsciiHex } from './asciiHex.ts';
import { BoundedOutput } from './boundedOutput.ts';
import { decodeLzw } from './lzw.ts';
import { undoPredictor } from './predictor.ts';
import { decodeRunLength } from './runLength.ts';

export interface DecodeContext {
  /** Largest decoded size accepted, in bytes; larger output throws ResourceLimitError. */
  readonly maxDecodedBytes: number;
  /** The operation's processed-bytes budget: the stream's raw length and every filter's output are charged to it, failed decodes included. */
  readonly meter: WorkBudget;
  readonly warn: (warning: LoadWarning) => void;
  /** Follows indirect references in Filter and DecodeParms; without it they must be direct. */
  readonly deref?: (value: PdfDirectObject | undefined) => PdfObject | undefined;
}

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const CRYPT_FILTER_NAME = pdfName('Name').bytes;
// ISO 32000-1:2008, Table 94 gives the abbreviations for inline images; readers accept them in stream dictionaries too.
const NAMES: ReadonlyMap<string, string> = new Map([
  ['AHx', 'ASCIIHexDecode'],
  ['A85', 'ASCII85Decode'],
  ['LZW', 'LZWDecode'],
  ['Fl', 'FlateDecode'],
  ['RL', 'RunLengthDecode'],
  ['CCF', 'CCITTFaxDecode'],
  ['DCT', 'DCTDecode'],
]);

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

const direct: Deref = item => item;

const asList = (value: PdfDirectObject | undefined, deref: Deref): Array<PdfObject | undefined> => {
  const resolved = deref(value);
  if (resolved === undefined || resolved.kind === 'null') {
    return [];
  }
  return resolved.kind === 'array' ? resolved.items.map(item => deref(item)) : [resolved];
};

const integerParameter = (parameters: PdfDictionaryEntries | undefined, key: string, fallback: number): number => {
  const value = parameters?.get(pdfName(key).bytes);
  if (value === undefined) {
    return fallback;
  }
  if (value.kind !== 'integer') {
    throw new ParseError(`the decode parameter ${key} is not an integer`, 0, 'stream-filter');
  }
  return value.value;
};

// ISO 32000-1:2008, 7.4.4.3, Table 8: Predictor defaults to 1, Colors to 1, BitsPerComponent to 8 and Columns to 1.
const predictorParameters = (parameters: PdfDictionaryEntries | undefined): PredictorParameters => ({
  predictor: integerParameter(parameters, 'Predictor', 1),
  colors: integerParameter(parameters, 'Colors', 1),
  bitsPerComponent: integerParameter(parameters, 'BitsPerComponent', 8),
  columns: integerParameter(parameters, 'Columns', 1),
});

const FLATE_WARNINGS = {
  'trailing-data': 'flate-trailing-data',
  'truncated-trailer': 'flate-truncated-trailer',
  'checksum-mismatch': 'flate-checksum-mismatch',
} as const;

const inflate = (data: Uint8Array, context: DecodeContext): Uint8Array => {
  const output = new InflateOutput(context.maxDecodedBytes, context.meter);
  const inflated = ((): ReturnType<typeof inflateZlibInto> => {
    try {
      return inflateZlibInto(data, output);
    } catch (error: unknown) {
      // The inflater's output limit is maxDecodedBytes here, so its refusal names that limit; the meter running out keeps its own reason.
      if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
        throw new ResourceLimitError('max-decoded-bytes', `FlateDecode output exceeds maxDecodedBytes (${String(context.maxDecodedBytes)} bytes)`);
      }
      throw error;
    } finally {
      // Output produced before a failure was work done, so it is charged too.
      context.meter.charge(output.length);
    }
  })();
  for (const warning of inflated.warnings) {
    context.warn({ code: FLATE_WARNINGS[warning.code], detail: `FlateDecode data: ${warning.code} at byte ${String(warning.offset)}` });
  }
  return inflated.data;
};

interface FilterStep {
  readonly name: string;
  readonly parameters: PdfDictionaryEntries | undefined;
}

// Runs one decoder into a bounded output and charges what it produced, also when it throws.
const bounded = (name: string, context: DecodeContext, decode: (output: BoundedOutput) => Uint8Array): Uint8Array => {
  const output = new BoundedOutput(context.maxDecodedBytes, name, context.meter);
  try {
    return decode(output);
  } finally {
    context.meter.charge(output.length);
  }
};

const applyFilter = ({ name, parameters }: FilterStep, data: Uint8Array, context: DecodeContext): Uint8Array => {
  switch (name) {
    case 'FlateDecode': {
      return undoPredictor(inflate(data, context), predictorParameters(parameters), context.meter);
    }
    case 'LZWDecode': {
      const earlyChange = integerParameter(parameters, 'EarlyChange', 1);
      const decoded = bounded(name, context, output => decodeLzw(data, { earlyChange, output }));
      return undoPredictor(decoded, predictorParameters(parameters), context.meter);
    }
    case 'ASCIIHexDecode': {
      return bounded(name, context, output => decodeAsciiHex(data, output));
    }
    case 'ASCII85Decode': {
      return bounded(name, context, output => decodeAscii85(data, output));
    }
    case 'RunLengthDecode': {
      return bounded(name, context, output => decodeRunLength(data, output));
    }
    case 'Crypt': {
      // ISO 32000-1:2008, 7.4.10, Table 14: Name defaults to Identity, and 7.6.5, Table 26: Identity passes the data through unchanged.
      const entry = parameters?.get(CRYPT_FILTER_NAME);
      const cryptFilter = context.deref === undefined ? entry : context.deref(entry);
      // ISO 32000-1:2008, 7.3.9: a null value, or a reference to a nonexistent object, is the same as omitting the entry.
      if (cryptFilter === undefined || cryptFilter.kind === 'null') {
        return data;
      }
      if (cryptFilter.kind !== 'name') {
        throw new ParseError('the Crypt filter Name is not a name', 0, 'stream-filter');
      }
      if (latin1(cryptFilter.bytes) === 'Identity') {
        return data;
      }
      // Every other crypt filter needs the document's security handler; pdfwright does not decrypt.
      throw new UnsupportedFeatureError('the Crypt filter needs decryption, which pdfwright does not perform', 'crypt-filter');
    }
    default: {
      throw new UnsupportedFeatureError(`the ${name} filter is not supported for decoding`, 'stream-filter');
    }
  }
};

/**
 * Decodes a stream's data through the filters its dictionary names; ISO 32000-1:2008, 7.3.8.2, Table 5, Filter: "Multiple filters shall be specified in the order in which they are to be applied."
 * Filters that are not implemented throw UnsupportedFeatureError; decoded output above maxDecodedBytes throws ResourceLimitError.
 * The raw data and each filter's output, including output produced before a failure, are charged to the context's meter, whose exhaustion throws ResourceLimitError `max-processed-bytes`.
 */
export const decodeStream = (stream: PdfStream, context: DecodeContext): Uint8Array => {
  context.meter.charge(stream.data.length);
  const filters = asList(stream.dictionary.get(FILTER), context.deref ?? direct);
  const parameters = asList(stream.dictionary.get(DECODE_PARMS), context.deref ?? direct);
  let { data } = stream;
  for (const [index, filter] of filters.entries()) {
    if (filter?.kind !== 'name') {
      throw new ParseError('a stream filter is not a name', 0, 'stream-filter');
    }
    const written = latin1(filter.bytes);
    const name = NAMES.get(written) ?? written;
    // ISO 32000-1:2008, 7.4.10: "The Crypt filter shall be the first filter in the Filter array entry."
    if (name === 'Crypt' && index !== 0) {
      throw new ParseError('the Crypt filter is not the first filter', 0, 'stream-filter');
    }
    const parameter = parameters[index];
    // ISO 32000-1:2008, 7.3.8.2, Table 5: DecodeParms is a parameter dictionary, or an array of them with null for a filter that takes the defaults.
    if (parameter !== undefined && parameter.kind !== 'null' && parameter.kind !== 'dictionary') {
      throw new ParseError('a stream DecodeParms entry is not a dictionary or null', 0, 'stream-filter');
    }
    data = applyFilter({ name, parameters: parameter?.kind === 'dictionary' ? parameter.entries : undefined }, data, context);
  }
  if (data.length > context.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', `decoded stream exceeds maxDecodedBytes (${String(context.maxDecodedBytes)} bytes)`);
  }
  return data;
};

/**
 * Reads through `deref` the values decodeStream reads before it produces any output, in the same order: Filter and its items, DecodeParms and its items, and the Name of a leading Crypt filter.
 * A caller that holds a stream's decoded data from an earlier decode calls it instead of decoding again, so that the objects it reads, and any cache of them, are left as a decode leaves them.
 */
export const readDecodeInputs = (stream: Extract<PdfObject, { kind: 'stream' }>, deref: Deref): void => {
  const filters = asList(stream.dictionary.get(FILTER), deref);
  const parameters = asList(stream.dictionary.get(DECODE_PARMS), deref);
  const [first] = filters;
  if (first?.kind !== 'name') {
    return;
  }
  const written = latin1(first.bytes);
  const parameter = parameters[0];
  if ((NAMES.get(written) ?? written) === 'Crypt' && parameter?.kind === 'dictionary') {
    deref(parameter.entries.get(CRYPT_FILTER_NAME));
  }
};
