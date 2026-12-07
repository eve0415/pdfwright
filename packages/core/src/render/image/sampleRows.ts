import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { StreamFilter } from '../../filter/decodeStream.ts';
import type { JpegScale, JpegScaleChooser } from '../../jpeg/decodeJpeg.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { SampleStream } from './imageDescription.ts';

import { chargeImageRead } from '../../colorConvert/drainRows.ts';
import { imageByteRows } from '../../colorConvert/imageRows.ts';
import { chargeImage, currentMeter } from '../../document/operation.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { decodeOwnedStream } from '../../filter/decodeStream.ts';
import { undoPredictor, validatePredictor } from '../../filter/predictor.ts';
import { inflateStreamChunksOnce } from '../../flate/inflate.ts';
import { numberOf } from '../../font/fontValues.ts';
import { decodeJpegRows } from '../../jpeg/decodeJpeg.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { rowBytes } from './samples.ts';
import { streamedChunks } from './streamedFilters.ts';

const PREDICTOR = pdfName('Predictor').bytes;
const COLORS = pdfName('Colors').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const COLUMNS = pdfName('Columns').bytes;
const COLOR_TRANSFORM = pdfName('ColorTransform').bytes;

/** The processed bytes each predictor row is charged before it is undone, beside the output undoing it charges, for the fixed work of a row. */
export const PREDICTOR_ROW_BYTES = 8;

// ISO 32000-1:2008, 7.4.1, Table 6: the filters that decode only to images, of which only DCTDecode is decoded here.
const UNDECODED_IMAGE_FILTERS: ReadonlySet<string> = new Set(['JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);
// The filters the stream decoding implements, beside DCTDecode.
const STREAM_FILTERS: ReadonlySet<string> = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'Crypt']);

/** The first filter of a chain that cannot be decoded here: JPXDecode, JBIG2Decode, CCITTFaxDecode, a filter this library does not implement, or DCTDecode anywhere but last; undefined when every filter can be. */
export const undecodableFilter = (filters: ReadonlyArray<string>): string | undefined => {
  for (const [index, name] of filters.entries()) {
    if (UNDECODED_IMAGE_FILTERS.has(name) || (name !== 'DCTDecode' && !STREAM_FILTERS.has(name)) || (name === 'DCTDecode' && index !== filters.length - 1)) {
      return name;
    }
  }
  return undefined;
};

/** What decoding a sample stream gives: its rows, top first, each `rowBytes(width, channels, bits)` bytes of packed samples, or the filter that cannot be decoded. */
export type SampleRows =
  | {
      readonly kind: 'rows';
      readonly width: number;
      readonly height: number;
      readonly channels: number;
      readonly bits: number;
      readonly rows: Iterator<Uint8Array, unknown>;
    }
  | { readonly kind: 'undecodable'; readonly filter: string };

/** The cells an image is reduced onto along each of its axes. */
export interface ReducedCells {
  readonly columns: number;
  readonly rows: number;
}

/**
 * The scale a JPEG of `width` by `height` samples reduced onto `cells` is decoded at: an eighth of its size when each cell spans at least 8 samples of every component's own grid along both axes, at least 8 × Hmax / Hi of the image's samples across and 8 × Vmax / Vi down for every component's sampling factors Hi and Vi (ITU-T T.81 (1992), A.1.1), and full scale otherwise.
 * At an eighth of its size a component gives one sample for each of its 8 by 8 blocks, so a subsampled component's sample spans more than 8 of the image's samples, and a cell spanning fewer would take that component's mean over a wider area than the cell's own.
 */
export const jpegScaleOf = (width: number, height: number, cells: ReducedCells, components: Parameters<JpegScaleChooser>[0]): JpegScale => {
  const horizontal = components.map(component => component.horizontal);
  const vertical = components.map(component => component.vertical);
  const fits =
    cells.columns * 8 * Math.max(...horizontal) <= width * Math.min(...horizontal) && cells.rows * 8 * Math.max(...vertical) <= height * Math.min(...vertical);
  return fits ? 'eighth' : 'full';
};

