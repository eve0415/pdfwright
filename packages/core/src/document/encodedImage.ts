import type { WorkMeter } from '../error/workBudget.ts';
import type { PredictorParameters } from '../filter/predictor.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { undoPredictor } from '../filter/predictor.ts';
import { InflateOutput, inflateZlibInto } from '../flate/inflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';

/** Flate predictor parameters with PDF defaults: predictor 1, colors 1, bitsPerComponent 8 and columns 1 (ISO 32000-1:2008, 7.4.4, Tables 8 and 10). A predictor other than 1 must match the image's row layout. */
export interface ImageDecodeParms {
  /** 1 for no prediction, 2 for TIFF horizontal differences, or 10 to 15 for PNG prediction with a tag before every row. */
  readonly predictor?: number;
  /** Components per pixel in each predicted row. */
  readonly colors?: number;
  /** Bits per component in each predicted row. */
  readonly bitsPerComponent?: number;
  /** Pixels per predicted row. */
  readonly columns?: number;
}

/** Raw samples or encoded image bytes. Encoded data is validated and copied at registration; callers may change or release either input after the call returns. */
export type ImageData =
  | {
      /** Interleaved 8-bit samples or packed 1-bit stencil rows. */
      samples: Uint8Array | Uint8ClampedArray;
      data?: never;
      filter?: never;
      decodeParms?: never;
    }
  | {
      samples?: never;
      /** A zlib stream whose decoded samples fill the declared image exactly. */
      data: Uint8Array;
      filter: 'FlateDecode';
      decodeParms?: ImageDecodeParms;
    }
  | {
      samples?: never;
      /** An 8-bit sequential or progressive JPEG with matching frame dimensions and components. Its headers are checked without decoding its samples. */
      data: Uint8Array;
      filter: 'DCTDecode';
      decodeParms?: never;
    };

/** Limits for validating encoded input in prepareImage; raw sample compression is unaffected. Limits must be non-negative safe integers. */
export interface PrepareImageLimits {
  /** Maximum decoded bytes per image or mask, 16 MiB by default. Larger images throw ResourceLimitError with reason `max-decoded-bytes`. */
  readonly maxDecodedBytes?: number;
  /** Maximum encoded bytes read plus inflated and predictor output bytes across image and mask, 1 GiB by default. Exceeding it throws ResourceLimitError with reason `max-processed-bytes`. */
  readonly maxProcessedBytes?: number;
}

/** Encoded bytes and the PDF entries that describe their decoding. */
export interface ImageEncoding {
  readonly data: Uint8Array;
  readonly filter: 'FlateDecode' | 'DCTDecode';
  readonly decodeParms?: PredictorParameters;
  readonly invertedCmyk?: boolean;
}

/** The declared sample layout of an image or soft mask. */
export interface ImageLayout {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 3 | 4;
  readonly bitsPerComponent: 1 | 8;
}

/** The size cap and processed-bytes meter shared by image and mask validation. */
export interface ImageDecodeContext {
  readonly maxDecodedBytes: number;
  readonly meter: WorkMeter;
}

export const imageLimit = (value: number | undefined, fallback: number): number => {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('image limits must be non-negative safe integers', 'invalid-image-options');
  }
  return limit;
};

export const checkImageDataOptions = (input: ImageData): void => {
  if ('samples' in input) {
    if ('data' in input || 'filter' in input || 'decodeParms' in input) {
      throw new InvalidArgumentError('image samples cannot be combined with encoded data fields', 'invalid-image-options');
    }
  } else {
    const filter: unknown = input.filter;
    if ((filter !== 'FlateDecode' && filter !== 'DCTDecode') || (filter === 'DCTDecode' && 'decodeParms' in input)) {
      throw new InvalidArgumentError('encoded images require FlateDecode or DCTDecode and matching parameters', 'invalid-image-options');
    }
  }
};

const lengthMismatch = (): InvalidArgumentError => new InvalidArgumentError('decoded image length does not match its row layout', 'image-data-length');

