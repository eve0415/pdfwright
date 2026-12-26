import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { FilterOutput } from './boundedOutput.ts';
import type { DecoderStep, Deref, PlannedFilter } from './filterPlan.ts';
import type { PredictorParameters } from './predictor.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { InflateOutput, inflateStreamInto } from '../flate/inflate.ts';
import { copyDictionaryWith } from '../object/cloneObject.ts';
import { nameIs } from '../object/nameBytes.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import {
  contiguousStreamBytes,
  copyContiguousStreamBytes,
  decoderStreamBytes,
  heldContiguousBytes,
  memoryStreamBytes,
  readStreamBytes,
  isSourceStreamBytes,
  streamSpans,
} from '../object/streamBytes.ts';
import { DEFAULT_COPY_LIMITS, ValueWalk } from '../object/valueWalk.ts';

import { decodeAscii85 } from './ascii85.ts';
import { decodeAsciiHex } from './asciiHex.ts';
import { BoundedOutput } from './boundedOutput.ts';
import {
  DECODER_KEYS,
  cryptError,
  flateWarning,
  integerParameter,
  misplacedCrypt,
  planFilters,
  predictorParameters,
  readDecoderValues,
  unsupportedFilter,
} from './filterPlan.ts';
import { decodeLzw } from './lzw.ts';
import { predictorInputLimit, undoPredictor } from './predictor.ts';
import { decodeRunLength } from './runLength.ts';

export interface DecodeContext {
  /** Largest decoded size accepted, in bytes; larger output throws ResourceLimitError. */
  readonly maxDecodedBytes: number;
  /** Supplies contiguous identity data to an internal reader, charging a join when it needs to copy the spans. */
  readonly joinIdentity?: ((data: StreamBytes) => Uint8Array) | undefined;
  /** The operation's processed-bytes budget: the stream's raw length, VALUE_WEIGHT for each item of a Filter or DecodeParms array and every filter's output are charged to it, failed decodes included. */
  readonly meter: WorkMeter;
  /** Optional meter for filter and predictor output, which also charges the operation's meter. */
  readonly outputMeter?: WorkMeter;
  readonly warn: (warning: LoadWarning) => void;
  /** Follows indirect references in Filter, DecodeParms and the decode parameters, one step each; without it they must be direct. */
  readonly deref?: (value: PdfDirectObject | undefined) => PdfObject | undefined;
  /**
   * Takes, before each is allocated, every buffer a filter writes into as it grows, the old and the new buffer together while one is copied into the other, the array of each filter's output and of each predictor's, the copy of the stream's data that decodeOwnedStream makes when no filter decodes it, and the array decodeStream reads data in segments or in a source read in pages into when no filter decodes it (CWE-770).
   * A filter's output stays taken until the next filter has written its own, and the last one, the decoded data, until the caller gives it back with everything else still taken; without it nothing is taken.
   */
  readonly held?: HeldCount | undefined;
}

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
// ISO 32000-1:2008, 7.4.1, Table 6: the standard filters, each written as its name; and Table 94: the abbreviations for inline images, which readers accept in stream dictionaries too. Each spelling with the filter it names.
const FILTER_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ...['ASCIIHexDecode', 'ASCII85Decode', 'LZWDecode', 'FlateDecode', 'RunLengthDecode', 'CCITTFaxDecode', 'JBIG2Decode', 'DCTDecode', 'JPXDecode', 'Crypt'].map(
    name => [name, name] as const,
  ),
  ['AHx', 'ASCIIHexDecode'],
  ['A85', 'ASCII85Decode'],
  ['LZW', 'LZWDecode'],
  ['Fl', 'FlateDecode'],
  ['RL', 'RunLengthDecode'],
  ['CCF', 'CCITTFaxDecode'],
  ['DCT', 'DCTDecode'],
];

