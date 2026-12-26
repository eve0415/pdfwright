import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { StreamProducer } from '../../document/editedObjects.ts';
import type { StreamFilter } from '../../filter/decodeStream.ts';
import type { Deref } from '../../filter/filterPlan.ts';
import type { GeneratedData } from '../../filter/streamedChunks.ts';
import type { JpegScale, JpegScaleChooser, RowByRowJpeg } from '../../jpeg/decodeJpeg.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { SampleStream } from './imageDescription.ts';

import { chargeImageRead } from '../../colorConvert/drainRows.ts';
import { imageByteRows } from '../../colorConvert/imageRows.ts';
import { allocateBytes } from '../../error/allocation.ts';
import { ParseError } from '../../error/parseError.ts';
import { untilTruncated } from '../../error/truncatedInput.ts';
import { decodeOwnedStream } from '../../filter/decodeStream.ts';
import { checkCoefficientBytes, jpegRows, openJpegRows, readColorTransform } from '../../filter/jpegRows.ts';
import { streamedChunks } from '../../filter/streamedChunks.ts';
import { inflateStreamChunksOnce } from '../../flate/inflate.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { chargeImage, currentMeter } from '../../operation/operation.ts';
import { rowBytes } from '../../resample/samples.ts';

const PREDICTOR = pdfName('Predictor').bytes;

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

/** What decoding a sample stream gives: its rows, top first, each `rowBytes(width, channels, bits)` bytes of packed samples valid until the next step, or the filter that cannot be decoded. */
export type SampleRows =
  | {
      readonly kind: 'rows';
      readonly width: number;
      readonly height: number;
      readonly channels: number;
      readonly bits: number;
      readonly rows: Iterator<Uint8Array, unknown>;
      /** The JPEG the rows are decoded from, with the damage they passed over so far, or undefined for any other data. */
      readonly jpeg: RowByRowJpeg | undefined;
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

/** How one stream is decoded: its grid as the dictionary declares it, the coefficient bytes a JPEG it holds, or that its producer decodes, may keep, and the cells a JPEG is reduced onto, by which its scale is picked, or undefined to decode it at full scale. */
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
  /** Which predictor rows of a chain decoded as a stream are decoded: `within-image-row`, those no longer than the image row, a longer one throwing ResourceLimitError `predictor-row-bytes` before its data is read; `any`, every one. The filters before DCTDecode are decoded in either mode. */
  readonly predictorRows: 'within-image-row' | 'any';
}

const jpegRowsOf = (encoded: StreamBytes, filter: StreamFilter, options: SampleRowsOptions, deref: Deref): SampleRows => {
  const colorTransform = readColorTransform(filter.parameters, deref);
  const { width, height, cells } = options;
  const scaleOf: JpegScaleChooser = components => (cells === undefined ? 'full' : jpegScaleOf(width, height, cells, components));
  const opened = openJpegRows(encoded, {
    colorTransform,
    maxCoefficientBytes: options.maxCoefficientBytes,
    maxScans: undefined,
    channels: options.channels,
    scaleOf,
  });
  const { jpeg } = opened;
  return {
    kind: 'rows',
    width: jpeg.width,
    height: jpeg.height,
    channels: jpeg.components,
    bits: 8,
    rows: jpegRows(opened, currentMeter(), options.memory),
    jpeg: opened,
  };
};

