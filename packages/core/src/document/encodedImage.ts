import type { WorkMeter } from '../error/workBudget.ts';
import type { PredictorParameters } from '../filter/predictor.ts';
import type { DecodeJpegOptions } from '../jpeg/decodeJpeg.ts';
import type { ImageSamples, PreparedImage } from './image.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { undoPredictor } from '../filter/predictor.ts';
import { InflateOutput, inflateZlibInto } from '../flate/inflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';

import { createPreparedImage, encodeImage } from './image.ts';
import { defaultMaxProcessedBytes } from './operation.ts';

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

/** Raw samples or encoded image bytes. Encoded data is validated and copied during preparation; callers may change or release either input after the call returns. */
export type ImageInput =
  | ImageSamples
  | {
      samples?: never;
      /** A zlib stream whose decoded samples fill the declared image exactly. */
      data: Uint8Array;
      filter: 'FlateDecode';
      decodeParms?: ImageDecodeParms;
    }
  | {
      samples?: never;
      /** An 8-bit sequential or progressive JPEG with matching frame dimensions and components. Its scans are decoded once for validation unless validateJpeg is false. */
      data: Uint8Array;
      filter: 'DCTDecode';
      decodeParms?: never;
    };

/** Limits for validating encoded input in prepareImage; raw sample compression is unaffected. Byte limits must be non-negative safe integers; JPEG row, coefficient, scan and step limits must be positive safe integers. */
export interface PrepareImageLimits extends Pick<DecodeJpegOptions, 'maxRowBytes' | 'maxCoefficientBytes' | 'maxScans' | 'maxDecodeSteps'> {
  /** Decode JPEG scans once to check entropy data, true by default. Set false only for trusted JPEGs; malformed entropy data can produce an unreadable PDF. Headers are always checked. */
  readonly validateJpeg?: boolean;
  /** Maximum decoded bytes per image or mask, 16 MiB by default. Larger images throw ResourceLimitError with reason `max-decoded-bytes`. */
  readonly maxDecodedBytes?: number;
  /** Maximum encoded bytes read plus inflated, predictor and JPEG validation output bytes across image and mask, 1 GiB by default. Exceeding it throws ResourceLimitError with reason `max-processed-bytes`. */
  readonly maxProcessedBytes?: number;
}

/** Pixel dimensions and raw or encoded image input, prepared independently of a document's colour spaces. */
export type PrepareImageOptions = ImageInput &
  ImageLayout & {
    /** Optional 8-bit gray alpha image with independent dimensions (ISO 32000-1:2008, 11.6.5.3). */
    softMask?: ImageInput & { width: number; height: number };
  };

/** Encoded bytes and the PDF entries that describe their decoding. */
export interface ImageEncoding {
  readonly data: Uint8Array;
  readonly filter: 'FlateDecode' | 'DCTDecode';
  readonly decodeParms?: PredictorParameters;
  readonly invertedCmyk?: boolean;
}

/** The declared sample layout of an image or soft mask. */
export interface ImageLayout {
  /** Image width in pixels. */
  readonly width: number;
  /** Image height in pixels. */
  readonly height: number;
  /** Components per pixel: 1 for gray or Separation, 3 for RGB, 4 for CMYK. Stencils require 1. */
  readonly components: 1 | 3 | 4;
  /** Ordinary images use 8-bit components; stencils use packed 1-bit rows. */
  readonly bitsPerComponent: 1 | 8;
}

/** The size cap and processed-bytes meter shared by image and mask validation. */
interface ImageDecodeContext {
  readonly maxDecodedBytes: number;
  readonly meter: WorkMeter;
  readonly limits: PrepareImageLimits;
}

const imageLimit = (value: number | undefined, fallback: number): number => {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('image limits must be non-negative safe integers', 'invalid-image-options');
  }
  return limit;
};

const lengthMismatch = (): InvalidArgumentError => new InvalidArgumentError('decoded image length does not match its row layout', 'image-data-length');

const flateEncoding = (data: Uint8Array, input: ImageInput, layout: ImageLayout, context: ImageDecodeContext): ImageEncoding => {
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

const validateEncodedImage = (input: ImageInput, layout: ImageLayout, context: ImageDecodeContext): ImageEncoding => {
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
    const options = { ...context.limits, maxDecodedBytes: context.maxDecodedBytes, scale: 'eighth' } as const;
    let jpeg = decodeJpeg(data, options);
    if (
      layout.bitsPerComponent !== 8 ||
      jpeg.frameWidth !== layout.width ||
      jpeg.frameHeight !== layout.height ||
      jpeg.frameComponents.length !== layout.components
    ) {
      throw new InvalidArgumentError('JPEG frame does not match the declared image layout', 'image-jpeg-layout');
    }
    if (jpeg.hasDnl) {
      throw new InvalidArgumentError('JPEG DNL is not supported for PDF pass-through', 'image-jpeg-dnl');
    }
    if (jpeg.byteLength !== data.length) {
      throw new InvalidArgumentError('JPEG has bytes after its end-of-image marker', 'image-jpeg-trailing-data');
    }
    if (
      jpeg.adobeColorTransform === undefined &&
      jpeg.frameComponents.length === 3 &&
      jpeg.frameComponents.every((component, index) => component.id === [82, 71, 66][index])
    ) {
      throw new InvalidArgumentError('RGB component labels without Adobe APP14 have an ambiguous colour transform', 'image-jpeg-color-transform');
    }
    if (context.limits.validateJpeg !== false) {
      // Sequential scans check every entropy code at eighth scale; progressive AC codes require full scale.
      if (jpeg.progressive) {
        jpeg = decodeJpeg(data, { ...options, scale: 'full' });
      }
      for (const row of jpeg.rows()) {
        context.meter.charge(row.length);
      }
    }
    return { data, filter: 'DCTDecode', invertedCmyk: jpeg.invertedCmyk };
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      throw new InvalidArgumentError('encoded image data is malformed or uses an unsupported encoding', 'invalid-image-data');
    }
    throw error;
  }
};

/** Validates and prepares an image and optional soft mask once. Raw samples are Flate-compressed; Flate and JPEG input is copied unchanged after bounded validation. JPEG scans are decoded at eighth scale for sequential frames and full scale for progressive frames unless validateJpeg is false. The frozen handle retains only encoded bytes for document.image({ source, colorSpace }). */
export const prepareImage = (options: PrepareImageOptions, limits: PrepareImageLimits = {}): PreparedImage => {
  if (limits.validateJpeg !== undefined && typeof limits.validateJpeg !== 'boolean') {
    throw new InvalidArgumentError('validateJpeg must be boolean', 'invalid-image-options');
  }
  const context: ImageDecodeContext = {
    maxDecodedBytes: imageLimit(limits.maxDecodedBytes, 16 * 1024 * 1024),
    meter: processedBytesBudget(imageLimit(limits.maxProcessedBytes, defaultMaxProcessedBytes(0))),
    limits,
  };
  return createPreparedImage(encodeImage(options, (input, layout) => validateEncodedImage(input, layout, context)));
};
