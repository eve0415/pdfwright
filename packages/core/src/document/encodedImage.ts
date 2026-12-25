import type { WorkMeter } from '../error/workBudget.ts';
import type { PredictorParameters } from '../filter/predictor.ts';
import type { DecodeJpegOptions } from '../jpeg/decodeJpeg.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ImageLayout, ImagePreparation, ImageSamples, PreparedImage } from './image.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { undoPredictor } from '../filter/predictor.ts';
import { InflateOutput, inflateZlibInto } from '../flate/inflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { defaultMaxProcessedBytes } from '../operation/operation.ts';

import { createPreparedImage, encodeImage } from './image.ts';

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

/** Raw samples or encoded bytes for the soft mask of an encoded image, the filter naming the encoding. Encoded data is validated and copied during preparation; callers may change or release either input after the call returns. */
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

/** Limits for validating encoded input in prepareFlateImage and prepareJpegImage; raw sample compression is unaffected. Byte limits must be non-negative safe integers; JPEG row, coefficient, scan and step limits must be positive safe integers. Every limit is checked whatever the input, and an invalid one throws InvalidArgumentError with reason `invalid-image-options`. An absent or null field takes its default, as in `LoadOptions`. */
export interface PrepareImageLimits extends Pick<DecodeJpegOptions, 'maxRowBytes' | 'maxCoefficientBytes' | 'maxScans' | 'maxDecodeSteps'> {
  /** Decode JPEG scans once to check entropy data, true by default. Set false only for trusted JPEGs; malformed entropy data can produce an unreadable PDF. Headers are always checked. */
  readonly validateJpeg?: boolean;
  /** Maximum decoded bytes per image or mask, 16 MiB by default. Larger images throw ResourceLimitError with reason `max-decoded-bytes`. */
  readonly maxDecodedBytes?: number;
  /** Maximum encoded bytes read plus inflated, predictor and JPEG validation output bytes across image and mask, 1 GiB by default. Exceeding it throws ResourceLimitError with reason `max-processed-bytes`. */
  readonly maxProcessedBytes?: number;
}

/** Pixel dimensions and a zlib stream, prepared independently of a document's colour spaces. */
export type PrepareFlateImageOptions = ImageLayout & {
  /** A zlib stream whose decoded samples fill the declared image exactly. */
  data: Uint8Array;
  decodeParms?: ImageDecodeParms;
  samples?: never;
  filter?: never;
  alpha?: never;
  /** Optional 8-bit gray alpha image with independent dimensions, as raw samples, Flate or JPEG (ISO 32000-1:2008, 11.6.5.3). */
  softMask?: ImageInput & { width: number; height: number };
};

/** Pixel dimensions and a JPEG, prepared independently of a document's colour spaces. */
export type PrepareJpegImageOptions = Omit<ImageLayout, 'bitsPerComponent'> & {
  /** JPEG images have 8-bit components; a stencil cannot be a JPEG. */
  bitsPerComponent: 8;
  /** An 8-bit sequential or progressive JPEG with matching frame dimensions and components. Its scans are decoded once for validation unless validateJpeg is false. */
  data: Uint8Array;
  samples?: never;
  filter?: never;
  decodeParms?: never;
  alpha?: never;
  /** Optional 8-bit gray alpha image with independent dimensions, as raw samples, Flate or JPEG (ISO 32000-1:2008, 11.6.5.3). */
  softMask?: ImageInput & { width: number; height: number };
};

