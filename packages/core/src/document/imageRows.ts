import type { WorkMeter } from '../error/workBudget.ts';
import type { StreamFilter } from '../filter/decodeStream.ts';
import type { DecodedJpeg } from '../jpeg/decodeJpeg.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference, ReadonlyPdfDictionary } from '../object/pdfObject.ts';
import type { ReadonlyPdfObject } from '../object/publicObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { DocumentInternals } from './documentInternals.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { Follow, ShowObject } from './loadedStreams.ts';

import { colorSpaceFamily, componentCount } from '../content/defaultColorSpace.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { untilTruncated } from '../error/truncatedInput.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { cutRows } from '../filter/cutRows.ts';
import { decodeOwnedStream, readStreamFilters } from '../filter/decodeStream.ts';
import { jpegRows, openJpegRows, readColorTransform } from '../filter/jpegRows.ts';
import { predictorRowBytes } from '../filter/predictor.ts';
import { chainHeldBytes, checkedPredictors, streamedChunks } from '../filter/streamedChunks.ts';
import { cloneDirect } from '../object/cloneObject.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';
import { isSourceStreamBytes, readStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { currentMeter, runningMeter } from '../operation/operation.ts';

import { documentHolders, ensureEnclosingHeld } from './documentHeld.ts';
import { heldBytesCap } from './documentInternals.ts';
import { FilterOutputMeter, isIndirectReadObserver, observedFollow, resolveStream } from './loadedStreams.ts';

/** Options for reading an image's rows. An invalid value throws InvalidArgumentError with reason `stream-options`. */
export interface ImageRowsOptions {
  /**
   * Largest image row, and largest row of each FlateDecode or LZWDecode predictor in the chain, in bytes; 4,194,304 (4 MiB) by default.
   * An image row holds Width × components × BitsPerComponent bits rounded up to whole bytes, and a predictor row Columns × Colors × BitsPerComponent bits of its DecodeParms, without a PNG row's tag byte. Past it, the call throws ResourceLimitError with reason `max-row-bytes` before any data is read.
   * For an image whose last filter is DCTDecode, the image row is the JPEG frame's width times its components, one byte each, which the call reads from the frame header before it returns, whatever Width says; the decoder's own bound on one MCU row stays the 4 MiB of `DecodeJpegOptions.maxRowBytes`.
   */
  readonly maxRowBytes?: number;
  /**
   * Most bytes the read of rows may process, counted as `LoadOptions.maxProcessedBytes` counts them; by default, and at most, the document's `maxProcessedBytes`, so it can only lower that bound.
   * It bounds every row the generator reads, inside a budget's entry or not, and a row read inside an entry also charges the entry. Past it, reading a row throws ResourceLimitError with reason `max-processed-bytes`.
   * For an image whose last filter is DCTDecode, the call decodes the filters before it whole, which it bounds on their own, throwing from the call; the rows are then bounded by it again.
   */
  readonly maxProcessedBytes?: number;
  /**
   * Largest sum of the bytes the filters and predictors produce, counted as `DecodeStreamOptions.maxFilterOutputBytes` counts them, but only up to the chunk of up to 64 KiB that holds the last row and, with `onWarning`, the step after it, since the read decodes no further; no limit by default. Neither the encoded data nor the copy of data no filter decodes counts.
   * It bounds every row the generator reads, inside a budget's entry or not. Past it, reading a row throws ResourceLimitError with reason `max-filter-output-bytes`, unless `maxProcessedBytes` has the same bytes left or fewer, which then throws its own error; the step after the last row ends without error and without warnings instead.
   * For an image whose last filter is DCTDecode, it bounds the output of the filters before it, which the call decodes whole, throwing from the call; the samples the JPEG decodes do not count (ISO 32000-1:2008, 7.4.8).
   */
  readonly maxFilterOutputBytes?: number;
  /**
   * Largest buffer of quantized coefficients that the JPEG of an image whose last filter is DCTDecode may keep, in bytes, counted as `DecodeJpegOptions.maxCoefficientBytes` counts it; 33,554,432 (32 MiB) by default, as `decodeJpeg`'s. A progressive frame, or a sequential frame coded in several scans, keeps 128 bytes per block of every component's grid padded to whole MCUs; a sequential frame in one scan keeps none.
   * Past it, the call throws ResourceLimitError with reason `max-coefficient-bytes` before any row is decoded. A value that is not a positive safe integer throws InvalidArgumentError with reason `stream-options`, for any image.
   */
  readonly maxCoefficientBytes?: number;
  /**
   * Most scans the JPEG of an image whose last filter is DCTDecode may hold, 500 by default, as `decodeJpeg`'s. ITU-T T.81 (1992), B.2.3 and Annex G set no limit on the scans of a progressive frame, and the rows decode every scan and charge its coefficient bytes before the first row, so a frame of many small scans makes work out of proportion to its size (CWE-400, CWE-770); libjpeg-turbo bounds the same with `TJPARAM_SCANLIMIT`.
   * Past it, the call throws ResourceLimitError with reason `max-scans` at the SOS marker past it, before any row is decoded. A value that is not a positive safe integer throws InvalidArgumentError with reason `stream-options`, for any image.
   */
  readonly maxScans?: number;
  /**
   * Most bytes the read may hold at once, as `heldBytes` counts them; by default the document's `LoadOptions.maxHeldBytes`, and at most that cap, so it can only lower it, and with neither no limit.
   * The call computes the figure before it returns and refuses it with ResourceLimitError `max-held-bytes` past the smaller of the two, before any data is decoded; for an image whose last filter is DCTDecode after other filters, the part known before those filters are decoded is checked before them, and the whole figure once the JPEG's headers are read, before any row is decoded (CWE-770).
   * When the call is made while another call on the document bounded by `maxHeldBytes` runs, such as from a `walkPaints` `visit` or a `renderPage` `fontProvider` callback, the figure less what the document holds, which that call already counts, must also fit that call's bound and that of every call it runs inside: the caches those calls count, the document's among them, first drop what they keep to make room, as for a reservation of that call, and are read and charged again when next needed, and past that the call throws ResourceLimitError `max-held-bytes` naming the enclosing call. It reserves nothing there, since the rows can be read after that call returns. A value that is not a non-negative safe integer throws InvalidArgumentError with reason `stream-options`.
   */
  readonly maxHeldBytes?: number;
  /**
   * Which FlateDecode or LZWDecode predictor rows the read accepts: `within-image-row`, the default, those no longer than the image row, for every predictor in the chain, refusing a longer one with ResourceLimitError `predictor-row-bytes` before any data is read; `any`, every row maxRowBytes allows.
   * ISO 32000-1:2008, 7.4.4.3, Table 8 gives a predictor its own Colors, BitsPerComponent and Columns, so its rows can differ from the image's; a shorter row is read in either mode.
   * The filters before DCTDecode, which are decoded whole, are read in either mode, as `renderPage` reads them.
   */
  readonly predictorRows?: 'within-image-row' | 'any';
  /**
   * The ColorSpace subdictionary of the resources in force where the caller found the image drawn, the page's or the form's (ISO 32000-1:2008, 7.8.3), as `read` returns it; none by default.
   * ISO 32000-1:2008, 8.9.5.1, Table 89 and 8.9.7 allow an image XObject's ColorSpace to be a colour space only, and a name of a ColorSpace resource only for an inline image, so by default an image whose ColorSpace is such a name throws ParseError with reason `image-invalid`. With this option, a ColorSpace that is a name but not a colour space family name (8.6.3, Table 62) is looked up here, and the value it maps to is read as the image's colour space, following references as ColorSpace itself is followed, charged and told to `onIndirectRead`. A name the dictionary does not map, or a value that is not a colour space an image may use, any family but Pattern, still throws `image-invalid`; the value is not itself looked up again. The same image can be drawn from several pages and forms whose resources map the name apart, so the caller gives the resources of the context it reads the image for. `renderPage` still refuses such an image.
   * A family name is read as that family and the dictionary is not consulted. A value that is not a dictionary throws InvalidArgumentError with reason `stream-options`, for any image.
   */
  readonly colorSpaceResources?: { readonly kind: 'dictionary'; readonly entries: ReadonlyPdfDictionary };
  /**
   * Called by the call, before it follows each indirect reference after the stream itself, cache hits included: F, then Filter and its items, then DecodeParms and its items (ISO 32000-1:2008, 7.3.8.2, Table 5), then Width, Height, ImageMask, BitsPerComponent and, unless ImageMask is true, ColorSpace, the value `colorSpaceResources` gives a ColorSpace that names a resource, and what counting its components reads (8.9.5.1, Table 89): the family name, an ICCBased stream and its N, a DeviceN names array or an Indexed hival, but not a Range or a Lab dictionary, then the decoder values of every filter, which are Predictor, Colors, BitsPerComponent, Columns and EarlyChange (7.4.4.3, Table 8), the Crypt filter's Name (7.4.10, Table 14) and DCTDecode's ColorTransform (7.4.8, Table 13).
   * A reference that appears several times is reported each time it is followed, and each `read` returns the object its own follow resolves, so two references to one object can give two equal objects, as when the document keeps no parsed object. Reading the rows follows nothing more and reports nothing. Not reported: an indirect Length, which is read with the stream, and the objects that the generated data of an image `convertToCmyk` converted is produced from.
   * `reference` is a fresh copy, and `read` returns the object the call resolves, resolving it at most once: a later call returns the same object or throws the same error. When the callback throws or returns a deferred result before calling `read`, `read` resolves nothing and throws the error the call throws. The object is borrowed from the document: leave it, its contents and its byte arrays unchanged, since a change can reach this read and later reads of the document. An edit of the document from the callback is not refused, and one made while the call runs can leave it inconsistent. From a RandomAccessSource, the data `read` gives of a stream across pages, such as an ICCBased profile, is read into new arrays without charging that copy, so that a callback that calls `read` charges the call as one that does not; a first call after the call returns reads it in an operation of its own, as `read` of the document does.
   * A throw refuses the call before it returns and propagates unchanged. The callback is synchronous: a result whose work runs when it is consumed, such as the promise of an async callback, a thenable, an iterator or an async iterable, throws InvalidArgumentError with reason `read-observer-callback`, and a value that is not a function throws InvalidArgumentError with reason `stream-options`.
   */
  readonly onIndirectRead?: (reference: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => void;
  /**
   * Called with each FlateDecode trailer warning `decodeStream` gives for the same data: `flate-truncated-trailer`, `flate-checksum-mismatch` or `flate-trailing-data` (RFC 1950, 2.2 and 2.3), in the order `decodeStream` gives them.
   * With this callback, once the last row of an image whose filters include FlateDecode is yielded, the read takes one step more when it is asked for the row after it, as a `for…of` loop asks: it decodes what each filter has left, the trailer included, and reads on the output of the filters before each filter that ended before them, from the filter nearest the last toward the first, while the filters and predictors produce at most 65,536 bytes more. When every filter has reached its end within that step, the generator calls this callback synchronously with each warning, in the call that ends it; otherwise, as when decoded data runs on past Height rows beyond that bound, it reports none. A read without this callback, one of an image with no FlateDecode filter, or one that stops at the last row takes no step and reports nothing.
   * For an image whose last filter is DCTDecode, the filters before it are decoded whole by the call, so no step is taken: their warnings are given in the call of the generator that ends it once the last row is yielded, and none when the read stops before.
   * The step's output is charged like any other, and a limit, a `shouldStop` stop or damage that the step meets ends it without error and without warnings, since every row came first; a failure of the engine or of the document's source is thrown.
   * A throw ends the read and propagates unchanged; a value that is not a function throws InvalidArgumentError with reason `stream-options` from the call.
   */
  readonly onWarning?: (warning: LoadWarning) => void;
}

// ISO 32000-1:2008, 8.6.3, Table 62: the colour space families an image XObject may use, every family but Pattern (8.9.5.1, Table 89).
const IMAGE_FAMILIES = ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'CalGray', 'CalRGB', 'Lab', 'ICCBased', 'Indexed', 'Separation', 'DeviceN'] as const;

// ISO 32000-1:2008, 8.6.3, Table 62: every colour space family name, Pattern included, none of which names a resource.
const FAMILY_NAMES: ReadonlySet<string> = new Set<string>([...IMAGE_FAMILIES, 'Pattern']);

/** The family of an image's colour space: its name, or the first element of its array (ISO 32000-1:2008, 8.6.3). */
export type ImageColorSpaceFamily = (typeof IMAGE_FAMILIES)[number];

/**
 * How the rows of an image are laid out, as the call resolves it before it returns.
 * The samples are codes, and Decode (ISO 32000-1:2008, 8.9.5.2) is the caller's to read from the image dictionary and apply. An Indexed image's samples are indices into its lookup table (8.6.6.3): Decode maps each sample to its index (8.9.5.2, Table 90), and the caller looks each index up in the table and averages the base-space colours after that, never the samples. For every other family Decode maps the codes to colour components, and since the mapping is linear the caller applies it after averaging when it downscales. A DeviceGray image with `/Decode [1 0]` reads code 0 as white and the largest code as black, the reverse of the default, and an image mask with it paints where a sample is 1 rather than 0 (8.9.6.2).
 */
export interface ImageRowsLayout {
  /** Samples in a row: Width, or for an image whose last filter is DCTDecode the JPEG frame's width. */
  readonly width: number;
  /** Rows: Height, or for an image whose last filter is DCTDecode the JPEG frame's height. */
  readonly height: number;
  /** Components of each sample: 1 for an image mask and for an Indexed space, whose samples are indices into its lookup table (8.6.6.3), 1 for a Separation space, which has one colorant (8.6.6.4), N for ICCBased, the number of colorant names for DeviceN, 3 for Lab, and the device or CIE-based space's own count otherwise. */
  readonly components: number;
  /** Bits of each component: BitsPerComponent, 1 for an image mask, and 8 for an image whose last filter is DCTDecode. */
  readonly bitsPerComponent: number;
  /** Bytes of each row: ceil(width × components × bitsPerComponent / 8), each row starting on a byte (8.9.3). */
  readonly rowBytes: number;
  /** The family of ColorSpace, undefined for an image mask, which has none (8.9.6.2). */
  readonly colorSpaceFamily: ImageColorSpaceFamily | undefined;
  /**
   * For an image whose last filter is DCTDecode, what the JPEG's headers give, as `decodeJpeg` reports it: the scans of the frame (ITU-T T.81 (1992), B.2.3, and Annex G for a progressive frame), the bytes of coefficients the frame keeps, which each scan charges again, the SOF height and whether a DNL segment gives the height instead (B.2.2 and B.2.5), the SOF components with their identifiers (B.2.2), and the transform of an Adobe APP14 segment (Adobe Technical Note #5116), which overrides ColorTransform (ISO 32000-1:2008, 7.4.8, Table 13); undefined for any other image. The call reads them with the headers, so reading them follows, charges and reports nothing more.
   * They give what the rows charge. For DCTDecode alone, a read of every row charges `encoded + coefficientBytes × scans + rowBytes × height` processed bytes, where `encoded` is the byte length of the stream's data as read, bytes after the EOI marker included, not its Length entry, which can be indirect or corrected; the first row charges all of it up to the end of its MCU row, and each later MCU row charges its own rows when its first row is read. After other filters, the call charges their input and output, and the rows charge `coefficientBytes × scans` and their own output. The call also charges 128 for each item of a Filter or DecodeParms array, DCTDecode alone in an array included, and the same again when it decodes the filters before DCTDecode.
   */
  readonly jpeg: ImageRowsJpegLayout | undefined;
  /**
   * The most bytes the read holds at once, as the call counts them before it returns, which `maxHeldBytes` bounds: a figure computed from the image's filters, geometry and headers and the read's options rather than the heap, so that identical input and options give the same figure.
   * For an image whose last filter is not DCTDecode, what each filter's stage reserves as it decodes, 288.25 KiB for FlateDecode, 156 KiB for LZWDecode, 128 KiB and 128 bytes for RunLengthDecode, 128 KiB for ASCIIHexDecode and ASCII85Decode and none for the identity Crypt filter, each predictor's stage of 128 KiB and the most its rows reserve at once, a PNG predictor's tagged row and the row above and TIFF Predictor 2's row, each with the buffer it replaces while it grows, and `rowBytes` for the row being cut.
   * For an image whose last filter is DCTDecode, the output of the filters before it, which the call decodes whole and the read keeps, at its limit, the smaller of the document's `maxDecodedBytes` and `maxFilterOutputBytes`, none for DCTDecode alone, `jpeg.coefficientBytes`, and the MCU row of decoded samples the rows hold, which `maxRowBytes` bounds as `DecodeJpegOptions.maxRowBytes` bounds it.
   * Either adds what the document holds that no earlier call changes, counted as `renderPage`'s `maxHeldBytes` counts it: its cross-reference index at 16 bytes for each object number up to the highest, or at 20 for each object number with an entry where the numbering is sparse, the warnings it kept when `loadDocument` returned at 1,280 bytes each and its edited objects. It leaves out the document's caches, which each step holds only while it runs, the encoded data, which the document holds, the data of a converted image, which the read generates whole at its first row, the transient buffers of the decode of the filters before DCTDecode, and the rows the caller keeps. The call resolves it with the rest of the layout, so reading it follows, charges and reports nothing more.
   */
  readonly heldBytes: number;
}

/** The fields of a JPEG's headers that the rows of a DCTDecode image give, named and described as `DecodedJpeg` names and describes them. */
export type ImageRowsJpegLayout = Pick<DecodedJpeg, 'scans' | 'coefficientBytes' | 'sofHeight' | 'hasDnl' | 'frameComponents' | 'adobeColorTransform'>;

/** The rows of an image, top first, with their layout as fields the call resolved, so that reading a field follows, charges and reports nothing. */
export interface ImageRows extends Generator<Uint8Array<ArrayBuffer>>, ImageRowsLayout {}

/** The reading `openImageRows` returns, with the layout of its rows. */
export interface OpenedImageRows {
  (): Generator<Uint8Array<ArrayBuffer>>;
  readonly layout: ImageRowsLayout;
}

const DEFAULT_MAX_ROW_BYTES = 4_194_304;

// As decodeJpeg's default.
const DEFAULT_MAX_COEFFICIENT_BYTES = 33_554_432;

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

// ISO 32000-1:2008, 7.4.1, Table 6: the filters a row read decodes as a stream; of the filters that decode only to images, DCTDecode is read as the last filter, and JPXDecode, JBIG2Decode and CCITTFaxDecode are refused, as is any filter this library does not implement.
const STREAM_FILTERS: ReadonlySet<string> = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'Crypt']);

