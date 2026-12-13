import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { EditedObjects } from './editedObjects.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { componentRanges } from '../content/defaultColorSpace.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { cutRows } from '../filter/cutRows.ts';
import { readStreamFilters } from '../filter/decodeStream.ts';
import { predictorRowBytes } from '../filter/predictor.ts';
import { checkedPredictors, streamedChunks } from '../filter/streamedChunks.ts';
import { pdfName } from '../object/pdfObject.ts';
import { isSourceStreamBytes, readStreamBytes, streamSpans } from '../object/streamBytes.ts';

import { FilterOutputMeter, resolveStream } from './loadedStreams.ts';
import { runningMeter } from './operation.ts';

/** Options for reading an image's rows. An invalid value throws InvalidArgumentError with reason `stream-options`. */
export interface ImageRowsOptions {
  /**
   * Largest image row, and largest row of each FlateDecode or LZWDecode predictor in the chain, in bytes; 4,194,304 (4 MiB) by default.
   * An image row holds Width × components × BitsPerComponent bits rounded up to whole bytes, and a predictor row Columns × Colors × BitsPerComponent bits of its DecodeParms, without a PNG row's tag byte. Past it, the call throws ResourceLimitError with reason `max-row-bytes` before any data is read.
   */
  readonly maxRowBytes?: number;
  /**
   * Most bytes the read of rows may process, counted as `LoadOptions.maxProcessedBytes` counts them; by default, and at most, the document's `maxProcessedBytes`, so it can only lower that bound.
   * It bounds every row the generator reads, inside a budget's entry or not, and a row read inside an entry also charges the entry. Past it, reading a row throws ResourceLimitError with reason `max-processed-bytes`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * Largest sum of the bytes the filters and predictors produce, counted as `DecodeStreamOptions.maxFilterOutputBytes` counts them, but only up to the chunk of up to 64 KiB that holds the last row, since the read decodes no further; no limit by default. Neither the encoded data nor the copy of data no filter decodes counts.
   * It bounds every row the generator reads, inside a budget's entry or not. Past it, reading a row throws ResourceLimitError with reason `max-filter-output-bytes`, unless `maxProcessedBytes` has the same bytes left or fewer, which then throws its own error.
   */
  readonly maxFilterOutputBytes?: number;
  /**
   * Which FlateDecode or LZWDecode predictor rows the read accepts: `within-image-row`, the default, those no longer than the image row, for every predictor in the chain, refusing a longer one with ResourceLimitError `predictor-row-bytes` before any data is read; `any`, every row maxRowBytes allows.
   * ISO 32000-1:2008, 7.4.4.3, Table 8 gives a predictor its own Colors, BitsPerComponent and Columns, so its rows can differ from the image's; a shorter row is read in either mode.
   */
  readonly predictorRows?: 'within-image-row' | 'any';
}

const DEFAULT_MAX_ROW_BYTES = 4_194_304;

const WIDTH = pdfName('Width').bytes;
const HEIGHT = pdfName('Height').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;

// ISO 32000-1:2008, 7.4.1, Table 6: the filters a row read decodes, each of which decodes as a stream; DCTDecode, JPXDecode, JBIG2Decode and CCITTFaxDecode decode only to images and are refused, as is any filter this library does not implement.
const STREAM_FILTERS: ReadonlySet<string> = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'Crypt']);

// What the read holds besides the rows it is cutting: each filter's working bytes and a predictor's rows, bounded by MAX_FILTER_STAGES and maxRowBytes, which are checked before the read starts, so nothing is refused here.
const HELD = { reserve: (): void => undefined, release: (): void => undefined };

const invalid = (detail: string): ParseError => new ParseError(`the image ${detail}`, 0, 'image-invalid');