/** The bytes of the longest spelling of a filter Table 6 or Table 94 gives, RunLengthDecode: a filter name longer than this names no filter this library knows. */
export const LONGEST_FILTER_NAME = 15;

/** The filter Table 6 names for a filter name written as `bytes`, abbreviations of Table 94 expanded, or undefined for any other name: compared by length and then byte by byte, without decoding the name, so that a name of any length is judged in at most LONGEST_FILTER_NAME steps a spelling. */
export const knownFilterName = (bytes: Uint8Array): string | undefined => {
  if (bytes.length > LONGEST_FILTER_NAME) {
    return undefined;
  }
  return FILTER_SPELLINGS.find(([spelling]) => nameIs(bytes, spelling))?.[1];
};

/** The most filters that decode a stream's data as a stream, so that the stages, which nest one in another, stay within any runtime's call stack. */
export const MAX_FILTER_STAGES = 32;

/** The most items a stream's Filter or DecodeParms array may hold: MAX_FILTER_STAGES filters that decode and the identity Crypt filter, which comes first (ISO 32000-1:2008, 7.4.10). */
export const MAX_FILTER_ENTRIES: number = MAX_FILTER_STAGES + 1;

// The most bytes of a filter's name an error quotes.
const MAX_QUOTED_NAME_BYTES = 256;

const direct: Deref = item => item;

type ItemMeter = Pick<WorkMeter, 'charge'>;

// CWE-770: any number of streams can name one Filter or DecodeParms array, and each decode reads every item of it again, so an array is refused past MAX_FILTER_ENTRIES before its items are read, and each item is charged as an item read again is.
const asList = (
  entry: 'Filter' | 'DecodeParms',
  value: PdfDirectObject | undefined,
  deref: Deref,
  meter: ItemMeter | undefined,
): Array<PdfObject | undefined> => {
  const resolved = deref(value);
  if (resolved === undefined || resolved.kind === 'null') {
    return [];
  }
  if (resolved.kind !== 'array') {
    return [resolved];
  }
  const { items } = resolved;
  if (items.length > MAX_FILTER_ENTRIES) {
    throw new ResourceLimitError(
      'render-filter-stages',
      `a stream's ${entry} array has ${String(items.length)} items, more than ${String(MAX_FILTER_ENTRIES)}`,
    );
  }
  meter?.charge(items.length * VALUE_WEIGHT);
  return items.map(item => deref(item));
};

/** One filter of a stream's chain as its dictionary gives it: its item in Filter and the item at the same position in DecodeParms, each followed one step. */
interface FilterLink {
  readonly filter: PdfObject | undefined;
  readonly parameters: PdfObject | undefined;
}

/**
 * Reads through `deref`, one step each, Filter and its items, then DecodeParms and its items, surplus items included, which ISO 32000-1:2008, 7.3.8.2, Table 5 pairs by position.
 * Validation happens after resolving these entries. The items are charged to `meter`, unless the caller has charged them.
 */
const resolveFilterChain = (stream: PdfStream, deref: Deref, meter: ItemMeter | undefined): ReadonlyArray<FilterLink> => {
  const filters = asList('Filter', stream.dictionary.get(FILTER), deref, meter);
  const parameters = asList('DecodeParms', stream.dictionary.get(DECODE_PARMS), deref, meter);
  return filters.map((filter, index) => ({ filter, parameters: parameters[index] }));
};

/** A filter's full name and its decode parameters, paired in decoding order (ISO 32000-1:2008, 7.3.8.2, Table 5). */
export interface StreamFilter {
  /** The full PDF filter name, with abbreviations expanded. */
  readonly name: string;
  /** A copy of the parameter dictionary, or undefined for defaults. References inside the dictionary are kept as written. Filters that use the same dictionary can share one copy in a result. */
  readonly parameters: PdfDictionaryEntries | undefined;
}

// How a filter name that names no filter is spelled.
type Spell = (bytes: Uint8Array) => string;