// What the read holds besides the rows it is cutting: each filter's working bytes, a predictor's rows and the JPEG's MCU row, which the call counted in heldBytes and checked against maxHeldBytes before the read starts, so nothing is refused here.
const HELD = { reserve: (): void => undefined, release: (): void => undefined };

/** What a read of rows is bounded by in what it holds: `maxBytes`, the smaller of its `maxHeldBytes` and the document's cap, undefined when neither is set; `documentBytes`, what the document holds that no earlier call changes, which heldBytes adds; and `ensureEnclosing`, which refuses bytes of the read's own that do not fit the bounded calls on the document it is opened inside. */
export interface ImageRowsHeld {
  readonly maxBytes: number | undefined;
  readonly documentBytes: number;
  readonly ensureEnclosing: (bytes: number) => void;
}

const UNBOUNDED: ImageRowsHeld = { maxBytes: undefined, documentBytes: 0, ensureEnclosing: () => undefined };

const invalid = (detail: string): ParseError => new ParseError(`the image ${detail}`, 0, 'image-invalid');

// The option `name` of `options`, undefined when absent, or a safe integer of at least `least`.
const readCount = (
  options: unknown,
  name: 'maxRowBytes' | 'maxProcessedBytes' | 'maxFilterOutputBytes' | 'maxCoefficientBytes' | 'maxScans' | 'maxHeldBytes',
  least = 0,
): number | undefined => {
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
        : name === 'maxFilterOutputBytes'
          ? 'maxFilterOutputBytes' in options
            ? options.maxFilterOutputBytes
            : undefined
          : name === 'maxCoefficientBytes'
            ? 'maxCoefficientBytes' in options
              ? options.maxCoefficientBytes
              : undefined
            : name === 'maxScans'
              ? 'maxScans' in options
                ? options.maxScans
                : undefined
              : 'maxHeldBytes' in options
                ? options.maxHeldBytes
                : undefined;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least) {
    throw new InvalidArgumentError(`${name} must be a ${least === 0 ? 'non-negative' : 'positive'} safe integer`, 'stream-options');
  }
  return value;
};