/** How one stream is decoded: its grid as the dictionary declares it, the coefficient bytes a JPEG may hold, and the cells a JPEG is reduced onto, by which its scale is picked, or undefined to decode it at full scale. */
export interface SampleRowsOptions {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly bits: number;
  readonly maxCoefficientBytes: number;
  readonly cells: ReducedCells | undefined;
  /** The stream's declared size, its row bytes times its rows, charged once per operation to the image budget. */
  readonly declared: number;
  /** Where the rows a predictor keeps are reserved, while the rows are read; the caller returns the iterator when it is done with it, which releases them. */
  readonly memory: RenderMemory;
}

const truncated = (row: number): ParseError => new ParseError(`the data ends at row ${String(row)}`, 0, 'image-truncated');

// Rows of exactly `size` bytes cut from a sequence of chunks, `count` of them at most; data that ends inside the rows throws image-truncated.
const cutRows = function* (chunks: Iterable<Uint8Array>, size: number, count: number): Generator<Uint8Array> {
  let row = new Uint8Array(size);
  let filled = 0;
  let made = 0;
  for (const chunk of chunks) {
    let at = 0;
    while (at < chunk.length && made < count) {
      const take = Math.min(size - filled, chunk.length - at);
      row.set(chunk.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === size) {
        yield row;
        made++;
        row = new Uint8Array(size);
        filled = 0;
      }
    }
    if (made === count) {
      return;
    }
  }
  throw truncated(made);
};

type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

const integer = (parameters: PdfDictionaryEntries | undefined, key: Uint8Array, name: string, fallback: number, deref: Deref): number => {
  const value = deref(parameters?.get(key));
  if (value === undefined || value.kind === 'null') {
    return fallback;
  }
  const number = numberOf(value);
  if (number === undefined || !Number.isSafeInteger(number)) {
    throw new ParseError(`the decode parameter ${name} is not an integer`, 0, 'stream-filter');
  }
  return number;
};

// ISO 32000-1:2008, 7.4.4.4: a PNG predictor (10 to 15) adds a tag byte to each row and predicts from the row above, TIFF predictor 2 from the sample to the left; each row is undone as it arrives, charged PREDICTOR_ROW_BYTES first and its output as the stream decoding charges a predictor's.
const unpredicted = function* (
  chunks: Iterable<Uint8Array>,
  parameters: PdfDictionaryEntries | undefined,
  memory: RenderMemory,
  deref: Deref,
): Generator<Uint8Array> {
  const predictor = integer(parameters, PREDICTOR, 'Predictor', 1, deref);
  if (predictor === 1) {
    yield* chunks;
    return;
  }
  const settings = {
    predictor,
    colors: integer(parameters, COLORS, 'Colors', 1, deref),
    bitsPerComponent: integer(parameters, BITS_PER_COMPONENT, 'BitsPerComponent', 8, deref),
    columns: integer(parameters, COLUMNS, 'Columns', 1, deref),
  };
  validatePredictor(settings);
  const decodedRow = rowBytes(settings.columns, settings.colors, settings.bitsPerComponent);
  // The predictor's rows are sized by its own Columns, Colors and BitsPerComponent rather than the image's: the row being cut, the pair of the row above and the tagged row, and the undone copy, reserved while the rows are read.
  const held = decodedRow * 5 + 3;
  // Rows whose bytes pass 2^53 pass any reservation, and are refused as one that does not fit.
  if (!Number.isSafeInteger(held)) {
    throw new ResourceLimitError('max-render-bytes', 'The live render buffers exceed the render byte limit.');
  }
  memory.reserve(held);
  try {
    const meter = currentMeter();
    if (predictor === 2) {
      for (const row of cutRows(chunks, decodedRow, Number.POSITIVE_INFINITY)) {
        meter.charge(PREDICTOR_ROW_BYTES);
        yield undoPredictor(row, settings, meter);
      }
      return;
    }
    // Each row is undone after the row above it, given as a first record tagged None (7.4.4.4, Table 8 and the PNG filter types), whose own row above is zeros, so that its bytes come back unchanged; the row above the first is zeros.
    const pair = new Uint8Array(decodedRow * 2 + 2);
    for (const row of cutRows(chunks, decodedRow + 1, Number.POSITIVE_INFINITY)) {
      meter.charge(PREDICTOR_ROW_BYTES);
      pair.set(row, decodedRow + 1);
      const decoded = undoPredictor(pair, settings, meter).subarray(decodedRow);
      pair.set(decoded, 1);
      yield decoded;
    }
  } finally {
    memory.release(held);
  }
};