// The renderer consumes a row before pulling the next, so whole rows can borrow a decoder chunk and all splits can share one buffer.
// Allocate it before the first pull so an impossible row size still fails before decoding. Source bytes that no filter decoded are copied before a mask can read from the document.
const sampleRows = function* (chunks: Iterable<Uint8Array>, size: number, count: number, borrow: boolean): Generator<Uint8Array> {
  const scratch = allocateBytes(size, 'an image row');
  let filled = 0;
  let made = 0;
  for (const chunk of chunks) {
    let at = 0;
    while (at < chunk.length) {
      if (borrow && filled === 0 && chunk.length - at >= size) {
        yield chunk.subarray(at, at + size);
        at += size;
      } else {
        const take = Math.min(size - filled, chunk.length - at);
        scratch.set(chunk.subarray(at, at + take), filled);
        at += take;
        filled += take;
        if (filled < size) {
          break;
        }
        yield scratch;
        filled = 0;
      }
      made++;
      if (made === count) {
        return;
      }
    }
  }
  throw new ParseError(`the data ends at row ${String(made)}`, made * size + filled, 'image-truncated');
};

// The most bytes of samples the DEFLATE encoder of a producer gathers before it encodes them, and what it holds for each of them: the byte itself, a match token of 4 bytes, and at most about a byte of output.
const PRODUCER_BLOCK_BYTES = 1_048_576;
const PRODUCER_BYTES_PER_SAMPLE_BYTE = 6;

// The encoded data of a stream a producer generates, made as it is read and never held whole. Each reading converts the source image again from its first row, where the producer charges the size of the images it reads to the image budget alone and once an operation, so that size is charged to the processed-bytes meter before each reading, and each chunk as encoded data is.
// What the producer's encoder holds for the `declared` bytes it encodes, and the row of blocks of the JPEG it decodes, are reserved against `memory` while the chunks are read; the coefficients that JPEG keeps are not, as `jpegRows` reserves none, and `openSampleRows` checks them against `maxCoefficientBytes` first.
const producedChunks = function* (produce: StreamProducer, declared: number, memory: RenderMemory): Generator<Uint8Array> {
  const meter = currentMeter();
  meter.charge((produce.images ?? []).reduce((bytes, image) => bytes + image.declared, 0));
  const held = Math.min(declared, PRODUCER_BLOCK_BYTES) * PRODUCER_BYTES_PER_SAMPLE_BYTE + (produce.jpeg?.bandBytes ?? 0);
  memory.reserve(held);
  try {
    for (const chunk of produce()) {
      meter.charge(chunk.byteLength);
      yield chunk;
    }
  } finally {
    memory.release(held);
  }
};