/** The ColorSpace resources a caller gives, which only a dictionary whose entries can be looked up can be. */
const isColorSpaceResources = (value: unknown): value is NonNullable<ImageRowsOptions['colorSpaceResources']> =>
  typeof value === 'object' &&
  value !== null &&
  'kind' in value &&
  value.kind === 'dictionary' &&
  'entries' in value &&
  typeof value.entries === 'object' &&
  value.entries !== null &&
  'get' in value.entries &&
  typeof value.entries.get === 'function';

// The option colorSpaceResources of `options`, which readCount has checked are an object, undefined when absent.
const readColorSpaceResources = (options: unknown): ReadonlyPdfDictionary | undefined => {
  const value = typeof options === 'object' && options !== null && 'colorSpaceResources' in options ? options.colorSpaceResources : undefined;
  if (value === undefined) {
    return undefined;
  }
  if (!isColorSpaceResources(value)) {
    throw new InvalidArgumentError('colorSpaceResources must be a dictionary', 'stream-options');
  }
  return value.entries;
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

/**
 * What a read of rows of the document `parts` describes is bounded by under `options` in what it holds: the smaller of its `maxHeldBytes` and `LoadOptions.maxHeldBytes` through heldBytesCap, what the document holds that no earlier call changes, and the room left in the bounded calls the read is opened inside. An invalid `maxHeldBytes` throws InvalidArgumentError with reason `stream-options`, as the read's other limits do.
 */
export const imageRowsHeld = (parts: DocumentInternals, options: unknown = {}): ImageRowsHeld => {
  const own = readCount(options, 'maxHeldBytes');
  let documentBytes = 0;
  for (const [, bytes] of documentHolders(parts)) {
    documentBytes += bytes;
  }
  return {
    maxBytes: heldBytesCap('imageRows', own === undefined ? {} : { maxHeldBytes: own }, parts),
    documentBytes,
    ensureEnclosing: bytes => {
      ensureEnclosingHeld(parts, bytes, 'The read of rows');
    },
  };
};

// CWE-770: refuses a read whose figure, `own` bytes of its own beside what the document holds, passes its bound, or whose own bytes do not fit the bounded calls it is opened inside, which already count what the document holds, once their caches have dropped what they keep; nothing is reserved there, since the read's steps outlive those calls.
const checkHeld = (own: number, held: ImageRowsHeld): number => {
  const bytes = own + held.documentBytes;
  if (held.maxBytes !== undefined && bytes > held.maxBytes) {
    throw new ResourceLimitError(
      'max-held-bytes',
      `The read of rows would hold ${String(bytes)} bytes, more than the ${String(held.maxBytes)} bytes imageRows may hold at once.`,
    );
  }
  held.ensureEnclosing(own);
  return bytes;
};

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
  readonly colorSpaceFamily: ImageColorSpaceFamily | undefined;
}