// A decode only quotes such a name in the error that refuses it, and any number of streams can share one of any length, so its first bytes are enough.
const quotedName: Spell = bytes => latin1(bytes.subarray(0, MAX_QUOTED_NAME_BYTES));

// The filter and its parameters, or the error that refuses them, an abbreviation of Table 94 expanded and a name that names no filter spelled by `spell`. Decoding also checks the filter's position.
const filterStep = ({ filter, parameters }: FilterLink, index?: number, spell: Spell = quotedName): StreamFilter | ParseError => {
  if (filter?.kind !== 'name') {
    return new ParseError('a stream filter is not a name', 0, 'stream-filter');
  }
  const name = knownFilterName(filter.bytes) ?? spell(filter.bytes);
  const misplaced = index === undefined ? undefined : misplacedCrypt(name, index);
  if (misplaced !== undefined) {
    return misplaced;
  }
  // ISO 32000-1:2008, 7.3.8.2, Table 5: DecodeParms is a parameter dictionary, or an array of them with null for a filter that takes the defaults.
  if (parameters !== undefined && parameters.kind !== 'null' && parameters.kind !== 'dictionary') {
    return new ParseError('a stream DecodeParms entry is not a dictionary or null', 0, 'stream-filter');
  }
  return { name, parameters: parameters?.kind === 'dictionary' ? parameters.entries : undefined };
};

// ISO 32000-1:2008, 7.4.1, Table 6: filters that encode a sampled image.
const IMAGE_FILTERS: ReadonlySet<string> = new Set(['DCTDecode', 'JPXDecode', 'CCITTFaxDecode', 'JBIG2Decode']);

// CWE-770: any number of streams can name one parameter dictionary, and each copy of it reads every value in it again, so each is charged as an item read again is: those of the dictionary itself before they are copied, and those nested in them, which only the copy finds, after it.
const copyParameters = (parameters: PdfDictionaryEntries, meter: ItemMeter): PdfDictionaryEntries => {
  const { size } = parameters;
  meter.charge(size * VALUE_WEIGHT);
  const walk = new ValueWalk('the decode parameters', DEFAULT_COPY_LIMITS);
  const copy = copyDictionaryWith(parameters, walk);
  meter.charge(Math.max(0, walk.values - size) * VALUE_WEIGHT);
  return copy;
};

/** The filters with a copy of each parameter dictionary, one copy for the filters that share a dictionary, for a caller of the library to own. Each value copied is charged VALUE_WEIGHT to `meter`. */
export const copyFilters = (filters: ReadonlyArray<StreamFilter>, meter: Pick<WorkMeter, 'charge'>): ReadonlyArray<StreamFilter> => {
  const copies = new Map<PdfDictionaryEntries, PdfDictionaryEntries>();
  return filters.map(step => {
    const { name, parameters } = step;
    if (parameters === undefined) {
      return { name, parameters };
    }
    let copy = copies.get(parameters);
    if (copy === undefined) {
      copy = copyParameters(parameters, meter);
      copies.set(parameters, copy);
    }
    return { name, parameters: copy };
  });
};

const filterChain = (stream: PdfStream, deref: Deref, spell: Spell, meter: ItemMeter | undefined): ReadonlyArray<StreamFilter> =>
  resolveFilterChain(stream, deref, meter).map(link => {
    const step = filterStep(link, undefined, spell);
    if (step instanceof ParseError) {
      throw step;
    }
    return step;
  });

/** Reads the stream's filter names and parameter dictionaries as readStreamFilters does, each parameter dictionary being the stream's own rather than a copy, and a name that names no filter spelled by `spell`. The caller charges the items of Filter and DecodeParms. */
export const readStreamFilterChain = (stream: PdfStream, deref: Deref, spell: (bytes: Uint8Array) => string): ReadonlyArray<StreamFilter> =>
  filterChain(stream, deref, spell, undefined);

