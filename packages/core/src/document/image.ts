import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { DeviceColor } from './color.ts';
import type { ImageEncoding, ImageInput } from './encodedImage.ts';
import type { Separation, SeparationRecord } from './separation.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { hexText } from '../bytes/hexText.ts';
import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { ZlibDeflater, deflateZlib } from '../flate/deflate.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { sameStreamBytes } from '../object/streamBytes.ts';

import { separationObject } from './separation.ts';

/** A device colour space or document-owned Separation for an image XObject under ISO 32000-1:2008, 8.9.5.1, Table 89. */
export type ImageColorSpace = DeviceColor['kind'] | Separation;

/** Interleaved 8-bit samples or packed 1-bit stencil rows. */
export interface ImageSamples {
  samples: Uint8Array | Uint8ClampedArray;
  data?: never;
  filter?: never;
  decodeParms?: never;
}

/** Whether raw 8-bit samples carry alpha: `'none'`, the default, or `'last'`, one straight (unpremultiplied) alpha byte after each pixel's colour components, as in RGBA. Interleaved alpha is written as the colour samples plus a same-size DeviceGray soft mask without Matte (ISO 32000-1:2008, 8.9.5.1, Table 89, and 11.6.5.3, Table 145). When every alpha is 255 the image is written without an SMask, so it composites through any soft mask in the graphics state, unlike one given an explicit all-255 `softMask`, which overrides that soft mask (ISO 32000-1:2008, 8.9.5.1, Table 89, SMask). */
export type ImageAlpha = 'none' | 'last';

/** Pixel dimensions with raw samples. Ordinary images use 8-bit components, stencils use packed 1-bit rows, and a gray soft mask may have its own dimensions (ISO 32000-1:2008, 8.9.5.1 and 11.6.5). Invalid raw layouts throw ValidationError; an invalid `alpha`, `alpha: 'last'` with a soft mask or a stencil, and `alpha` on a soft mask, throw InvalidArgumentError with reason `invalid-image-options`. */
export type ImageOptions = ImageSamples & {
  /** Direct registration may omit the prepared source or set it to undefined. */
  source?: undefined;
  /** Image width in pixels. */
  width: number;
  /** Image height in pixels. */
  height: number;
  /** Optional 8-bit gray alpha image, with independent dimensions and no Matte (ISO 32000-1:2008, 11.6.5.3, Table 145). */
  softMask?: ImageSamples & { width: number; height: number };
} & (
    | {
        /** Eight-bit samples in a named colour space. Separation bytes are ink amounts, 255 meaning tint 1 (ISO 32000-1:2008, 8.6.6.4, NOTE 5). */ colorSpace: ImageColorSpace;
        bitsPerComponent: 8;
        /** `'last'` reads one alpha byte after each pixel's colour components, so the samples hold width × height × (components + 1) bytes; it cannot be combined with `softMask`. */
        alpha?: ImageAlpha;
      }
    | {
        /** One-bit stencil painted with the current nonstroking colour. DCTDecode is not accepted for stencils. */ colorSpace: 'ImageMask';
        bitsPerComponent: 1;
        alpha?: 'none';
      }
  );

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

/** Pixel dimensions and raw samples to encode once, independently of a document's colour spaces. Invalid dimensions, sample lengths or component layouts throw ValidationError without a reason; encoded data fields, an invalid `alpha`, `alpha: 'last'` with a soft mask or 1-bit samples, and `alpha` on a soft mask throw InvalidArgumentError with reason `invalid-image-options`. */
export type PrepareImageOptions = ImageSamples &
  ImageLayout & {
    /** `'last'` reads one alpha byte after each pixel's `components` colour bytes, so RGBA is `components: 3, alpha: 'last'`; the samples then hold width × height × (components + 1) bytes. */
    alpha?: ImageAlpha;
    /** Optional 8-bit gray alpha samples with independent dimensions (ISO 32000-1:2008, 11.6.5.3). */
    softMask?: ImageSamples & { width: number; height: number };
  };

/** Raw or encoded image input with its layout and optional soft mask, as the preparation functions accept it. */
export type ImagePreparation = ImageInput &
  ImageLayout & {
    softMask?: ImageInput & { width: number; height: number };
  };

/** An image XObject created by, and usable only in, the document that returned it. */
export interface PdfImage {
  readonly kind: 'PdfImage';
}

/** Encoded image and optional soft-mask bytes shared by every document that attaches this handle. Holds no raw samples or document-owned colour space. */
export interface PreparedImage {
  readonly kind: 'PreparedImage';
}

/** Attaches prepared samples to a document's colour space. Mismatched layouts, forged handles and foreign Separations throw ValidationError without a reason. Supplying raw image fields throws InvalidArgumentError with reason `invalid-image-options`. */
export interface ImageSourceOptions {
  /** Image prepared once with prepareImage, prepareFlateImage or prepareJpegImage; its dimensions, bit depth and soft mask are reused. */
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
  alpha?: never;
}

export interface SoftMaskRecord extends ImageEncoding {
  readonly width: number;
  readonly height: number;
}