// ISO 32000-1:2008, 8.9.5.1, Table 89: Width, Height, BitsPerComponent and ColorSpace; an image mask (ImageMask true) has one component, and its BitsPerComponent, if present, is 1. The family is read through `resolved`, which finds what counting the components followed already resolved, so that it is neither followed nor reported again. A ColorSpace that is a name but no family is read from `resources`, when given, as the caller's choice of the ColorSpace resources in force where the image is drawn (7.8.3); 8.9.7 allows such a name only for an inline image.
const readGeometry = (follow: Follow, resolved: Follow, entries: PdfDictionaryEntries, resources: ReadonlyPdfDictionary | undefined): Geometry => {
  const deref = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? follow(value) : value);
  const width = positiveInteger(deref(entries.get(WIDTH)), 'Width');
  const height = positiveInteger(deref(entries.get(HEIGHT)), 'Height');
  const mask = deref(entries.get(IMAGE_MASK));
  const bits = deref(entries.get(BITS_PER_COMPONENT));
  if (mask?.kind === 'boolean' && mask.value) {
    if (bits !== undefined && bits.kind !== 'null' && !(bits.kind === 'integer' && bits.value === 1)) {
      throw invalid('mask BitsPerComponent is not 1');
    }
    return { width, height, components: 1, bitsPerComponent: 1, colorSpaceFamily: undefined };
  }
  // Table 89: "Valid values are 1, 2, 4, 8, and (PDF 1.5) 16".
  if (bits?.kind !== 'integer' || ![1, 2, 4, 8, 16].includes(bits.value)) {
    throw invalid('BitsPerComponent is not 1, 2, 4, 8 or 16');
  }
  const written = deref(entries.get(COLOR_SPACE));
  const named =
    resources !== undefined && written?.kind === 'name' && !FAMILY_NAMES.has(colorSpaceFamily(deref, written) ?? '') ? resources.get(written.bytes) : undefined;
  const space = named === undefined ? written : deref(cloneDirect(named));
  // componentCount gives none for a Pattern space, which has no components of its own, or for a space it cannot read.
  const components = componentCount(deref, space);
  const name = colorSpaceFamily(value => (value?.kind === 'reference' ? resolved(value) : value), space);
  const family = IMAGE_FAMILIES.find(known => known === name);
  if (components === undefined || family === undefined) {
    throw invalid('ColorSpace is not a colour space whose components can be counted');
  }
  return { width, height, components, bitsPerComponent: bits.value, colorSpaceFamily: family };
};