// cutRows over an endless sequence ends when the data does, which is not damage for the stream itself.
const endless = function* (rows: Generator<Uint8Array>): Generator<Uint8Array> {
  try {
    yield* rows;
  } catch (error: unknown) {
    if (!(error instanceof ParseError && error.reason === 'image-truncated')) {
      throw error;
    }
  }
};

const jpegRows = (data: StreamBytes, filter: StreamFilter, document: DocumentInternals, options: SampleRowsOptions, deref: Deref): SampleRows => {
  const transform = integer(filter.parameters, COLOR_TRANSFORM, 'ColorTransform', -1, deref);
  if (transform !== -1 && transform !== 0 && transform !== 1) {
    throw new ParseError('the DCTDecode ColorTransform is not 0 or 1', 0, 'stream-filter');
  }
  // ISO 32000-1:2008, 7.4.8, Table 13: ColorTransform, which an Adobe marker in the data overrides.
  const limits = { maxDecodedBytes: document.maxDecodedBytes, maxCoefficientBytes: options.maxCoefficientBytes };
  const { width, height, cells } = options;
  const scaleOf: JpegScaleChooser = components => (cells === undefined ? 'full' : jpegScaleOf(width, height, cells, components));
  // Each row is taken as it is yielded and none is kept, so the decoded samples are not held and maxDecodedBytes does not bound them: the rows hold one MCU row, reserved below, beside the coefficients a progressive frame keeps, which maxCoefficientBytes bounds.
  const { jpeg, bandBytes, bandRows } =
    transform === 0 || transform === 1 ? decodeJpegRows(data, { ...limits, colorTransform: transform }, scaleOf) : decodeJpegRows(data, limits, scaleOf);
  if (jpeg.components !== options.channels) {
    throw new ParseError(
      `the JPEG has ${String(jpeg.components)} components where the image's colour space has ${String(options.channels)}`,
      0,
      'image-invalid',
    );
  }
  // A frame that keeps its coefficients is refused before its work is charged; decodeJpeg would refuse it as its rows start.
  if (jpeg.coefficientBytes > options.maxCoefficientBytes) {
    throw new ResourceLimitError('max-coefficient-bytes', `JPEG coefficients of ${String(jpeg.coefficientBytes)} bytes exceed maxCoefficientBytes`);
  }
  const meter = currentMeter();
  const rowSize = jpeg.width * jpeg.components;
  const { memory } = options;
  const rows = (function* (): Generator<Uint8Array> {
    // The row planes of one MCU row and the row being yielded are reserved while the rows are read; the caller returns the iterator when it is done, which releases them.
    memory.reserve(bandBytes);
    try {
      // A progressive frame, or one in several scans, decodes every scan into its coefficients before its first row, so that work is charged first: its coefficient bytes for each scan.
      meter.charge(jpeg.coefficientBytes * jpeg.scans);
      const decoded = jpeg.rows();
      for (let row = 0; row < jpeg.height; row++) {
        // Each MCU row is decoded whole before its first output row is yielded, so its rows' bytes are charged before it is decoded.
        if (row % bandRows === 0) {
          meter.charge(rowSize * Math.min(bandRows, jpeg.height - row));
        }
        const step = decoded.next();
        if (step.done === true) {
          return;
        }
        yield step.value;
      }
    } finally {
      memory.release(bandBytes);
    }
  })();
  return { kind: 'rows', width: jpeg.width, height: jpeg.height, channels: jpeg.components, bits: 8, rows };
};