const flateEncoding = (data: Uint8Array, input: ImageData, layout: ImageLayout, context: ImageDecodeContext): ImageEncoding => {
  const { width, height, components, bitsPerComponent } = layout;
  const supplied: unknown = input.decodeParms;
  if (supplied !== undefined && (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied))) {
    throw new InvalidArgumentError('image decode parameters must be an object', 'invalid-image-data');
  }
  const parameters: PredictorParameters = {
    predictor: input.decodeParms?.predictor ?? 1,
    colors: input.decodeParms?.colors ?? 1,
    bitsPerComponent: input.decodeParms?.bitsPerComponent ?? 8,
    columns: input.decodeParms?.columns ?? 1,
  };
  // ISO 32000-1:2008, 7.4.4.4 and 8.9.3: predictors operate on the image's byte-aligned rows; PNG adds one tag per row.
  if (
    !Number.isSafeInteger(parameters.colors) ||
    parameters.colors < 1 ||
    !Number.isSafeInteger(parameters.columns) ||
    parameters.columns < 1 ||
    ![1, 2, 4, 8, 16].includes(parameters.bitsPerComponent)
  ) {
    throw new InvalidArgumentError('invalid image predictor parameters', 'invalid-image-data');
  }
  // ISO 32000-1:2008, 7.4.4.4, Table 10 defines only these predictor values.
  if (![1, 2, 10, 11, 12, 13, 14, 15].includes(parameters.predictor)) {
    throw new InvalidArgumentError('undefined image predictor', 'invalid-image-data');
  }
  if (parameters.predictor !== 1 && (parameters.columns !== width || parameters.colors !== components || parameters.bitsPerComponent !== bitsPerComponent)) {
    throw new InvalidArgumentError('predictor parameters do not match the image row layout', 'image-predictor-layout');
  }
  const expected = Math.ceil((width * components * bitsPerComponent) / 8) * height;
  const predictedLength = expected + (parameters.predictor >= 10 ? height : 0);
  const output = new InflateOutput(predictedLength, context.meter);
  let inflated: ReturnType<typeof inflateZlibInto>;
  try {
    inflated = inflateZlibInto(data, output);
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      throw lengthMismatch();
    }
    throw error;
  } finally {
    context.meter.charge(output.length);
  }
  if (inflated.warnings.length > 0) {
    throw new InvalidArgumentError('image zlib wrapper is incomplete, damaged or has trailing data', 'invalid-image-data');
  }
  if (inflated.data.length !== predictedLength) {
    throw lengthMismatch();
  }
  if (undoPredictor(inflated.data, parameters, context.meter).length !== expected) {
    throw lengthMismatch();
  }
  return input.decodeParms === undefined ? { data, filter: 'FlateDecode' } : { data, filter: 'FlateDecode', decodeParms: parameters };
};

export const validateEncodedImage = (input: ImageData, layout: ImageLayout, context: ImageDecodeContext): ImageEncoding => {
  if (!isUint8Array(input.data)) {
    throw new InvalidArgumentError('encoded image data must be a Uint8Array', 'invalid-stream-data');
  }
  const expected = Math.ceil((layout.width * layout.components * layout.bitsPerComponent) / 8) * layout.height;
  if (expected > context.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'decoded image exceeds maxDecodedBytes');
  }
  const bytes = borrowBytes(input.data);
  context.meter.charge(bytes.length);
  const data = new Uint8Array(bytes);
  try {
    if (input.filter === 'FlateDecode') {
      return flateEncoding(data, input, layout, context);
    }
    // ISO 32000-1:2008, 7.4.8 and 8.9.5.1: DCTDecode permits sequential and progressive JPEG; the frame must match the image dictionary.
    const jpeg = decodeJpeg(data, { maxDecodedBytes: context.maxDecodedBytes });
    if (
      layout.bitsPerComponent !== 8 ||
      jpeg.frameWidth !== layout.width ||
      jpeg.frameHeight !== layout.height ||
      jpeg.frameComponents.length !== layout.components
    ) {
      throw new InvalidArgumentError('JPEG frame does not match the declared image layout', 'image-jpeg-layout');
    }
    return { data, filter: 'DCTDecode', invertedCmyk: jpeg.invertedCmyk };
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      throw new InvalidArgumentError('encoded image data is malformed or uses an unsupported encoding', 'invalid-image-data');
    }
    throw error;
  }
};

export const imageDecodeParmsObject = (parameters: PredictorParameters): PdfDirectObject =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Predictor').bytes, pdfInteger(parameters.predictor)],
      [pdfName('Colors').bytes, pdfInteger(parameters.colors)],
      [pdfName('BitsPerComponent').bytes, pdfInteger(parameters.bitsPerComponent)],
      [pdfName('Columns').bytes, pdfInteger(parameters.columns)],
    ]),
  );