interface JpegImage {
  readonly stream: Extract<PdfObject, { kind: 'stream' }>;
  readonly filters: ReadonlyArray<StreamFilter>;
  readonly follow: Follow;
  readonly deref: Follow;
  readonly components: number;
  readonly bitsPerComponent: number;
  readonly colorSpaceFamily: ImageColorSpaceFamily | undefined;
  readonly maxRowBytes: number;
  readonly maxDecodedBytes: number;
  readonly maxProcessedBytes: number | undefined;
  readonly maxFilterOutputBytes: number | undefined;
  readonly maxCoefficientBytes: number;
  readonly maxScans: number | undefined;
  readonly onWarning: ((warning: LoadWarning) => void) | undefined;
  readonly held: ImageRowsHeld;
}

// An image whose last filter is DCTDecode: the filters before it are decoded whole and the JPEG's headers read here, so that the frame, which its rows follow, is checked before the call returns, as renderPage reads it.
const openJpegImage = (image: JpegImage): OpenedImageRows => {
  const { stream, filters, maxRowBytes, maxDecodedBytes, maxProcessedBytes, maxFilterOutputBytes } = image;
  // ISO 32000-1:2008, 7.4.8: DCTDecode decodes to 8 bits per component.
  if (image.bitsPerComponent !== 8) {
    throw invalid('BitsPerComponent is not 8, which DCTDecode decodes to');
  }
  // The filters before DCTDecode are decoded whole, as decodeStream decodes them, so the image row does not bound their predictor rows.
  for (const parameters of checkedPredictors(filters, image.follow)) {
    checkRow(predictorRowBytes(parameters), 'a predictor row', maxRowBytes);
  }
  const colorTransform = readColorTransform(filters.at(-1)?.parameters, image.follow);
  // The output of the filters before DCTDecode, which the read keeps for its rows, taken at its limit, so that it is checked before it is decoded.
  const decodedBytes = filters.length > 1 ? Math.min(maxDecodedBytes, maxFilterOutputBytes ?? Number.POSITIVE_INFINITY) : 0;
  checkHeld(decodedBytes, image.held);
  const encoded = readStreamBytes(stream.data);
  const warnings: Array<LoadWarning> = [];
  let data: StreamBytes = encoded;
  if (filters.length > 1) {
    // The JPEG decoder reads its data whole, so the filters before it are decoded here, charged to the call as decodeStream charges them, within maxProcessedBytes and maxFilterOutputBytes when they are set (CWE-409).
    const operation = currentMeter();
    const meter = maxProcessedBytes === undefined ? operation : processedBytesBudget(maxProcessedBytes, [operation]);
    data = decodeOwnedStream(
      { kind: 'stream', dictionary: stream.dictionary, data: encoded },
      {
        maxDecodedBytes,
        meter,
        ...(maxFilterOutputBytes === undefined ? null : { outputMeter: new FilterOutputMeter(maxFilterOutputBytes, meter) }),
        warn: warning => {
          warnings.push(warning);
        },
        deref: image.deref,
      },
      true,
      undefined,
    ).data;
  }
  const opened = openJpegRows(data, {
    colorTransform,
    maxCoefficientBytes: image.maxCoefficientBytes,
    maxScans: image.maxScans,
    channels: image.components,
    scaleOf: undefined,
  });
  // The rows follow the frame, which takes precedence over Width and Height, as renderPage reads it; ISO 32000-1:2008, 7.4.8 and 8.9.5.1 do not say which applies.
  const { jpeg } = opened;
  const rowBytes = jpeg.width * jpeg.components;
  checkRow(rowBytes, 'an image row', maxRowBytes);
  // The coefficients and the MCU row jpegRows reserves are allocated only when the rows start.
  const heldBytes = checkHeld(decodedBytes + jpeg.coefficientBytes + opened.bandBytes, image.held);
  const { onWarning } = image;
  const layout = {
    width: jpeg.width,
    height: jpeg.height,
    components: image.components,
    bitsPerComponent: 8,
    rowBytes,
    colorSpaceFamily: image.colorSpaceFamily,
    jpeg: {
      scans: jpeg.scans,
      coefficientBytes: jpeg.coefficientBytes,
      sofHeight: jpeg.sofHeight,
      hasDnl: jpeg.hasDnl,
      frameComponents: jpeg.frameComponents,
      adobeColorTransform: jpeg.adobeColorTransform,
    },
    heldBytes,
  };
  const rows = function* (): Generator<Uint8Array<ArrayBuffer>> {
    const meter = runningMeter;
    // Data that no filter before DCTDecode decoded is read again for the rows, and charged here; the filters' input and output were charged to the call.
    if (filters.length === 1) {
      meter.charge(encoded.byteLength);
    }
    // The JPEG's own output is charged to the read's budgets, and not counted against maxFilterOutputBytes.
    yield* jpegRows(opened, meter, HELD);
    if (onWarning !== undefined) {
      for (const warning of warnings) {
        onWarning(warning);
      }
    }
  };
  return Object.assign(rows, { layout });
};