/**
 * Reads the stream's filter names and parameter dictionaries, each the stream's own rather than a copy, without following values that a decoder would use.
 * A Filter or DecodeParms array of more than MAX_FILTER_ENTRIES items throws ResourceLimitError `render-filter-stages` before its items are read. Each item is charged VALUE_WEIGHT to `meter`, and a name that names no filter, which is given whole, its bytes.
 */
export const borrowStreamFilters = (stream: PdfStream, deref: Deref, meter: Pick<WorkMeter, 'charge'>): ReadonlyArray<StreamFilter> => {
  const spell: Spell = bytes => {
    meter.charge(bytes.length);
    return latin1(bytes);
  };
  return filterChain(stream, deref, spell, meter);
};

/** Reads what `borrowStreamFilters` does, with a copy of each parameter dictionary for a caller of the library to own, whose values are charged as `copyFilters` charges them. */
export const readStreamFilters = (stream: PdfStream, deref: Deref, meter: Pick<WorkMeter, 'charge'>): ReadonlyArray<StreamFilter> =>
  copyFilters(borrowStreamFilters(stream, deref, meter), meter);

const resolveDecoderValues = (chain: ReadonlyArray<FilterLink>, deref: Deref): ReadonlyArray<PlannedFilter> =>
  planFilters(
    chain.map((link, index) => filterStep(link, index)),
    deref,
  );

// CWE-400: a read of a source read in pages runs the source's code, which can charge the meter a decoder writes against, as by decoding another document under the same budget, so the decoder's output charges what it wrote before each read and takes the meter's room again after it.
const settledReads = (data: StreamBytes, output: { settle(): void }): StreamBytes =>
  isSourceStreamBytes(data)
    ? data.readAround(() => {
        output.settle();
      })
    : data;

const inflate = (data: StreamBytes, context: DecodeContext, limit: number): FilterOutput => {
  const output = new InflateOutput(limit, context.meter, context.held);
  const inflated = ((): ReturnType<typeof inflateStreamInto> => {
    try {
      return inflateStreamInto(settledReads(data, output), output);
    } catch (error: unknown) {
      // The inflater's output limit comes from maxDecodedBytes. The meter running out keeps its own reason.
      if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
        throw new ResourceLimitError('max-decoded-bytes', `FlateDecode output exceeds maxDecodedBytes (${String(context.maxDecodedBytes)} bytes)`);
      }
      throw error;
    } finally {
      // Output produced before a failure was work done, so it is charged too, once.
      context.meter.charge(output.uncharged);
      output.release();
    }
  })();
  for (const warning of inflated.warnings) {
    context.warn(flateWarning(warning));
  }
  return { data: inflated.data, end: inflated.end };
};

// Runs one decoder into a bounded output and charges what it produced, also when it throws.
const bounded = (
  name: string,
  context: DecodeContext,
  data: StreamBytes,
  decode: (data: StreamBytes, output: BoundedOutput) => FilterOutput,
  limit = context.maxDecodedBytes,
): FilterOutput => {
  const output = new BoundedOutput(limit, name, context.meter, context.held);
  try {
    return decode(settledReads(data, output), output);
  } finally {
    context.meter.charge(output.uncharged);
    output.release();
  }
};

const checkDecodedLength = (length: number, limit: number): void => {
  if (length > limit) {
    throw new ResourceLimitError('max-decoded-bytes', `decoded stream exceeds maxDecodedBytes (${String(limit)} bytes)`);
  }
};

// The predictor's output for `decoded`, a filter's output, which is given back through the context's held count once a predictor replaces it.
const predicted = (decoded: Uint8Array<ArrayBuffer>, parameters: PredictorParameters, context: DecodeContext): Uint8Array<ArrayBuffer> => {
  const output = undoPredictor(decoded, parameters, context.meter, context.held);
  if (output !== decoded) {
    context.held?.release(decoded.byteLength);
  }
  return output;
};

