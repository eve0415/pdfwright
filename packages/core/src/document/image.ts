import type { PdfObject } from '../object/pdfObject.ts';
import type { ImageData, ImageDecodeContext, ImageEncoding, PrepareImageLimits } from './encodedImage.ts';
import type { Separation, SeparationRecord } from './separation.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';

import { checkImageDataOptions, imageDecodeParmsObject, imageLimit, validateEncodedImage } from './encodedImage.ts';
import { defaultMaxProcessedBytes, optionalCurrentMeter } from './operation.ts';
import { separationObject } from './separation.ts';

/** A device colour space or document-owned Separation for an image XObject under ISO 32000-1:2008, 8.9.5.1, Table 89. */
export type ImageColorSpace = 'DeviceRGB' | 'DeviceCMYK' | 'DeviceGray' | Separation;

/** Pixel dimensions with raw samples or validated Flate/JPEG bytes. Ordinary images use 8-bit components, stencils use packed 1-bit rows, and a gray soft mask may have its own dimensions (ISO 32000-1:2008, 8.9.5.1 and 11.6.5). Invalid raw layouts throw ValidationError; encoded mismatches throw InvalidArgumentError with an image-specific reason. */
export type ImageOptions = ImageData & {
  /** Direct registration may omit the prepared source or set it to undefined. */
  source?: undefined;
  /** Image width in pixels. */
  width: number;
  /** Image height in pixels. */
  height: number;
  /** Optional 8-bit gray alpha image, raw or encoded, with independent dimensions and no Matte (ISO 32000-1:2008, 11.6.5.3, Table 145). */
  softMask?: ImageData & { width: number; height: number };
} & (
    | {
        /** Eight-bit samples in a named colour space. Separation bytes are ink amounts, 255 meaning tint 1 (ISO 32000-1:2008, 8.6.6.4, NOTE 5). */ colorSpace: ImageColorSpace;
        bitsPerComponent: 8;
      }
    | {
        /** One-bit stencil painted with the current nonstroking colour. DCTDecode is not accepted for stencils. */ colorSpace: 'ImageMask';
        bitsPerComponent: 1;
      }
  );

/** An image XObject created by, and usable only in, the document that returned it. */
export interface PdfImage {
  readonly kind: 'PdfImage';
}

/** Pixel dimensions and raw or encoded image data to prepare once, independently of a document's colour spaces. Invalid raw layouts throw ValidationError; encoded mismatches throw InvalidArgumentError with an image-specific reason. */
export type PrepareImageOptions = ImageData &
  Pick<ImageOptions, 'width' | 'height' | 'softMask'> & {
    /** Components per pixel: 1 for gray or Separation, 3 for RGB, 4 for CMYK. Stencils require 1. */
    components: 1 | 3 | 4;
    /** Ordinary images use 8-bit components; stencils use packed 1-bit rows. */
    bitsPerComponent: 1 | 8;
  };

/** Encoded image and optional soft-mask bytes shared by every document that attaches this handle. Holds no raw samples or document-owned colour space. */
export interface PreparedImage {
  readonly kind: 'PreparedImage';
}

/** Attaches prepared samples to a document's colour space. Mismatched layouts, forged handles and foreign Separations throw ValidationError without a reason. Supplying raw image fields throws InvalidArgumentError with reason `invalid-image-options`. */
export interface ImageSourceOptions {
  /** Image prepared once with prepareImage; its dimensions, bit depth and soft mask are reused. */
  source: PreparedImage;
  /** Must match the prepared components: gray or Separation for 1, RGB for 3, CMYK for 4, or ImageMask for 1-bit samples. */
  colorSpace: ImageColorSpace | 'ImageMask';
  width?: never;
  height?: never;
  samples?: never;
  data?: never;
  filter?: never;
  decodeParms?: never;
  bitsPerComponent?: never;
  softMask?: never;
}

export interface SoftMaskRecord extends ImageEncoding {
  readonly width: number;
  readonly height: number;
}

export interface ImageRecord extends ImageEncoding {
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'DeviceRGB' | 'DeviceCMYK' | 'DeviceGray' | 'ImageMask' | SeparationRecord;
  readonly softMask: SoftMaskRecord | undefined;
}

interface PreparedImageRecord extends Omit<ImageRecord, 'colorSpace'> {
  readonly components: 1 | 3 | 4;
  readonly bitsPerComponent: 1 | 8;
}

const preparedImages = new WeakMap<PreparedImage, PreparedImageRecord>();

const validDimension = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

const validLayout = (components: number, bitsPerComponent: number): boolean =>
  (components === 1 || components === 3 || components === 4) && (bitsPerComponent === 8 || (bitsPerComponent === 1 && components === 1));