export interface ImageRecord extends ImageEncoding {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 3 | 4;
  readonly colorSpace: DeviceColor['kind'] | 'ImageMask' | SeparationRecord;
  readonly softMask: SoftMaskRecord | undefined;
}

/** Owned encoding and layout shared by prepared image attachments. */
export interface PreparedImageRecord extends Omit<ImageRecord, 'colorSpace'> {
  readonly bitsPerComponent: 1 | 8;
}

const preparedImages = new WeakMap<PreparedImage, PreparedImageRecord>();

// What a soft mask's samples are read by: masks alike in it, with the same encoded data, are one mask. DecodeParms of predictor 1 say what their absence does (ISO 32000-1:2008, 7.4.4.3, Table 8).
const softMaskLayout = ({ width, height, filter, decodeParms }: SoftMaskRecord): string =>
  JSON.stringify([
    width,
    height,
    filter,
    ...(decodeParms === undefined || decodeParms.predictor === 1
      ? []
      : [decodeParms.predictor, decodeParms.colors, decodeParms.bitsPerComponent, decodeParms.columns]),
  ]);

interface SharedMask<Written> {
  readonly data: StreamBytes;
  written: Written;
}

/** The soft masks a document has written, each with what the writer keeps of it, so that images whose masks are alike share one object. */
export class SoftMasks<Written> {
  private readonly masks = new Map<string, Array<SharedMask<Written>>>();
  // The key and list each mask was added to, in the order they were added.
  private readonly added: Array<{ readonly key: string; readonly alike: Array<SharedMask<Written>> }> = [];

  /** What was written for a mask alike `mask`, where `holds` says it still stands, and otherwise what `write` writes for it now. */
  share(mask: SoftMaskRecord, holds: (written: Written) => boolean, write: () => Written): Written {
    const key = `${hexText(streamMd5(mask.data))} ${softMaskLayout(mask)}`;
    const alike = this.masks.get(key) ?? [];
    const shared = alike.find(candidate => sameStreamBytes(candidate.data, mask.data));
    if (shared !== undefined) {
      if (!holds(shared.written)) {
        shared.written = write();
      }
      return shared.written;
    }
    const written = write();
    alike.push({ data: mask.data, written });
    this.added.push({ key, alike });
    this.masks.set(key, alike);
    return written;
  }

  /** Notes the masks added so far; the function returned forgets those added since. */
  checkpoint(): () => void {
    const { length } = this.added;
    return () => {
      for (const { key, alike } of this.added.splice(length)) {
        alike.pop();
        if (alike.length === 0) {
          this.masks.delete(key);
        }
      }
    };
  }
}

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