const applyFilter = ({ name, values }: DecoderStep, data: StreamBytes, context: DecodeContext): FilterOutput => {
  switch (name) {
    case 'FlateDecode': {
      const parameters = predictorParameters(values);
      const limit = predictorInputLimit(parameters, context.maxDecodedBytes);
      const inflated = inflate(data, context, limit);
      return { data: predicted(inflated.data, parameters, context), end: inflated.end };
    }
    case 'LZWDecode': {
      const earlyChange = integerParameter(values, 'EarlyChange', 1);
      const parameters = predictorParameters(values);
      const limit = predictorInputLimit(parameters, context.maxDecodedBytes);
      const decoded = bounded(name, context, data, (read, output) => decodeLzw(read, { earlyChange, output }), limit);
      return { data: predicted(decoded.data, parameters, context), end: decoded.end };
    }
    case 'ASCIIHexDecode': {
      return bounded(name, context, data, decodeAsciiHex);
    }
    case 'ASCII85Decode': {
      return bounded(name, context, data, decodeAscii85);
    }
    case 'RunLengthDecode': {
      return bounded(name, context, data, decodeRunLength);
    }
    default: {
      throw unsupportedFilter(name);
    }
  }
};

const applyFilters = (input: StreamBytes, filters: ReadonlyArray<PlannedFilter>, context: DecodeContext): Uint8Array<ArrayBuffer> | undefined => {
  const outputContext = context.outputMeter === undefined ? context : { ...context, meter: context.outputMeter };
  let decoded: Uint8Array<ArrayBuffer> | undefined;
  for (const step of filters) {
    if (step instanceof ParseError) {
      throw step;
    }
    if (step.name === 'Crypt') {
      const error = cryptError(step.values);
      if (error !== undefined) {
        throw error;
      }
      checkDecodedLength((decoded ?? input).byteLength, context.maxDecodedBytes);
    } else {
      // CWE-770: the first filter that decodes reads data still in a source read in pages a page at a time as it reaches it, so the whole encoded data is never held, and a decode that fails, or ends at its filter's end of data (ISO 32000-1:2008, 7.4.2 to 7.4.5; RFC 1951, 3.2.3, BFINAL), reads no page past where it stops.
      const previous = decoded;
      decoded = applyFilter(step, previous ?? decoderStreamBytes(input), outputContext).data;
      // The previous filter's output is held until this filter has written its own.
      if (previous !== undefined) {
        context.held?.release(previous.byteLength);
      }
    }
  }
  checkDecodedLength((decoded ?? input).byteLength, context.maxDecodedBytes);
  return decoded;
};

// Data already in one array is the result itself; data in segments or in a source read in pages is read into one array, taken through the context's held count before it is.
const contiguousIdentity = (input: StreamBytes, context: DecodeContext): Uint8Array => {
  if (isUint8Array(input)) {
    return input;
  }
  context.held?.reserve(input.byteLength);
  return context.joinIdentity?.(input) ?? heldContiguousBytes(input, context.meter);
};

const chargeInput = (input: StreamBytes, context: DecodeContext): StreamBytes => {
  const retained = readStreamBytes(input);
  // Data still in a source read in pages is read when a filter reads it.
  if (!isSourceStreamBytes(retained)) {
    streamSpans(retained);
  }
  context.meter.charge(retained.byteLength);
  return retained;
};

const decodeAllFilters = (stream: PdfStream, input: StreamBytes, context: DecodeContext): Uint8Array<ArrayBuffer> | undefined => {
  const deref = context.deref ?? direct;
  return applyFilters(input, resolveDecoderValues(resolveFilterChain(stream, deref, context.meter), deref), context);
};

