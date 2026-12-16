import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ReadonlyPdfObject } from '../object/publicObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { Follow, ShowObject } from './loadedStreams.ts';

import { componentCount } from '../content/defaultColorSpace.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { cutRows } from '../filter/cutRows.ts';
import { readStreamFilters } from '../filter/decodeStream.ts';
import { predictorRowBytes } from '../filter/predictor.ts';
import { checkedPredictors, streamedChunks } from '../filter/streamedChunks.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';
import { isSourceStreamBytes, readStreamBytes, streamSpans } from '../object/streamBytes.ts';

import { FilterOutputMeter, isIndirectReadObserver, observedFollow, resolveStream } from './loadedStreams.ts';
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
   * Largest sum of the bytes the filters and predictors produce, counted as `DecodeStreamOptions.maxFilterOutputBytes` counts them, but only up to the chunk of up to 64 KiB that holds the last row and, with `onWarning`, the step after it, since the read decodes no further; no limit by default. Neither the encoded data nor the copy of data no filter decodes counts.
   * It bounds every row the generator reads, inside a budget's entry or not. Past it, reading a row throws ResourceLimitError with reason `max-filter-output-bytes`, unless `maxProcessedBytes` has the same bytes left or fewer, which then throws its own error; the step after the last row ends without error and without warnings instead.
   */
  readonly maxFilterOutputBytes?: number;
  /**
   * Which FlateDecode or LZWDecode predictor rows the read accepts: `within-image-row`, the default, those no longer than the image row, for every predictor in the chain, refusing a longer one with ResourceLimitError `predictor-row-bytes` before any data is read; `any`, every row maxRowBytes allows.
   * ISO 32000-1:2008, 7.4.4.3, Table 8 gives a predictor its own Colors, BitsPerComponent and Columns, so its rows can differ from the image's; a shorter row is read in either mode.
   */
  readonly predictorRows?: 'within-image-row' | 'any';
  /**
   * Called by the call, before it follows each indirect reference after the stream itself, cache hits included: F, then Filter and its items, then DecodeParms and its items (ISO 32000-1:2008, 7.3.8.2, Table 5), then Width, Height, ImageMask, BitsPerComponent and, unless ImageMask is true, ColorSpace and what counting its components reads (8.9.5.1, Table 89): the family name, an ICCBased stream and its N, a DeviceN names array or an Indexed hival, but not a Range or a Lab dictionary, then the decoder values of every filter, which are Predictor, Colors, BitsPerComponent, Columns and EarlyChange (7.4.4.3, Table 8) and the Crypt filter's Name (7.4.10, Table 14).
   * A reference that appears several times is reported each time it is followed, and each `read` returns the object its own follow resolves, so two references to one object can give two equal objects, as when the document keeps no parsed object. Reading the rows follows nothing more and reports nothing. Not reported: an indirect Length, which is read with the stream, and the objects that the generated data of an image `convertToCmyk` converted is produced from.
   * `reference` is a fresh copy, and `read` returns the object the call resolves, resolving it at most once: a later call returns the same object or throws the same error. When the callback throws or returns a deferred result before calling `read`, `read` resolves nothing and throws the error the call throws. The object is borrowed from the document: leave it, its contents and its byte arrays unchanged, since a change can reach this read and later reads of the document. An edit of the document from the callback is not refused, and one made while the call runs can leave it inconsistent. From a RandomAccessSource, the data `read` gives of a stream across pages, such as an ICCBased profile, is read into new arrays without charging that copy, so that a callback that calls `read` charges the call as one that does not; a first call after the call returns reads it in an operation of its own, as `read` of the document does.
   * A throw refuses the call before it returns and propagates unchanged. The callback is synchronous: a result whose work runs when it is consumed, such as the promise of an async callback, a thenable, an iterator or an async iterable, throws InvalidArgumentError with reason `read-observer-callback`, and a value that is not a function throws InvalidArgumentError with reason `stream-options`.
   */
  readonly onIndirectRead?: (reference: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => void;
  /**
   * Called with each FlateDecode trailer warning `decodeStream` gives for the same data: `flate-truncated-trailer`, `flate-checksum-mismatch` or `flate-trailing-data` (RFC 1950, 2.2 and 2.3), in the order `decodeStream` gives them.
   * With this callback, once the last row of an image whose filters include FlateDecode is yielded, the read takes one step more when it is asked for the row after it, as a `for…of` loop asks: it decodes what each filter has left, the trailer included, while the filters and predictors produce at most 65,536 bytes more. When every filter has reached its end within that step, the generator calls this callback synchronously with each warning, in the call that ends it; otherwise, as when decoded data runs on past Height rows beyond that bound, it reports none. A read without this callback, one of an image with no FlateDecode filter, or one that stops at the last row takes no step and reports nothing.
   * The step's output is charged like any other, and a limit, a `shouldStop` stop or damage that the step meets ends it without error and without warnings, since every row came first; a failure of the engine or of the document's source is thrown.
   * A throw ends the read and propagates unchanged; a value that is not a function throws InvalidArgumentError with reason `stream-options` from the call.
   */
  readonly onWarning?: (warning: LoadWarning) => void;
}