// The option `name` of `options`, undefined when absent, or a non-negative safe integer.
const readCount = (options: unknown, name: 'maxRowBytes' | 'maxProcessedBytes' | 'maxFilterOutputBytes'): number | undefined => {
  if (options === null || typeof options !== 'object') {
    throw new InvalidArgumentError('image row options must be an object', 'stream-options');
  }
  const value =
    name === 'maxRowBytes'
      ? 'maxRowBytes' in options
        ? options.maxRowBytes
        : undefined
      : name === 'maxProcessedBytes'
        ? 'maxProcessedBytes' in options
          ? options.maxProcessedBytes
          : undefined
        : 'maxFilterOutputBytes' in options
          ? options.maxFilterOutputBytes
          : undefined;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative safe integer`, 'stream-options');
  }
  return value;
};

// The option predictorRows of `options`, which readCount has checked are an object, `within-image-row` when absent.
const readPredictorRows = (options: unknown): 'within-image-row' | 'any' => {
  const value = typeof options === 'object' && options !== null && 'predictorRows' in options ? options.predictorRows : undefined;
  if (value === undefined || value === 'within-image-row' || value === 'any') {
    return value ?? 'within-image-row';
  }
  throw new InvalidArgumentError('predictorRows must be within-image-row or any', 'stream-options');
};

/** The processed bytes a read of rows may charge its own budgets under `options`, for a document whose own limit is `documentLimit`: the smaller of the two, or the document's when `options` sets none. Invalid options throw InvalidArgumentError with reason `stream-options`. */
export const imageRowsMaxProcessedBytes = (documentLimit: number, options: unknown = {}): number =>
  Math.min(readCount(options, 'maxProcessedBytes') ?? documentLimit, documentLimit);

const checkRow = (bytes: number, what: string, maxRowBytes: number): void => {
  if (!Number.isSafeInteger(bytes) || bytes > maxRowBytes) {
    throw new ResourceLimitError('max-row-bytes', `${what} of ${String(bytes)} bytes exceeds maxRowBytes (${String(maxRowBytes)} bytes)`);
  }
};

const positiveInteger = (value: PdfObject | undefined, key: string): number => {
  if (value?.kind !== 'integer' || !Number.isSafeInteger(value.value) || value.value < 1) {
    throw invalid(`${key} is not a positive integer`);
  }
  return value.value;
};

interface Geometry {
  readonly width: number;
  readonly height: number;
  readonly components: number;
  readonly bitsPerComponent: number;
}

// ISO 32000-1:2008, 8.9.5.1, Table 89: Width, Height, BitsPerComponent and ColorSpace; an image mask (ImageMask true) has one component, and its BitsPerComponent, if present, is 1.
const readGeometry = (objects: EditedObjects, entries: PdfDictionaryEntries): Geometry => {
  const deref = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? objects.deref(value) : value);
  const width = positiveInteger(deref(entries.get(WIDTH)), 'Width');
  const height = positiveInteger(deref(entries.get(HEIGHT)), 'Height');
  const mask = deref(entries.get(IMAGE_MASK));
  const bits = deref(entries.get(BITS_PER_COMPONENT));
  if (mask?.kind === 'boolean' && mask.value) {
    if (bits !== undefined && bits.kind !== 'null' && !(bits.kind === 'integer' && bits.value === 1)) {
      throw invalid('mask BitsPerComponent is not 1');
    }
    return { width, height, components: 1, bitsPerComponent: 1 };
  }
  // Table 89: "Valid values are 1, 2, 4, 8, and (PDF 1.5) 16".
  if (bits?.kind !== 'integer' || ![1, 2, 4, 8, 16].includes(bits.value)) {
    throw invalid('BitsPerComponent is not 1, 2, 4, 8 or 16');
  }
  const space = deref(entries.get(COLOR_SPACE));
  // componentRanges gives none for a Pattern space, which has no components of its own, or for a space it cannot read.
  const ranges = componentRanges(deref, space);
  if (ranges === undefined) {
    throw invalid('ColorSpace is not a colour space whose components can be counted');
  }
  return { width, height, components: ranges.length / 2, bitsPerComponent: bits.value };
};

/**
 * Opens the rows of the image XObject `reference` names, inside the running operation: resolves the stream, checks its filters, reads its geometry, checks `options` and every row size against maxRowBytes, and reads the decode parameters its filters read, so that every refusal that needs no data is thrown here.
 * Returns the reading itself, to run inside the steps of a read: it charges the encoded bytes and each filter's output to the running meter as decodeStream charges them, and yields Height rows of ceil(Width × components × BitsPerComponent / 8) bytes (ISO 32000-1:2008, 8.9.3), each a fresh array, reading no chunk past the last row.
 * A filter that ends or fails reads the output of the filters before it on only while each is within `maxDecodedBytes`, the document's limit on a filter's output, as streamedChunks describes.
 */
export const openImageRows = (
  objects: EditedObjects,
  reference: PdfReference,
  maxDecodedBytes: number,
  options: unknown = {},
): (() => Generator<Uint8Array<ArrayBuffer>>) => {
  const maxRowBytes = readCount(options, 'maxRowBytes') ?? DEFAULT_MAX_ROW_BYTES;
  const predictorRows = readPredictorRows(options);
  const maxFilterOutputBytes = readCount(options, 'maxFilterOutputBytes');
  const stream = resolveStream(objects, reference);
  // Each reference the decode parameters hold is followed once, here, so that the decode reads the values that were checked.
  const followed = new Map<PdfDirectObject, PdfObject | undefined>();
  const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => {
    if (value?.kind !== 'reference') {
      return value;
    }
    if (!followed.has(value)) {
      followed.set(value, objects.deref(value));
    }
    return followed.get(value);
  };
  const filters = readStreamFilters(stream, deref);
  const refused = filters.find(({ name }) => !STREAM_FILTERS.has(name));
  if (refused !== undefined) {
    throw new UnsupportedFeatureError(`the ${refused.name} filter is not supported for reading rows`, 'stream-filter');
  }
  const { width, height, components, bitsPerComponent } = readGeometry(objects, stream.dictionary);
  // ISO 32000-1:2008, 8.9.3: each row starts on a byte boundary.
  const size = Math.ceil((width * components * bitsPerComponent) / 8);
  checkRow(size, 'an image row', maxRowBytes);
  // ISO 32000-1:2008, 7.4.4.3, Table 8 gives each predictor its own Colors, BitsPerComponent and Columns. A predictor row longer than the image row is refused unless asked for, before any data is read, so that the image's own row bounds the decoded bytes one predictor row spans (CWE-400); a shorter one is read either way.
  for (const parameters of checkedPredictors(filters, deref)) {
    const predictorRow = predictorRowBytes(parameters);
    checkRow(predictorRow, 'a predictor row', maxRowBytes);
    if (predictorRows === 'within-image-row' && predictorRow > size) {
      throw new ResourceLimitError(
        'predictor-row-bytes',
        `a predictor row of ${String(predictorRow)} bytes is longer than the image row of ${String(size)} bytes`,
      );
    }
  }
  // A chain of no filter that decodes gives the stream's own bytes, which decodeStream charges once more for the copy it returns, unless they are a single array a producer generated.
  const decodes = filters.some(({ name }) => name !== 'Crypt');
  // The producer is the one the stream has now, so that an edit before the first row, which can drop or replace it, cannot pair its data with these filters and this geometry.
  const generate = objects.streamGenerator(reference.objectNumber);
  return function* (): Generator<Uint8Array<ArrayBuffer>> {
    // Each step of the read can run under different budgets, so every charge goes to the meter of the step that makes it.
    const meter = runningMeter;
    const generated = generate?.();
    const data = readStreamBytes(generated ?? stream.data);
    // Data still in a source read in pages is read a page at a time as the filters ask for it.
    if (!isSourceStreamBytes(data)) {
      streamSpans(data);
    }
    meter.charge(data.byteLength);
    // CWE-409: the filters' output, which a whitespace-padded ASCIIHexDecode input (ISO 32000-1:2008, 7.4.2) can make far larger than the rows, is bounded across every step of the read when maxFilterOutputBytes is set; the encoded data and a copy no filter produces are charged only to the step's budgets, as decodeStream counts them.
    const outputMeter = maxFilterOutputBytes === undefined ? meter : new FilterOutputMeter(maxFilterOutputBytes, meter);
    // The predictor rows were checked against the image row when the read was opened.
    const chunks = streamedChunks(data, filters, {
      meter: outputMeter,
      memory: HELD,
      deref,
      warn: () => undefined,
      maxDecodedBytes,
      maxPredictorRowBytes: Number.POSITIVE_INFINITY,
    });
    const copied = decodes || (generated !== undefined && isUint8Array(generated)) ? chunks : chargedCopy(chunks, data.byteLength, meter);
    yield* cutRows(copied, size, height);
  };
};

// The chunks, with `bytes` charged before the first, which comes after any refusal of the chain.
const chargedCopy = function* (chunks: Iterable<Uint8Array>, bytes: number, meter: WorkMeter): Generator<Uint8Array> {
  let charged = false;
  for (const chunk of chunks) {
    if (!charged) {
      meter.charge(bytes);
      charged = true;
    }
    yield chunk;
  }
};