const checkedSamples = (samples: unknown, expected: number, lengthError: string): Uint8Array => {
  if (!isUint8Array(samples) && !isUint8ClampedArray(samples)) {
    throw new InvalidArgumentError('image and soft-mask samples must be a Uint8Array or Uint8ClampedArray', 'invalid-stream-data');
  }
  try {
    const bytes = borrowBytes(samples);
    if (bytes.length === expected) {
      return bytes;
    }
  } catch (error: unknown) {
    if (!(error instanceof InvalidArgumentError && error.reason === 'detached-input')) {
      throw error;
    }
  }
  throw new ValidationError(lengthError);
};

const encodeImage = (options: PrepareImageOptions, context: ImageDecodeContext): PreparedImageRecord => {
  const { width, height, components, bitsPerComponent, softMask } = options;
  if (!validDimension(width) || !validDimension(height)) {
    throw new ValidationError('image dimensions must be positive integers');
  }
  if (!validLayout(components, bitsPerComponent)) {
    throw new ValidationError('image component count or bit depth is invalid');
  }
  checkImageDataOptions(options);
  // ISO 32000-1:2008, 8.9.3: components are interleaved per pixel and each row starts on a byte boundary.
  const expected = bitsPerComponent === 1 ? Math.ceil(width / 8) * height : width * height * components;
  const bytes = 'samples' in options ? checkedSamples(options.samples, expected, 'image sample length does not match dimensions and colour space') : undefined;
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask is DeviceGray; without Matte its dimensions are independent of the image's.
  let mask: SoftMaskRecord | undefined;
  if (softMask !== undefined) {
    const { width: maskWidth, height: maskHeight } = softMask;
    const lengthError = 'soft mask sample length does not match its dimensions';
    if (!validDimension(maskWidth) || !validDimension(maskHeight)) {
      throw new ValidationError(lengthError);
    }
    checkImageDataOptions(softMask);
    const encoding: ImageEncoding =
      'samples' in softMask
        ? { data: deflateZlib(checkedSamples(softMask.samples, maskWidth * maskHeight, lengthError)), filter: 'FlateDecode' }
        : validateEncodedImage(softMask, { width: maskWidth, height: maskHeight, components: 1, bitsPerComponent: 8 }, context);
    mask = { width: maskWidth, height: maskHeight, ...encoding };
  }
  const encoding: ImageEncoding = bytes === undefined ? validateEncodedImage(options, options, context) : { data: deflateZlib(bytes), filter: 'FlateDecode' };
  return { width, height, components, bitsPerComponent, ...encoding, softMask: mask };
};

const decodeContext = (maxDecodedBytes: number | undefined): ImageDecodeContext => ({
  maxDecodedBytes: imageLimit(maxDecodedBytes, 16 * 1024 * 1024),
  meter: optionalCurrentMeter() ?? processedBytesBudget(defaultMaxProcessedBytes(0)),
});

/** Validates and prepares an image and its optional mask once. Raw samples are Flate-compressed; encoded input is copied unchanged after bounded validation. The frozen handle retains only encoded bytes, so callers may change or release input arrays after this call. Flate length, predictor layout and JPEG frame mismatches throw InvalidArgumentError with reasons `image-data-length`, `image-predictor-layout` and `image-jpeg-layout`; malformed encodings use `invalid-image-data`. */
export const prepareImage = (options: PrepareImageOptions, limits: PrepareImageLimits = {}): PreparedImage => {
  const record = encodeImage(options, {
    maxDecodedBytes: imageLimit(limits.maxDecodedBytes, 16 * 1024 * 1024),
    meter: processedBytesBudget(imageLimit(limits.maxProcessedBytes, defaultMaxProcessedBytes(0))),
  });
  const handle: PreparedImage = Object.freeze({ kind: 'PreparedImage' });
  preparedImages.set(handle, record);
  return handle;
};

const preparedRecord = (source: PreparedImage): PreparedImageRecord => {
  const record = preparedImages.get(source);
  if (record === undefined) {
    throw new ValidationError('image source was not created by prepareImage');
  }
  return record;
};

const imageComponents = (colorSpace: ImageColorSpace | 'ImageMask'): 1 | 3 | 4 => {
  switch (colorSpace) {
    case 'DeviceRGB':
      return 3;
    case 'DeviceCMYK':
      return 4;
    case 'DeviceGray':
    case 'ImageMask':
      return 1;
    default:
      if (typeof colorSpace === 'string') {
        throw new ValidationError('image colour space is invalid');
      }
      return 1;
  }
};