/**
 * Decodes a stream's data through the filters its dictionary names; ISO 32000-1:2008, 7.3.8.2, Table 5, Filter: "Multiple filters shall be specified in the order in which they are to be applied."
 * Filter, DecodeParms, their items and the decode parameters are read through the context's `deref`, one step each, before any filter runs; a malformed filter throws ParseError `stream-filter` when the decode reaches it, and so does a predictor parameter outside ISO 32000-1:2008, 7.4.4.3, Table 8, before the filter reads its data.
 * Filters that are not implemented throw UnsupportedFeatureError; decoded output above maxDecodedBytes throws ResourceLimitError, and so does a Filter or DecodeParms array of more than MAX_FILTER_ENTRIES items, `render-filter-stages`, before its items are read.
 * The raw data, each item of such an array and each filter's output, including output produced before a failure, are charged to the context's meter, whose exhaustion throws ResourceLimitError `max-processed-bytes`.
 */
export const decodeStreamBytes = (stream: PdfStream, context: DecodeContext): StreamBytes => {
  const input = chargeInput(stream.data, context);
  return decodeAllFilters(stream, input, context) ?? input;
};

/** Decodes a stream for a reader that needs one array. */
export const decodeStream = (stream: PdfStream, context: DecodeContext): Uint8Array => {
  const input = chargeInput(stream.data, context);
  return decodeAllFilters(stream, input, context) ?? contiguousIdentity(input, context);
};

interface FilteredData {
  readonly data: Uint8Array<ArrayBuffer>;
  /** The filters from the first image filter on, each parameter dictionary the stream's own: any number of images can share one, so only what gives them to a caller of the library copies them. */
  readonly remainingFilters: ReadonlyArray<StreamFilter>;
}

interface ImageChain {
  readonly prefix: ReadonlyArray<DecoderStep>;
  readonly remainingFilters: ReadonlyArray<StreamFilter>;
}

// The filters before the first image filter, with their decode parameters, and the filters from it on; the whole chain is validated first.
const imageChain = (stream: PdfStream, deref: Deref, meter: ItemMeter): ImageChain => {
  const chain = resolveFilterChain(stream, deref, meter);
  const prefix: Array<DecoderStep> = [];
  const remaining: Array<StreamFilter> = [];
  for (const [index, link] of chain.entries()) {
    const step = filterStep(link, index);
    if (step instanceof ParseError) {
      throw step;
    }
    if (IMAGE_FILTERS.has(step.name)) {
      remaining.push(step);
      continue;
    }
    const keys = DECODER_KEYS.get(step.name);
    if (keys === undefined) {
      throw unsupportedFilter(step.name);
    }
    const values = readDecoderValues(step, keys, deref);
    if (step.name === 'Crypt') {
      const error = cryptError(values);
      if (error !== undefined) {
        throw error;
      }
    } else if (step.name === 'FlateDecode' || step.name === 'LZWDecode') {
      if (step.name === 'LZWDecode') {
        integerParameter(values, 'EarlyChange', 1);
      }
      predictorParameters(values);
    }
    if (remaining.length === 0) {
      prefix.push({ ...step, values });
    } else {
      remaining.push(step);
    }
  }
  return { prefix, remainingFilters: remaining };
};

const decodeImagePrefix = (stream: PdfStream, input: StreamBytes, context: DecodeContext) => {
  const { prefix, remainingFilters } = imageChain(stream, context.deref ?? direct, context.meter);
  return { data: applyFilters(input, prefix, context), remainingFilters };
};

/** Decodes a stream's data through the filters before its first image filter, checking the whole chain first, and gives the filters from that one on; the data is the stream's own when no filter before it changes it, and then no limit on decoded data applies to it. */
export const decodeToImageFilter = (
  stream: PdfStream,
  context: DecodeContext,
): { readonly data: StreamBytes; readonly remainingFilters: ReadonlyArray<StreamFilter> } => {
  const input = chargeInput(stream.data, context);
  const { prefix, remainingFilters } = imageChain(stream, context.deref ?? direct, context.meter);
  if (prefix.length === 0 && remainingFilters.length > 0) {
    return { data: input, remainingFilters };
  }
  return { data: applyFilters(input, prefix, context) ?? input, remainingFilters };
};