const DEFAULT_MAX_ROW_BYTES = 4_194_304;

// The most bytes the filters and predictors may produce in the step after the last row, one chunk of the stages' output.
const TRAILER_STEP_BYTES = 65_536;

// What the step after the last row throws on to its caller: a failure of the engine or of the source, which ends the operation whatever the read has yielded, where a limit, a stop or damage only ends the step.
const FAILURES: ReadonlySet<string> = new Set(['allocation-failed', 'source-read-failed', 'source-read-allocation-failed', 'read-refused']);

const isWarningCallback = (value: unknown): value is (warning: LoadWarning) => void => typeof value === 'function';

const endsStep = (error: unknown): boolean =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && !FAILURES.has(error.reason));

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
const readGeometry = (follow: Follow, entries: PdfDictionaryEntries): Geometry => {
  const deref = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? follow(value) : value);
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
  // componentCount gives none for a Pattern space, which has no components of its own, or for a space it cannot read.
  const components = componentCount(deref, space);
  if (components === undefined) {
    throw invalid('ColorSpace is not a colour space whose components can be counted');
  }
  return { width, height, components, bitsPerComponent: bits.value };
};

/**
 * Opens the rows of the image XObject `reference` names, inside the running operation: resolves the stream, checks its filters, reads its geometry, checks `options` and every row size against maxRowBytes, and reads the decode parameters its filters read, telling `options.onIndirectRead` of each follow, so that every refusal that needs no data is thrown here.
 * Returns the reading itself, to run inside the steps of a read: it charges the encoded bytes once and each filter's output to the running meter, and nothing for the rows it copies out of the data, and yields Height rows of ceil(Width × components × BitsPerComponent / 8) bytes (ISO 32000-1:2008, 8.9.3), each a fresh array, reading no chunk past the last row; with `options.onWarning`, it then takes the step that option describes when it is asked for the row after the last.
 * A filter that ends or fails reads the output of the filters before it on only while each is within `maxDecodedBytes`, the document's limit on a filter's output, as streamedChunks describes.
 */
