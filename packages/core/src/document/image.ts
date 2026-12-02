import type { PdfObject } from '../object/pdfObject.ts';
import type { Separation, SeparationRecord } from './separation.ts';

import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';

import { separationObject } from './separation.ts';

/** A device colour space or document-owned Separation for an image XObject under ISO 32000-1:2008, 8.9.5.1, Table 89. */
export type ImageColorSpace = 'DeviceRGB' | 'DeviceCMYK' | 'DeviceGray' | Separation;

/** Pixel dimensions and samples for a new image: ordinary images use 8-bit components, stencils use packed 1-bit rows, and an optional gray soft mask has its own dimensions; invalid sizes raise ValidationError without a reason under ISO 32000-1:2008, 8.9.5.1 and 11.6.5. */
export type ImageOptions = {
  /** Image width in pixels. */
  width: number;
  /** Image height in pixels. */
  height: number;
  /** One byte per component for an ordinary image, or packed rows of one-bit stencil samples. For a Separation space each byte is an ink amount, 255 meaning tint 1 (ISO 32000-1:2008, 8.9.5.2 and 8.6.6.4, NOTE 5). */
  samples: Uint8Array;
  /** Optional grayscale alpha samples, one byte per pixel of the mask's own width and height, which may differ from the image's; the mask is written without Matte, and both images map to the unit square (ISO 32000-1:2008, 11.6.5.3, Table 145). */
  softMask?: { width: number; height: number; samples: Uint8Array };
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

/** Attaches prepared samples to a document's colour space; mismatched component counts or stencil bit depths, forged handles and foreign Separations throw ValidationError without a reason. */
export interface ImageSourceOptions {
  /** Image prepared once with prepareImage; its dimensions, bit depth and soft mask are reused. */
  source: PreparedImage;
  /** Must match the prepared components: gray or Separation for 1, RGB for 3, CMYK for 4, or ImageMask for 1-bit samples. */
  colorSpace: ImageColorSpace | 'ImageMask';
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
  if (samples.length !== expected) {
    throw new ValidationError('image sample length does not match dimensions and colour space');
  }
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask is DeviceGray; without Matte its dimensions are independent of the image's.
  if (
    softMask !== undefined &&
    (!validDimension(softMask.width) || !validDimension(softMask.height) || softMask.samples.length !== softMask.width * softMask.height)
  ) {
    throw new ValidationError('soft mask sample length does not match its dimensions');
  }
  return {
    width,
    height,
    components,
    bitsPerComponent,
    data: deflateZlib(samples),
    softMask: softMask === undefined ? undefined : { width: softMask.width, height: softMask.height, data: deflateZlib(softMask.samples) },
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

export const createImageRecord = (options: ImageOptions | ImageSourceOptions, resolveSeparation: (separation: Separation) => SeparationRecord): ImageRecord => {
  const { colorSpace } = options;
  const components = imageComponents(colorSpace);
  const bitsPerComponent = colorSpace === 'ImageMask' ? 1 : 8;
  if (!('source' in options) && options.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('image bit depth does not match its colour space');
  }
  const resolved = typeof colorSpace === 'string' ? colorSpace : resolveSeparation(colorSpace);
  const record = 'source' in options ? preparedRecord(options.source) : encodeImage({ ...options, components });
  if (record.components !== components || record.bitsPerComponent !== bitsPerComponent) {
    throw new ValidationError('prepared image components or bit depth do not match its colour space');
  }
  return { width: record.width, height: record.height, colorSpace: resolved, data: record.data, softMask: record.softMask };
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