/** Decodes into an owned array, using fresh generated data directly when the filters leave it unchanged. */
export const decodeOwnedStream = (
  stream: PdfStream,
  context: DecodeContext,
  stopAtImage: boolean,
  generated: MemoryStreamBytes<ArrayBuffer> | undefined,
): FilteredData => {
  const input = chargeInput(generated ?? stream.data, context);
  const { data, remainingFilters } = stopAtImage
    ? decodeImagePrefix(stream, input, context)
    : { data: decodeAllFilters(stream, input, context), remainingFilters: [] };
  if (data !== undefined) {
    return { data, remainingFilters };
  }
  // The copy of the data, or the join of generated data in segments, is the result; generated data already in one array is the result itself and is not copied.
  if (generated === undefined || !isUint8Array(generated)) {
    context.held?.reserve(input.byteLength);
  }
  return {
    data: generated === undefined ? copyContiguousStreamBytes(input, context.meter) : contiguousStreamBytes(generated, context.meter),
    remainingFilters,
  };
};

/** The filters before the first image filter applied in turn, each with its input, and the filters from the first image filter on. */
export interface FilterStep {
  readonly data: StreamBytes;
  readonly input: StreamBytes;
  readonly end: number | undefined;
}

export interface FilterSteps {
  readonly steps: ReadonlyArray<FilterStep>;
  readonly remainingFilters: ReadonlyArray<StreamFilter>;
}

/**
 * Applies the filters up to the first image filter and tells for each where in its input it ended: what is needed to find where data that is not delimited by a length, such as an inline image's (ISO 32000-1:2008, 8.9.7), ends.
 * When no image filter follows the last filter, returns undefined if its output exceeds `finalLimit` and that limit is at most `maxDecodedBytes`.
 */
export const decodeWithEnds = (stream: PdfStream, context: DecodeContext, finalLimit?: number): FilterSteps | undefined => {
  const input = memoryStreamBytes(readStreamBytes(stream.data));
  streamSpans(input);
  context.meter.charge(input.byteLength);
  const { prefix, remainingFilters } = imageChain(stream, context.deref ?? direct, context.meter);
  const outputContext = context.outputMeter === undefined ? context : { ...context, meter: context.outputMeter };
  const steps: Array<FilterStep> = [];
  let data = input;
  for (const [index, step] of prefix.entries()) {
    const checksSamples = index === prefix.length - 1 && remainingFilters.length === 0 && finalLimit !== undefined && finalLimit <= context.maxDecodedBytes;
    const decode = checksSamples ? { ...outputContext, maxDecodedBytes: finalLimit } : outputContext;
    try {
      // Identity Crypt has no end-of-data marker. The image chain already validated its parameters.
      const output = step.name === 'Crypt' ? { data, end: undefined } : applyFilter(step, data, decode);
      checkDecodedLength(output.data.byteLength, decode.maxDecodedBytes);
      steps.push({ ...output, input: data });
      data = output.data;
    } catch (error: unknown) {
      if (checksSamples && error instanceof ResourceLimitError && error.reason === 'max-decoded-bytes') {
        return undefined;
      }
      throw error;
    }
  }
  return { steps, remainingFilters };
};

/**
 * Reads through `deref` the values decodeStream reads before it produces any output, in the same order, through the same two resolvers, charging the items of Filter and DecodeParms to `meter` as it does.
 * A caller that holds a stream's decoded data from an earlier decode calls it instead of decoding again, so that the objects it reads, and any cache of them, are left as a decode leaves them.
 */
export const readDecodeInputs = (stream: PdfStream, deref: Deref, meter: Pick<WorkMeter, 'charge'>): void => {
  resolveDecoderValues(resolveFilterChain(stream, deref, meter), deref);
};