/** Encoded bytes and the PDF entries that describe their decoding. */
export interface ImageEncoding {
  readonly data: StreamBytes;
  readonly filter: 'FlateDecode' | 'DCTDecode';
  readonly decodeParms?: PredictorParameters;
  /** Whether every component's samples are inverted, 0 meaning 1, which the image dictionary undoes with Decode [1 0] for each component. */
  readonly inverted?: boolean;
  readonly progressive?: boolean;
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

// The JPEG decoder's limits are checked here for every input, so that an invalid one is refused with this function's reason even when no JPEG is validated; null takes the default, as it does in the decoder.
const checkJpegLimits = (limits: PrepareImageLimits): void => {
  for (const given of [limits.maxRowBytes, limits.maxCoefficientBytes, limits.maxScans, limits.maxDecodeSteps]) {
    const limit = given ?? undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw new InvalidArgumentError('JPEG validation limits must be positive safe integers', 'invalid-image-options');
    }
  }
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
    // The stream is copied into the PDF unchanged, so it is held to the Huffman trees zlib's inflate accepts, which many PDF readers use.
    inflated = inflateZlibInto(data, output, 'zlib');
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      throw lengthMismatch();
    }
    throw error;
  } finally {
    context.meter.charge(output.uncharged);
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
  const data = allocateBytes(bytes.length, 'a copy of encoded image data');
  data.set(bytes);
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
    // ITU-T T.81 (1992), B.2.2 and B.2.5 allow 65,535 lines and samples per line, but libjpeg refuses either dimension above its JPEG_MAX_DIMENSION of 65,500. The height is the one DNL resolves.
    if (jpeg.frameWidth > 65_500 || jpeg.frameHeight > 65_500) {
      throw new InvalidArgumentError('JPEG frame is wider or taller than 65,500 pixels', 'image-jpeg-dimensions');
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
    // libjpeg reads the Adobe APP14 transform of a four-component frame as 0, CMYK, or 2, YCCK, and warns on any other; the decoder accepts 1 there and refuses values above 2.
    if (jpeg.frameComponents.length === 4 && jpeg.adobeColorTransform === 1) {
      throw new InvalidArgumentError('Adobe APP14 transform 1 is not defined for four components', 'image-jpeg-color-transform');
    }
    // JFIF 1.02, the APP0 marker: the version's most significant byte is the major revision, 1 for JFIF 1.02; libjpeg warns on any other major revision.
    if (jpeg.unexpectedJfifMajorVersion !== undefined) {
      throw new InvalidArgumentError('JFIF segment has a major version other than 1', 'image-jpeg-jfif-version');
    }
    // ITU-T T.81 (1992), A.1.1 allows any sampling factors from 1 to 4, but libjpeg upsamples a component only by a whole ratio of the largest factor in each direction.
    const maxHorizontal = Math.max(...jpeg.frameComponents.map(component => component.horizontal));
    const maxVertical = Math.max(...jpeg.frameComponents.map(component => component.vertical));
    if (jpeg.frameComponents.some(component => maxHorizontal % component.horizontal !== 0 || maxVertical % component.vertical !== 0)) {
      throw new InvalidArgumentError('JPEG sampling factors do not divide the largest factor', 'image-jpeg-sampling');
    }
    if (context.limits.validateJpeg !== false) {
      // Sequential scans check every entropy code at eighth scale; progressive AC codes require full scale.
      if (jpeg.progressive) {
        jpeg = decodeJpeg(data, { ...options, scale: 'full' });
      }
      // The headers give the rows' size at the validation scale, so output past the budget left is refused before any scan is decoded or coefficient buffer allocated.
      if (jpeg.width * jpeg.height * jpeg.components > context.meter.remaining) {
        context.meter.refuse();
      }
      for (const row of jpeg.rows()) {
        context.meter.charge(row.length);
      }
    }
    return { data, filter: 'DCTDecode', inverted: jpeg.invertedCmyk, progressive: jpeg.progressive };
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      throw new InvalidArgumentError('encoded image data is malformed or uses an unsupported encoding', 'invalid-image-data');
    }
    throw error;
  }
};

const prepareEncodedImage = (options: ImagePreparation, limits: PrepareImageLimits): PreparedImage => {
  // Null takes the default for every field, as LoadOptions and the decoder's limits read it.
  const validateJpeg = limits.validateJpeg ?? undefined;
  if (validateJpeg !== undefined && typeof validateJpeg !== 'boolean') {
    throw new InvalidArgumentError('validateJpeg must be boolean', 'invalid-image-options');
  }
  checkJpegLimits(limits);
  const context: ImageDecodeContext = {
    maxDecodedBytes: imageLimit(limits.maxDecodedBytes, 16 * 1024 * 1024),
    meter: processedBytesBudget(imageLimit(limits.maxProcessedBytes, defaultMaxProcessedBytes(0))),
    limits,
  };
  return createPreparedImage(encodeImage(options, (input, layout) => validateEncodedImage(input, layout, context)));
};

const checkEncodedFields = (options: PrepareFlateImageOptions | PrepareJpegImageOptions): void => {
  if ('filter' in options) {
    throw new InvalidArgumentError('the preparation function names the image filter', 'invalid-image-options');
  }
};

/** Validates a zlib-encoded image and optional soft mask under the limits and prepares them once. The zlib stream is inflated once to check its wrapper, checksum, predictor and length, then copied unchanged. The frozen handle retains only encoded bytes for document.image({ source, colorSpace }). */
export const prepareFlateImage = (options: PrepareFlateImageOptions, limits: PrepareImageLimits = {}): PreparedImage => {
  checkEncodedFields(options);
  return prepareEncodedImage({ ...options, filter: 'FlateDecode' }, limits);
};

/** Validates a JPEG image and optional soft mask under the limits and prepares them once. JPEG scans are decoded at eighth scale for sequential frames and full scale for progressive frames unless validateJpeg is false, then the JPEG is copied unchanged. The frozen handle retains only encoded bytes for document.image({ source, colorSpace }). */
export const prepareJpegImage = (options: PrepareJpegImageOptions, limits: PrepareImageLimits = {}): PreparedImage => {
  checkEncodedFields(options);
  return prepareEncodedImage({ ...options, filter: 'DCTDecode' }, limits);
};