export const openImageRows = (
  objects: EditedObjects,
  reference: PdfReference,
  maxDecodedBytes: number,
  options: unknown = {},
  show: ShowObject = inMemory,
): (() => Generator<Uint8Array<ArrayBuffer>>) => {
  const maxRowBytes = readCount(options, 'maxRowBytes') ?? DEFAULT_MAX_ROW_BYTES;
  const predictorRows = readPredictorRows(options);
  const maxFilterOutputBytes = readCount(options, 'maxFilterOutputBytes');
  const observer = typeof options === 'object' && options !== null && 'onIndirectRead' in options ? options.onIndirectRead : undefined;
  if (observer !== undefined && !isIndirectReadObserver(observer)) {
    throw new InvalidArgumentError('onIndirectRead must be a function', 'stream-options');
  }
  const onWarning = typeof options === 'object' && options !== null && 'onWarning' in options ? options.onWarning : undefined;
  if (onWarning !== undefined && !isWarningCallback(onWarning)) {
    throw new InvalidArgumentError('onWarning must be a function', 'stream-options');
  }
  // Each reference the call meets is resolved once, here, so that the decode, which meets the same references, reads the values that were checked; two references to one object are resolved apart, as decodeStream resolves them. The observer is told of every follow the call makes, one of a reference already resolved included, and the decode's own lookups are not followed again.
  const followed = new Map<PdfReference, PdfObject>();
  const resolve = (value: PdfReference): PdfObject => {
    const known = followed.get(value);
    if (known !== undefined) {
      return known;
    }
    const object = objects.resolve(value.objectNumber, value.generation);
    followed.set(value, object);
    return object;
  };
  const deref: Follow = value => (value?.kind === 'reference' ? resolve(value) : value);
  const follow = observer === undefined ? deref : observedFollow(resolve, observer, show);
  const stream = resolveStream(objects, reference, follow);
  const filters = readStreamFilters(stream, follow);
  const refused = filters.find(({ name }) => !STREAM_FILTERS.has(name));
  if (refused !== undefined) {
    throw new UnsupportedFeatureError(`the ${refused.name} filter is not supported for reading rows`, 'stream-filter');
  }
  const { width, height, components, bitsPerComponent } = readGeometry(follow, stream.dictionary);
  // ISO 32000-1:2008, 8.9.3: each row starts on a byte boundary.
  const size = Math.ceil((width * components * bitsPerComponent) / 8);
  checkRow(size, 'an image row', maxRowBytes);
  // ISO 32000-1:2008, 7.4.4.3, Table 8 gives each predictor its own Colors, BitsPerComponent and Columns. A predictor row longer than the image row is refused unless asked for, before any data is read, so that the image's own row bounds the decoded bytes one predictor row spans (CWE-400); a shorter one is read either way.
  for (const parameters of checkedPredictors(filters, follow)) {
    const predictorRow = predictorRowBytes(parameters);
    checkRow(predictorRow, 'a predictor row', maxRowBytes);
    if (predictorRows === 'within-image-row' && predictorRow > size) {
      throw new ResourceLimitError(
        'predictor-row-bytes',
        `a predictor row of ${String(predictorRow)} bytes is longer than the image row of ${String(size)} bytes`,
      );
    }
  }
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
    // CWE-409: the filters' output, which a whitespace-padded ASCIIHexDecode input (ISO 32000-1:2008, 7.4.2) can make far larger than the rows, is bounded across every step of the read when maxFilterOutputBytes is set; the encoded data is charged only to the step's budgets, as decodeStream counts them.
    const outputMeter = maxFilterOutputBytes === undefined ? meter : new FilterOutputMeter(maxFilterOutputBytes, meter);
    // The meter the stages charge, which the step after the last row bounds.
    let stageMeter: WorkMeter = outputMeter;
    const warnings: Array<LoadWarning> = [];
    // The predictor rows were checked against the image row when the read was opened.
    const chunks = streamedChunks(data, filters, {
      meter: {
        get remaining(): number {
          return stageMeter.remaining;
        },
        charge: (bytes: number): void => {
          stageMeter.charge(bytes);
        },
        refuse: (): never => stageMeter.refuse(),
        poll: (): void => {
          stageMeter.poll();
        },
        pollWhenDue: (pending?: number): void => {
          stageMeter.pollWhenDue(pending);
        },
      },
      memory: HELD,
      deref,
      // Held until every stage has ended, so that a warning a stage gives before the last row is reported only when the stages after it end too.
      warn: warning => {
        warnings.push(warning);
      },
      maxDecodedBytes,
      maxPredictorRowBytes: Number.POSITIVE_INFINITY,
    })[Symbol.iterator]();
    try {
      // cutRows stops at the last row without closing the chunks, so that the step after it can read on.
      yield* cutRows({ [Symbol.iterator]: () => ({ next: () => chunks.next() }) }, size, height);
      // FlateDecode is the only filter that warns, and with no filter that decodes, nothing would bound the step, since data copied unfiltered charges no output.
      if (onWarning === undefined || !filters.some(({ name }) => name === 'FlateDecode')) {
        return;
      }
      // RFC 1950, 2.3: a decompressor checks the Adler-32 that follows the deflate data, so the step reads on to each FlateDecode trailer, bounded so that data running on past the last row costs at most one chunk of output.
      stageMeter = new FilterOutputMeter(TRAILER_STEP_BYTES, outputMeter);
      let ended = false;
      try {
        while (!ended) {
          ended = chunks.next().done === true;
        }
      } catch (error: unknown) {
        if (!endsStep(error)) {
          throw error;
        }
      }
      if (ended) {
        for (const warning of warnings) {
          onWarning(warning);
        }
      }
    } finally {
      chunks.return(undefined);
    }
  };
};