/**
 * Decodes the rows of one sample stream as they are read, inside the running operation, charging first the stream's declared size to the image budget, once per operation, and its encoded bytes to the processed-bytes meter, which the stream decoding charges itself for the filters before DCTDecode:
 * - no filter: rows cut from the data;
 * - a lone FlateDecode, with or without a PNG or TIFF predictor (ISO 32000-1:2008, 7.4.4.4): inflated once as rows are read, each inflated chunk charged to the processed-bytes meter as it is made, and no row read past the last one asked for;
 * - DCTDecode, alone or after other filters, which are decoded whole first within the document's maxDecodedBytes, charged as the stream decoding charges, since the JPEG decoder reads its data whole: through decodeJpeg, at the scale jpegScaleOf picks for `cells` once its frame header is read, with DecodeParms ColorTransform, row by row, holding one MCU row, which is reserved against `memory`, and its coefficients, which `maxCoefficientBytes` bounds, with no bound on its samples, which are not held; each MCU row's output rows are charged before it is decoded, and a frame that keeps its coefficients is charged its coefficient bytes for each scan before its first row;
 * - any other chain of the stream filters: decoded as chunks by streamedChunks as rows are read, each filter's output charged to the processed-bytes meter as it is made, its stages' buffers reserved against `memory`, and no row read past the last one asked for, with no bound on its decoded size, which is not held; more than MAX_FILTER_STAGES filters that decode throw ResourceLimitError `render-filter-stages` at the first row;
 * - JPXDecode, JBIG2Decode, CCITTFaxDecode or a filter this library does not implement: `undecodable`.
 * Data that ends before the declared rows throws ParseError `image-truncated` at the first row missing; a decoder's own errors and limits propagate.
 */
export const openSampleRows = (document: DocumentInternals, stream: SampleStream, options: SampleRowsOptions): SampleRows => {
  const { filters } = stream;
  const deref: Deref = value => (value?.kind === 'reference' ? document.objects.deref(value) : value);
  const undecodable = undecodableFilter(filters.map(({ name }) => name));
  if (undecodable !== undefined) {
    return { kind: 'undecodable', filter: undecodable };
  }
  const dct = filters.findIndex(({ name }) => name === 'DCTDecode');
  if (dct >= 0) {
    const filter = filters[dct];
    if (dct !== filters.length - 1 || filter === undefined) {
      return { kind: 'undecodable', filter: 'DCTDecode' };
    }
    const meter = currentMeter();
    if (dct === 0) {
      chargeImageRead({ image: stream.key, declared: options.declared, encoded: stream.data });
      return jpegRows(stream.data, filter, document, options, deref);
    }
    // The stream decoding charges the encoded bytes and each filter's output, so only the declared size is charged here.
    chargeImage(stream.key, options.declared);
    const { data } = decodeOwnedStream(
      { kind: 'stream', dictionary: stream.dictionary, data: stream.data },
      { maxDecodedBytes: document.maxDecodedBytes, meter, warn: () => undefined, deref },
      true,
      undefined,
    );
    return jpegRows(data, filter, document, options, deref);
  }
  const { width, height, channels, bits } = options;
  const size = rowBytes(width, channels, bits);
  const shape = { kind: 'rows', width, height, channels, bits } as const;
  const [first] = filters;
  if (filters.length <= 1 && (first === undefined || first.name === 'FlateDecode')) {
    chargeImageRead({ image: stream.key, declared: options.declared, encoded: stream.data });
  }
  if (filters.length === 1 && first?.name === 'FlateDecode') {
    const chunks = inflateStreamChunksOnce(stream.data, { maxOutputBytes: Number.MAX_SAFE_INTEGER, meter: currentMeter() });
    return { ...shape, rows: cutRows(endless(unpredicted(chunks, first.parameters, options.memory, deref)), size, height) };
  }
  if (filters.length === 0) {
    return { ...shape, rows: cutRows(imageByteRows(stream.data, size), size, height) };
  }
  chargeImageRead({ image: stream.key, declared: options.declared, encoded: stream.data });
  const chunks = streamedChunks(stream.data, filters, {
    meter: currentMeter(),
    memory: options.memory,
    deref,
    // FlateDecode trailer warnings leave the decoded rows usable, and the lone FlateDecode path and the filters before DCTDecode report none either.
    warn: () => undefined,
  });
  return { ...shape, rows: cutRows(chunks, size, height) };
};