/**
 * Opens the rows of the image XObject `reference` names, inside the running operation: resolves the stream, checks its filters, reads its geometry, checks `options` and every row size against maxRowBytes, and reads the decode parameters its filters read, telling `options.onIndirectRead` of each follow, so that every refusal that needs no data is thrown here.
 * Returns the reading itself, with the layout of its rows as `layout`, to run inside the steps of a read: it charges the encoded bytes once and each filter's output to the running meter, and nothing for the rows it copies out of the data, and yields Height rows of ceil(Width × components × BitsPerComponent / 8) bytes (ISO 32000-1:2008, 8.9.3), each a fresh array, reading no chunk past the last row; with `options.onWarning`, it then takes the step that option describes when it is asked for the row after the last.
 * A filter that ends or fails reads the output of the filters before it no further, as streamedChunks describes, except in that step, which reads on, under its bound, the output of the filters before each filter that ended, so that their trailer warnings can be reported.
 * DCTDecode is read as the last filter only: the call decodes the filters before it whole and reads the JPEG's headers, checking BitsPerComponent 8, the frame's components against the colour space's, its coefficient bytes against `options.maxCoefficientBytes`, its scans against `options.maxScans` and its row against maxRowBytes, and the reading yields the frame's rows through the decoder `renderPage` uses, charging the encoded bytes of data no filter decoded, the coefficient bytes of each scan and each MCU row's output to the running meter.
 */
