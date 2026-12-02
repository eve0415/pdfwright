import type { PdfObject } from '../object/pdfObject.ts';
import type { Separation, SeparationRecord } from './separation.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';

import { separationObject } from './separation.ts';

/** A device colour space or document-owned Separation for an image XObject under ISO 32000-1:2008, 8.9.5.1, Table 89. */
export type ImageColorSpace = 'DeviceRGB' | 'DeviceCMYK' | 'DeviceGray' | Separation;

/** Pixel dimensions and samples for a new image: ordinary images use 8-bit components, stencils use packed 1-bit rows, and an optional gray soft mask has its own dimensions; invalid sizes raise ValidationError without a reason under ISO 32000-1:2008, 8.9.5.1 and 11.6.5. */
export type ImageOptions = {
  /** Raw image registration may omit the prepared source or set it to undefined. */
  source?: undefined;
  /** Image width in pixels. */
  width: number;
  /** Image height in pixels. */
  height: number;
  /** One byte per component for an ordinary image, or packed rows of one-bit stencil samples. Other sample array types throw InvalidArgumentError with reason `invalid-stream-data`. For a Separation space each byte is an ink amount, 255 meaning tint 1 (ISO 32000-1:2008, 8.9.5.2 and 8.6.6.4, NOTE 5). */
  samples: Uint8Array | Uint8ClampedArray;
  /** Optional grayscale alpha samples in the same array types, one byte per pixel of the mask's own width and height, which may differ from the image's; the mask is written without Matte, and both images map to the unit square (ISO 32000-1:2008, 11.6.5.3, Table 145). */
  softMask?: { width: number; height: number; samples: Uint8Array | Uint8ClampedArray };
} & (
  | { /** Eight-bit samples in a named colour space. */ colorSpace: ImageColorSpace; bitsPerComponent: 8 }
  | { /** One-bit stencil painted with the current nonstroking colour. */ colorSpace: 'ImageMask'; bitsPerComponent: 1 }
);

/** An image XObject created by, and usable only in, the document that returned it. */
export interface PdfImage {
  readonly kind: 'PdfImage';
}

/** Pixel dimensions and raw samples to encode once, independently of a document's colour spaces. Invalid dimensions, sample lengths or component layouts throw ValidationError without a reason. */
export type PrepareImageOptions = Pick<ImageOptions, 'width' | 'height' | 'samples' | 'softMask'> & {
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
  bitsPerComponent?: never;
  softMask?: never;
}

export interface SoftMaskRecord {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface ImageRecord {
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'DeviceRGB' | 'DeviceCMYK' | 'DeviceGray' | 'ImageMask' | SeparationRecord;
  readonly data: Uint8Array;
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

const encodeImage = (options: PrepareImageOptions): PreparedImageRecord => {
  const { width, height, components, bitsPerComponent, samples, softMask } = options;
  if (!validDimension(width) || !validDimension(height)) {
    throw new ValidationError('image dimensions must be positive integers');
  }
  if (!validLayout(components, bitsPerComponent)) {
    throw new ValidationError('image component count or bit depth is invalid');
  }
  // ISO 32000-1:2008, 8.9.3: components are interleaved per pixel and each row starts on a byte boundary.
  const expected = bitsPerComponent === 1 ? Math.ceil(width / 8) * height : width * height * components;
  const bytes = checkedSamples(samples, expected, 'image sample length does not match dimensions and colour space');
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask is DeviceGray; without Matte its dimensions are independent of the image's.
  let mask: { width: number; height: number; bytes: Uint8Array } | undefined;
  if (softMask !== undefined) {
    const { width: maskWidth, height: maskHeight } = softMask;
    const lengthError = 'soft mask sample length does not match its dimensions';
    if (!validDimension(maskWidth) || !validDimension(maskHeight)) {
      throw new ValidationError(lengthError);
    }
    mask = { width: maskWidth, height: maskHeight, bytes: checkedSamples(softMask.samples, maskWidth * maskHeight, lengthError) };
  }
  return {
    width,
    height,
    components,
    bitsPerComponent,
    data: deflateZlib(bytes),
    softMask: mask === undefined ? undefined : { width: mask.width, height: mask.height, data: deflateZlib(mask.bytes) },
  };
};

/** Validates and Flate-compresses an image and its optional soft mask once. The returned frozen handle retains only encoded bytes; input arrays can be changed or released after this call. */
export const prepareImage = (options: PrepareImageOptions): PreparedImage => {
  const record = encodeImage(options);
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
): ImageRegistration => {
  const { colorSpace, source } = options;
  if (source !== undefined && ('width' in options || 'height' in options || 'samples' in options || 'bitsPerComponent' in options || 'softMask' in options)) {
    throw new InvalidArgumentError('a prepared image attachment cannot include raw image fields', 'invalid-image-options');
  }
  const components = imageComponents(colorSpace);
  const bitsPerComponent = colorSpace === 'ImageMask' ? 1 : 8;
  if (source === undefined && options.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('image bit depth does not match its colour space');
  }
  const resolved = typeof colorSpace === 'string' ? colorSpace : resolveSeparation(colorSpace);
  const record = source === undefined ? encodeImage({ ...options, components }) : preparedRecord(source);
  if (record.components !== components || record.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('prepared image components or bit depth do not match its colour space');
  }
  return {
    record: { width: record.width, height: record.height, colorSpace: resolved, data: record.data, softMask: record.softMask },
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
    [pdfName('Filter').bytes, pdfName('FlateDecode')],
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
    [pdfName('Filter').bytes, pdfName('FlateDecode')],
  ]);
  return { kind: 'stream', dictionary, data: mask.data };
};