const checkImageInputOptions = (input: ImageInput): void => {
  if ('alpha' in input && !('samples' in input)) {
    throw new InvalidArgumentError('interleaved alpha applies to raw samples only', 'invalid-image-options');
  }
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

type EncodeImageData = (input: ImageInput, layout: ImageLayout) => ImageEncoding;

const refuseEncodedImage = (): never => {
  throw new InvalidArgumentError('encoded image data must be prepared with prepareFlateImage or prepareJpegImage', 'invalid-image-options');
};

// Deflates one plane of interleaved 8-bit samples, `count` bytes at `offset` in every pixel of `stride` bytes, de-interleaving one row at a time into a reused buffer. ZlibDeflater gives the same bytes however its input is divided, so the output is deflateZlib's for the plane joined.
const deflatePlane = (
  bytes: Uint8Array,
  width: number,
  { offset, count, stride }: { offset: number; count: number; stride: number },
): Uint8Array<ArrayBuffer> => {
  const row = allocate(Uint8Array, width * count, 'an image sample row');
  const deflater = new ZlibDeflater();
  for (let start = 0; start < bytes.length; start += width * stride) {
    let target = 0;
    for (let source = start + offset; target < row.length; source += stride - count) {
      for (const end = source + count; source < end; source += 1) {
        row[target] = bytes[source] ?? 0;
        target += 1;
      }
    }
    deflater.write(row);
  }
  return deflater.finish();
};

const isOpaque = (bytes: Uint8Array, offset: number, stride: number): boolean => {
  for (let index = offset; index < bytes.length; index += stride) {
    if (bytes[index] !== 255) {
      return false;
    }
  }
  return true;
};

const imageAlpha = (options: ImagePreparation & { readonly alpha?: ImageAlpha }): boolean => {
  if (!('alpha' in options)) {
    return false;
  }
  const alpha: unknown = options.alpha;
  if (alpha !== undefined && alpha !== 'none' && alpha !== 'last') {
    throw new InvalidArgumentError("image alpha must be 'none' or 'last'", 'invalid-image-options');
  }
  if (alpha === 'last' && (options.bitsPerComponent !== 8 || options.softMask !== undefined)) {
    throw new InvalidArgumentError('interleaved alpha requires 8-bit samples and no soft mask', 'invalid-image-options');
  }
  return alpha === 'last';
};

export const encodeImage = (
  options: ImagePreparation & { readonly alpha?: ImageAlpha },
  encodeData: EncodeImageData = refuseEncodedImage,
): PreparedImageRecord => {
  const { width, height, components, bitsPerComponent, softMask } = options;
  if (!validDimension(width) || !validDimension(height)) {
    throw new ValidationError('image dimensions must be positive integers');
  }
  if (!validLayout(components, bitsPerComponent)) {
    throw new ValidationError('image component count or bit depth is invalid');
  }
  checkImageInputOptions(options);
  const alpha = imageAlpha(options);
  // ISO 32000-1:2008, 8.9.3: components are interleaved per pixel and each row starts on a byte boundary.
  const expected = bitsPerComponent === 1 ? Math.ceil(width / 8) * height : width * height * (alpha ? components + 1 : components);
  const bytes = 'samples' in options ? checkedSamples(options.samples, expected, 'image sample length does not match dimensions and colour space') : undefined;
  if (alpha && bytes !== undefined) {
    // The colour plane is deflated and released before the alpha plane, so one deflater is live at a time.
    const stride = components + 1;
    const data = deflatePlane(bytes, width, { offset: 0, count: components, stride });
    // ISO 32000-1:2008, 8.9.5.1, Table 89, and 11.6.5.3, Table 145: straight alpha is a same-size DeviceGray soft mask without Matte. When every alpha is 255 no SMask is written, so the image composites through any soft mask in the graphics state, which an SMask would override (Table 89, SMask).
    const mask: SoftMaskRecord | undefined = isOpaque(bytes, components, stride)
      ? undefined
      : { width, height, data: deflatePlane(bytes, width, { offset: components, count: 1, stride }), filter: 'FlateDecode' };
    return { width, height, components, bitsPerComponent, data, filter: 'FlateDecode', softMask: mask };
  }
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask is DeviceGray; without Matte its dimensions are independent of the image's.
  let mask: SoftMaskRecord | undefined;
  if (softMask !== undefined) {
    const { width: maskWidth, height: maskHeight } = softMask;
    const lengthError = 'soft mask sample length does not match its dimensions';
    if (!validDimension(maskWidth) || !validDimension(maskHeight)) {
      throw new ValidationError(lengthError);
    }
    if ('alpha' in softMask) {
      throw new InvalidArgumentError('a soft mask has no interleaved alpha', 'invalid-image-options');
    }
    checkImageInputOptions(softMask);
    const encoding: ImageEncoding =
      'samples' in softMask
        ? { data: deflateZlib(checkedSamples(softMask.samples, maskWidth * maskHeight, lengthError)), filter: 'FlateDecode' }
        : encodeData(softMask, { width: maskWidth, height: maskHeight, components: 1, bitsPerComponent: 8 });
    mask = { width: maskWidth, height: maskHeight, ...encoding };
  }
  const encoding: ImageEncoding = bytes === undefined ? encodeData(options, options) : { data: deflateZlib(bytes), filter: 'FlateDecode' };
  return { width, height, components, bitsPerComponent, ...encoding, softMask: mask };
};

export const createPreparedImage = (record: PreparedImageRecord): PreparedImage => {
  const handle: PreparedImage = Object.freeze({ kind: 'PreparedImage' });
  preparedImages.set(handle, record);
  return handle;
};

/** Validates and Flate-compresses raw image samples and an optional raw soft mask once. The returned frozen handle retains only encoded bytes; input arrays can be changed or released after this call. Encoded input goes through prepareFlateImage or prepareJpegImage. */
export const prepareImage = (options: PrepareImageOptions): PreparedImage => createPreparedImage(encodeImage(options));

const preparedRecord = (source: PreparedImage): PreparedImageRecord => {
  const record = preparedImages.get(source);
  if (record === undefined) {
    throw new ValidationError('image source was not created by an image preparation function');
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
  if (
    source !== undefined &&
    ('width' in options ||
      'height' in options ||
      'samples' in options ||
      'bitsPerComponent' in options ||
      'softMask' in options ||
      'alpha' in options ||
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
  const record = source === undefined ? encodeImage({ ...options, components }) : preparedRecord(source);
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
  if (image.inverted === true) {
    // ISO 32000-1:2008, 8.9.5.2, Table 89: Decode [1 0] for each component maps a sample of 0 to 1, which reverses inverted samples, such as Adobe's inverted CMYK after DCT decoding (7.4.8).
    dictionary.set(
      pdfName('Decode').bytes,
      pdfArray(
        Array.from({ length: image.components }, () => [1, 0])
          .flat()
          .map(pdfInteger),
      ),
    );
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

const imageDecodeParmsObject = (parameters: NonNullable<ImageEncoding['decodeParms']>): PdfDirectObject =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Predictor').bytes, pdfInteger(parameters.predictor)],
      [pdfName('Colors').bytes, pdfInteger(parameters.colors)],
      [pdfName('BitsPerComponent').bytes, pdfInteger(parameters.bitsPerComponent)],
      [pdfName('Columns').bytes, pdfInteger(parameters.columns)],
    ]),
  );