interface ImageRegistration {
  readonly record: ImageRecord;
  readonly source: PreparedImage | undefined;
}

export const createImageRecord = (
  options: ImageOptions | ImageSourceOptions,
  resolveSeparation: (separation: Separation) => SeparationRecord,
  maxDecodedBytes?: number,
): ImageRegistration => {
  const { colorSpace, source } = options;
  if (
    source !== undefined &&
    ('width' in options ||
      'height' in options ||
      'samples' in options ||
      'bitsPerComponent' in options ||
      'softMask' in options ||
      'data' in options ||
      'filter' in options ||
      'decodeParms' in options)
  ) {
    throw new InvalidArgumentError('a prepared image attachment cannot include raw image fields', 'invalid-image-options');
  }
  const components = imageComponents(colorSpace);
  const bitsPerComponent = colorSpace === 'ImageMask' ? 1 : 8;
  if (source === undefined && options.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('image bit depth does not match its colour space');
  }
  const resolved = typeof colorSpace === 'string' ? colorSpace : resolveSeparation(colorSpace);
  const record = source === undefined ? encodeImage({ ...options, components }, decodeContext(maxDecodedBytes)) : preparedRecord(source);
  if (record.components !== components || record.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('prepared image components or bit depth do not match its colour space');
  }
  return {
    record: { ...record, colorSpace: resolved },
    source,
  };
};

// ISO 32000-1:2008, 8.9.5.1, Table 89 defines image XObject dictionaries; 11.6.5, Table 145 requires a grayscale soft-mask image.
export const imageObject = (image: ImageRecord, softMaskObjectNumber?: number): PdfObject => {
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XObject')],
    [pdfName('Subtype').bytes, pdfName('Image')],
    [pdfName('Width').bytes, pdfInteger(image.width)],
    [pdfName('Height').bytes, pdfInteger(image.height)],
    [pdfName('BitsPerComponent').bytes, pdfInteger(image.colorSpace === 'ImageMask' ? 1 : 8)],
    [pdfName('Filter').bytes, pdfName(image.filter)],
  ]);
  // ISO 32000-1:2008, 8.9.6.2: a stencil has no ColorSpace and paints with the current nonstroking colour; Decode [1 0] paints bits set to 1.
  if (image.colorSpace === 'ImageMask') {
    dictionary.set(pdfName('ImageMask').bytes, { kind: 'boolean', value: true });
    dictionary.set(pdfName('Decode').bytes, pdfArray([pdfInteger(1), pdfInteger(0)]));
  } else {
    dictionary.set(pdfName('ColorSpace').bytes, typeof image.colorSpace === 'string' ? pdfName(image.colorSpace) : separationObject(image.colorSpace));
  }
  if (typeof image.colorSpace !== 'string') {
    // ISO 32000-1:2008, 8.9.5.2 and 8.6.6.4 NOTE 5: Separation samples are ink amounts, with 255 mapping to tint 1.
    dictionary.set(pdfName('Decode').bytes, pdfArray([pdfInteger(0), pdfInteger(1)]));
  }
  if (image.invertedCmyk === true) {
    // ISO 32000-1:2008, 7.4.8 and 8.9.5.1: Decode reverses Adobe's inverted CMYK samples after DCT decoding.
    dictionary.set(pdfName('Decode').bytes, pdfArray([1, 0, 1, 0, 1, 0, 1, 0].map(pdfInteger)));
  }
  if (image.decodeParms !== undefined) {
    dictionary.set(pdfName('DecodeParms').bytes, imageDecodeParmsObject(image.decodeParms));
  }
  if (softMaskObjectNumber !== undefined) {
    dictionary.set(pdfName('SMask').bytes, pdfReference(softMaskObjectNumber, 0));
  }
  return { kind: 'stream', dictionary, data: image.data };
};

export const softMaskObject = (mask: SoftMaskRecord): PdfObject => {
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XObject')],
    [pdfName('Subtype').bytes, pdfName('Image')],
    [pdfName('Width').bytes, pdfInteger(mask.width)],
    [pdfName('Height').bytes, pdfInteger(mask.height)],
    [pdfName('ColorSpace').bytes, pdfName('DeviceGray')],
    [pdfName('BitsPerComponent').bytes, pdfInteger(8)],
    [pdfName('Filter').bytes, pdfName(mask.filter)],
  ]);
  if (mask.decodeParms !== undefined) {
    dictionary.set(pdfName('DecodeParms').bytes, imageDecodeParmsObject(mask.decodeParms));
  }
  return { kind: 'stream', dictionary, data: mask.data };
};