export const openImageRows = (
  objects: EditedObjects,
  reference: PdfReference,
  maxDecodedBytes: number,
  options: unknown = {},
  show: ShowObject = inMemory,
  held: ImageRowsHeld = UNBOUNDED,
): OpenedImageRows => {
  const maxRowBytes = readCount(options, 'maxRowBytes') ?? DEFAULT_MAX_ROW_BYTES;
  const predictorRows = readPredictorRows(options);
  const maxFilterOutputBytes = readCount(options, 'maxFilterOutputBytes');
  const maxCoefficientBytes = readCount(options, 'maxCoefficientBytes', 1) ?? DEFAULT_MAX_COEFFICIENT_BYTES;
  const maxScans = readCount(options, 'maxScans', 1);
  const observer = typeof options === 'object' && options !== null && 'onIndirectRead' in options ? options.onIndirectRead : undefined;
  if (observer !== undefined && !isIndirectReadObserver(observer)) {
    throw new InvalidArgumentError('onIndirectRead must be a function', 'stream-options');
  }
  const onWarning = typeof options === 'object' && options !== null && 'onWarning' in options ? options.onWarning : undefined;
  if (onWarning !== undefined && !isWarningCallback(onWarning)) {
    throw new InvalidArgumentError('onWarning must be a function', 'stream-options');
  }
  const colorSpaceResources = readColorSpaceResources(options);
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
  const filters = readStreamFilters(stream, follow, currentMeter());
  const dct = filters.at(-1)?.name === 'DCTDecode';
  const refused = filters.find(({ name }, index) => !STREAM_FILTERS.has(name) && !(dct && index === filters.length - 1));
  if (refused !== undefined) {
    throw new UnsupportedFeatureError(`the ${refused.name} filter is not supported for reading rows`, 'stream-filter');
  }
  const { width, height, components, bitsPerComponent, colorSpaceFamily: family } = readGeometry(follow, deref, stream.dictionary, colorSpaceResources);
  if (dct) {
    return openJpegImage({
      stream,
      filters,
      follow,
      deref,
      components,
      bitsPerComponent,
      colorSpaceFamily: family,
      maxRowBytes,
      maxDecodedBytes,
      maxProcessedBytes: readCount(options, 'maxProcessedBytes'),
      maxFilterOutputBytes,
      maxCoefficientBytes,
      maxScans,
      onWarning,
      held,
    });
  }
  // ISO 32000-1:2008, 8.9.3: each row starts on a byte boundary.
  const size = Math.ceil((width * components * bitsPerComponent) / 8);
  checkRow(size, 'an image row', maxRowBytes);
  // ISO 32000-1:2008, 7.4.4.3, Table 8 gives each predictor its own Colors, BitsPerComponent and Columns. A predictor row longer than the image row is refused unless asked for, before any data is read, so that the image's own row bounds the decoded bytes one predictor row spans (CWE-400); a shorter one is read either way.
  const predictors = checkedPredictors(filters, follow);
  for (const parameters of predictors) {
    const predictorRow = predictorRowBytes(parameters);
    checkRow(predictorRow, 'a predictor row', maxRowBytes);
    if (predictorRows === 'within-image-row' && predictorRow > size) {
      throw new ResourceLimitError(
        'predictor-row-bytes',
        `a predictor row of ${String(predictorRow)} bytes is longer than the image row of ${String(size)} bytes`,
      );
    }
  }
  const heldBytes = checkHeld(chainHeldBytes(filters, predictors) + size, held);
  // The producer is the one the stream has now, so that an edit before the first row, which can drop or replace it, cannot pair its data with these filters and this geometry.
  const generate = objects.streamGenerator(reference.objectNumber);
  const layout = { width, height, components, bitsPerComponent, rowBytes: size, colorSpaceFamily: family, jpeg: undefined, heldBytes };
  const rows = function* (): Generator<Uint8Array<ArrayBuffer>> {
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
    // Whether the read is in the step after the last row, where a filter that ends reads the output of the filters before it on to its end.
    let step = false;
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
      readOn: () => step,
      maxPredictorRowBytes: Number.POSITIVE_INFINITY,
    })[Symbol.iterator]();
    try {
      // cutRows stops at the last row without closing the chunks, so that the step after it can read on. Encoded data that ends inside an element ends the rows as data that ends early does, so that cutRows throws image-truncated at the length decoded; corrupt encoding throws its own error.
      yield* cutRows(untilTruncated({ [Symbol.iterator]: () => ({ next: () => chunks.next() }) }), size, height);
      // FlateDecode is the only filter that warns, and with no filter that decodes, nothing would bound the step, since data copied unfiltered charges no output.
      if (onWarning === undefined || !filters.some(({ name }) => name === 'FlateDecode')) {
        return;
      }
      // RFC 1950, 2.3: a decompressor checks the Adler-32 that follows the deflate data, so the step reads on to each FlateDecode trailer, bounded so that data running on past the last row costs at most one chunk of output.
      stageMeter = new FilterOutputMeter(TRAILER_STEP_BYTES, outputMeter);
      step = true;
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
  return Object.assign(rows, { layout });
};