/**
 * Decodes the rows of one sample stream as they are read, inside the running operation, charging first the stream's declared size to the image budget, once per operation, and its encoded bytes to the processed-bytes meter, which the stream decoding charges itself for the filters before DCTDecode:
 * - no filter: rows cut from the data;
 * - a lone FlateDecode without a predictor: inflated once as rows are read, each inflated chunk charged to the processed-bytes meter as it is made, and no row read past the last one asked for;
 * - DCTDecode, alone or after other filters, which are decoded whole first within the document's maxDecodedBytes, charged as the stream decoding charges, since the JPEG decoder reads its data whole; data alone in a source read in pages across pages is read a page at a time instead, keeping the two pages read last and reading none after the one that holds the EOI marker, its scans read again from the first one's start for the rows, which reads again the pages from there to the last scan's end that it no longer keeps: through decodeJpeg, at the scale jpegScaleOf picks for `cells` once its frame header is read, with DecodeParms ColorTransform, row by row, holding one MCU row, which is reserved against `memory`, and its coefficients, which `maxCoefficientBytes` bounds, with no bound on its samples, which are not held; each MCU row's output rows are charged before it is decoded, and a frame that keeps its coefficients is charged its coefficient bytes for each scan before its first row;
 * - any other chain of the stream filters, a lone FlateDecode with a PNG or TIFF predictor (ISO 32000-1:2008, 7.4.4.4) among them: decoded as chunks by streamedChunks as rows are read, each filter's and predictor's output charged to the processed-bytes meter as it is made, its stages' buffers reserved against `memory`, and no row read past the last one asked for, with no bound on its decoded size, which is not held; more than MAX_FILTER_STAGES filters that decode throw ResourceLimitError `render-filter-stages` at the first row, and, unless `predictorRows` is `any`, a predictor row longer than the image row ResourceLimitError `predictor-row-bytes` before its stage reads its input;
 * - data a producer generates (SampleStream `produce`), which a colour conversion encodes with FlateDecode: decoded as chunks as it is generated, whatever its chain of stream filters, neither it nor its output held whole, charged and reserved as `producedChunks` says, the coefficients of a JPEG it converts bounded by `maxCoefficientBytes` before it starts;
 * - JPXDecode, JBIG2Decode, CCITTFaxDecode or a filter this library does not implement: `undecodable`.
 * Data that ends before the declared rows, encoded data that ends inside an element included except in the filters before DCTDecode, which are decoded whole, throws ParseError `image-truncated` at the length decoded; a decoder's other errors and limits propagate.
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
      return jpegRowsOf(stream.data, filter, options, deref);
    }
    // The stream decoding charges the encoded bytes and each filter's output, so only the declared size is charged here.
    chargeImage(stream.key, options.declared);
    const { data } = decodeOwnedStream(
      { kind: 'stream', dictionary: stream.dictionary, data: stream.data },
      { maxDecodedBytes: document.maxDecodedBytes, meter, warn: () => undefined, deref },
      true,
      undefined,
    );
    return jpegRowsOf(data, filter, options, deref);
  }
  const { width, height, channels, bits } = options;
  const size = rowBytes(width, channels, bits);
  const shape = { kind: 'rows', width, height, channels, bits, jpeg: undefined } as const;
  const decodedChunks = (data: StreamBytes | GeneratedData): Generator<Uint8Array> =>
    streamedChunks(data, filters, {
      meter: currentMeter(),
      memory: options.memory,
      deref,
      // FlateDecode trailer warnings leave the decoded rows usable, and the lone FlateDecode path and the filters before DCTDecode report none either.
      warn: () => undefined,
      // Nothing is read on after a filter ends, since no warning is reported.
      readOn: () => false,
      maxPredictorRowBytes: options.predictorRows === 'any' ? Number.POSITIVE_INFINITY : size,
    });
  const { produce } = stream;
  if (produce !== undefined) {
    chargeImage(stream.key, options.declared);
    checkCoefficientBytes(produce.jpeg?.coefficientBytes ?? 0, options.maxCoefficientBytes);
    return {
      ...shape,
      rows: sampleRows(untilTruncated(decodedChunks({ chunks: producedChunks(produce, options.declared, options.memory) })), size, height, true),
    };
  }
  chargeImageRead({ image: stream.key, declared: options.declared, encoded: stream.data });
  if (filters.length === 0) {
    return { ...shape, rows: sampleRows(imageByteRows(stream.data, size), size, height, false) };
  }
  const [first] = filters;
  if (filters.length === 1 && first?.name === 'FlateDecode') {
    // ISO 32000-1:2008, 7.4.4.3, Table 8: Predictor defaults to 1, no prediction, and 7.3.9: a null value is the same as omitting the entry. Only FlateDecode and LZWDecode read it, so no other chain resolves it.
    const predictor = deref(first.parameters?.get(PREDICTOR));
    if (predictor === undefined || predictor.kind === 'null' || (predictor.kind === 'integer' && predictor.value === 1)) {
      const chunks = inflateStreamChunksOnce(stream.data, { maxOutputBytes: Number.MAX_SAFE_INTEGER, meter: currentMeter() });
      return { ...shape, rows: sampleRows(untilTruncated(chunks), size, height, true) };
    }
  }
  // Encoded data that ends inside an element ends the rows as data that ends early does, as imageRows reads it.
  // An identity Crypt filter passes the source bytes on, so a chain of nothing else gives no chunk of its own (ISO 32000-1:2008, 7.4.10).
  const decoded = filters.some(({ name }) => name !== 'Crypt');
  return { ...shape, rows: sampleRows(untilTruncated(decodedChunks(stream.data)), size, height, decoded) };
};
