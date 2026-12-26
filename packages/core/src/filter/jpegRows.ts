import type { WorkMeter } from '../error/workBudget.ts';
import type { JpegScaleChooser, RowByRowJpeg } from '../jpeg/decodeJpeg.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ChunkMemory } from './streamedChunks.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodeJpegRows, decodeViewRows } from '../jpeg/decodeJpeg.ts';
import { numberOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { SpanView } from '../object/spanView.ts';
import { isSourceStreamBytes, memoryStreamBytes } from '../object/streamBytes.ts';

const COLOR_TRANSFORM = pdfName('ColorTransform').bytes;

type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

/** The DecodeParms ColorTransform of a DCTDecode filter, 0 or 1, or undefined when absent or null; any other value throws ParseError `stream-filter`. */
export const readColorTransform = (parameters: PdfDictionaryEntries | undefined, deref: Deref): 0 | 1 | undefined => {
  const value = deref(parameters?.get(COLOR_TRANSFORM));
  if (value === undefined || value.kind === 'null') {
    return undefined;
  }
  const number = numberOf(value);
  if (number === undefined || !Number.isSafeInteger(number)) {
    throw new ParseError('the decode parameter ColorTransform is not an integer', 0, 'stream-filter');
  }
  if (number !== 0 && number !== 1) {
    throw new ParseError('the DCTDecode ColorTransform is not 0 or 1', 0, 'stream-filter');
  }
  return number;
};

/** How a JPEG's rows are opened: the DecodeParms ColorTransform, the decoder's limits, `maxScans` undefined for the decoder's default, the components the image's colour space has, and the chooser of its scale, or undefined for full scale. */
export interface JpegRowsOptions {
  readonly colorTransform: 0 | 1 | undefined;
  readonly maxDecodedBytes: number;
  readonly maxCoefficientBytes: number;
  readonly maxScans: number | undefined;
  readonly channels: number;
  readonly scaleOf: JpegScaleChooser | undefined;
}

/** Refuses a JPEG whose rows keep `bytes` of coefficients, more than `maxCoefficientBytes`, before any row is decoded. */
export const checkCoefficientBytes = (bytes: number, maxCoefficientBytes: number): void => {
  if (bytes > maxCoefficientBytes) {
    throw new ResourceLimitError('max-coefficient-bytes', `JPEG coefficients of ${String(bytes)} bytes exceed maxCoefficientBytes`);
  }
};

/**
 * Reads the headers of the JPEG `encoded` holds, through decodeJpegRows, checking its components against the colour space's, its coefficient bytes against `maxCoefficientBytes` and its scans against `maxScans` before any row is decoded.
 * Data still in a source read in pages across pages is read a page at a time as the decoder reaches it, keeping the two pages read last, so no page after the one that holds the EOI marker is read (ITU-T T.81 (1992), B.2.1); the rows read the scans again from the first one's start, reading again the pages it no longer keeps. Data within one page is read whole, as the view a segment gives.
 */
export const openJpegRows = (encoded: StreamBytes, options: JpegRowsOptions): RowByRowJpeg => {
  // ISO 32000-1:2008, 7.4.8, Table 13: ColorTransform, which an Adobe marker in the data overrides.
  const limits = {
    maxDecodedBytes: options.maxDecodedBytes,
    maxCoefficientBytes: options.maxCoefficientBytes,
    ...(options.maxScans === undefined ? null : { maxScans: options.maxScans }),
  };
  const decodeOptions = options.colorTransform === undefined ? limits : { ...limits, colorTransform: options.colorTransform };
  const opened =
    isSourceStreamBytes(encoded) && encoded.spanCount > 1
      ? decodeViewRows(new SpanView(encoded.pagedLayout()), decodeOptions, options.scaleOf)
      : decodeJpegRows(memoryStreamBytes(encoded), decodeOptions, options.scaleOf);
  const { jpeg } = opened;
  if (jpeg.components !== options.channels) {
    throw new ParseError(
      `the JPEG has ${String(jpeg.components)} components where the image's colour space has ${String(options.channels)}`,
      0,
      'image-invalid',
    );
  }
  // A frame that keeps its coefficients is refused before its work is charged; decodeJpeg would refuse it as its rows start.
  checkCoefficientBytes(jpeg.coefficientBytes, options.maxCoefficientBytes);
  return opened;
};

/**
 * The rows of a JPEG openJpegRows read, top first, each a fresh array of its width times its components bytes.
 * Each row is taken as it is yielded and none is kept, so the decoded samples are not held and maxDecodedBytes does not bound them: the rows hold one MCU row, `bandBytes`, reserved against `memory` until the generator ends or is returned, beside the coefficients a progressive frame keeps, which maxCoefficientBytes bounds. A frame that keeps its coefficients charges `meter` its coefficient bytes for each scan before its first row, and each MCU row's output rows are charged before it is decoded.
 */
export const jpegRows = function* (opened: RowByRowJpeg, meter: WorkMeter, memory: ChunkMemory): Generator<Uint8Array<ArrayBuffer>> {
  const { jpeg, bandBytes, bandRows } = opened;
  const rowSize = jpeg.width * jpeg.components;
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
};
