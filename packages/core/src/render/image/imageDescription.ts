import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { StreamFilter } from '../../filter/decodeStream.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';

import { ParseError } from '../../error/parseError.ts';
import { readStreamFilters } from '../../filter/decodeStream.ts';
import { latin1, numberOf } from '../../font/fontValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { undecodableFilter } from './sampleRows.ts';

const WIDTH = pdfName('Width').bytes;
const HEIGHT = pdfName('Height').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const DECODE = pdfName('Decode').bytes;
const SMASK = pdfName('SMask').bytes;
const MASK = pdfName('Mask').bytes;
const MATTE = pdfName('Matte').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const INTERPOLATE = pdfName('Interpolate').bytes;

/** A stream of samples: its dictionary, its encoded data, its filters with their parameters (abbreviated filter names expanded, ISO 32000-1:2008, 8.9.7, Table 93), and the object that keys its image budget charge. */
export interface SampleStream {
  readonly dictionary: PdfDictionaryEntries;
  readonly data: StreamBytes;
  readonly filters: ReadonlyArray<StreamFilter>;
  /** What the image budget charges once per operation: the stream object, or for an inline image its data. */
  readonly key: WeakKey;
}

/** The size and depth of a grid of samples (ISO 32000-1:2008, 8.9.5, Table 89). */
export interface SampleGrid {
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
}

/** A soft mask image (ISO 32000-1:2008, 11.6.5.3): a DeviceGray grid of its own size and depth whose samples are alpha, with its own Decode and Matte. */
export interface SoftMaskImage extends SampleGrid {
  readonly kind: 'soft-mask';
  readonly stream: SampleStream;
  /** Its Decode array as written, checked against one component later; undefined when absent. */
  readonly decode: ReadonlyArray<number> | 'malformed' | undefined;
  /** The Matte entry as written, the colour, in the parent image's colour space, the parent's samples were blended with (11.6.5.3, Table 146), checked against its components later; undefined when absent. */
  readonly matte: ReadonlyArray<number> | 'malformed' | undefined;
}

/** An explicit mask (ISO 32000-1:2008, 8.9.6.3): a stencil mask of its own size, one bit a sample, painted where its decoded sample is 0. */
export interface StencilMaskImage extends SampleGrid {
  readonly kind: 'stencil-mask';
  readonly stream: SampleStream;
  readonly decode: ReadonlyArray<number> | 'malformed' | undefined;
}

/** A colour key mask (ISO 32000-1:2008, 8.9.6.4): a minimum and maximum raw sample value for each component, checked against the colour space later. */
export interface ColourKeyMask {
  readonly kind: 'colour-key';
  readonly ranges: ReadonlyArray<number>;
}

/** An SMask or Mask stream behind a filter that cannot be decoded, judged before its grid is read, since a JPXDecode stream may leave out BitsPerComponent (ISO 32000-1:2008, 8.9.5, Table 89): which mask it is, and the filter. */
export interface UndecodableMask {
  readonly kind: 'undecodable-mask';
  readonly of: 'soft-mask' | 'stencil-mask';
  readonly filter: string;
}

/** What an image is: its sample stream, grid and Decode as written, whether it is a stencil mask (ImageMask, 8.9.6.2), whether it asks for interpolation, and what masks it. */
export interface ImageDescription extends SampleGrid {
  readonly stream: SampleStream;
  readonly stencil: boolean;
  readonly decode: ReadonlyArray<number> | 'malformed' | undefined;
  /** Whether its Interpolate entry is true (ISO 32000-1:2008, 8.9.5.3, Table 89, default false; an inline image's I, Table 93): any other value, a value that is not a boolean among them, is false. */
  readonly interpolate: boolean;
  /** The SMask, which wins over Mask (ISO 32000-1:2008, 8.9.5, Table 89), else the Mask, else undefined. */
  readonly mask: SoftMaskImage | StencilMaskImage | ColourKeyMask | UndecodableMask | undefined;
  /** The mask entries present and ignored, being of no type Table 89 allows: an SMask that is not a stream, and a Mask, read when no SMask is used, that is neither a stream nor an array of numbers. */
  readonly ignoredMasks: ReadonlyArray<'SMask' | 'Mask'>;
}

type Deref = (value: PdfDirectObject | undefined) => PdfObject | undefined;

const derefOf =
  (document: DocumentInternals): Deref =>
  value =>
    value?.kind === 'reference' ? document.objects.deref(value) : value;

const damaged = (message: string): ParseError => new ParseError(message, 0, 'image-invalid');

// A positive integer, the way Table 89 requires Width, Height and BitsPerComponent to be.
const positiveInteger = (value: PdfObject | undefined, name: string): number => {
  if (value?.kind === 'integer' && Number.isSafeInteger(value.value) && value.value > 0) {
    return value.value;
  }
  throw damaged(`the image ${name} is not a positive integer`);
};

// An array of numbers as written, 'malformed' when it is present and not an array of finite numbers, undefined when absent or null.
const numbers = (value: PdfObject | undefined, deref: Deref): ReadonlyArray<number> | 'malformed' | undefined => {
  if (value === undefined || value.kind === 'null') {
    return undefined;
  }
  if (value.kind !== 'array') {
    return 'malformed';
  }
  const result: Array<number> = [];
  for (const item of value.items) {
    const number = numberOf(deref(item));
    if (number === undefined || !Number.isFinite(number)) {
      return 'malformed';
    }
    result.push(number);
  }
  return result;
};

const sampleStream = (dictionary: PdfDictionaryEntries, data: StreamBytes, key: WeakKey, deref: Deref): SampleStream => ({
  dictionary,
  data,
  filters: readStreamFilters({ kind: 'stream', dictionary, data }, deref),
  key,
});

// A value that is present: neither absent nor null, which ISO 32000-1:2008, 7.3.9 makes equivalent to absent, as a reference to no object is.
const present = (value: PdfObject | undefined): value is PdfObject => value !== undefined && value.kind !== 'null';

const softMask = (object: Extract<PdfObject, { kind: 'stream' }>, deref: Deref): SoftMaskImage | UndecodableMask => {
  const { dictionary } = object;
  const stream = sampleStream(dictionary, object.data, object, deref);
  const undecodable = undecodableFilter(stream.filters);
  if (undecodable !== undefined) {
    return { kind: 'undecodable-mask', of: 'soft-mask', filter: undecodable };
  }
  // ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask's ColorSpace is "Required; shall be DeviceGray". Producers omit it, so an absent one is read as DeviceGray; any other is refused rather than taking alpha from samples of another space.
  const space = deref(dictionary.get(COLOR_SPACE));
  if (present(space) && (space.kind !== 'name' || latin1(space.bytes) !== 'DeviceGray')) {
    throw damaged("its soft mask's ColorSpace is not DeviceGray (11.6.5.3)");
  }
  return {
    kind: 'soft-mask',
    stream,
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'SMask Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'SMask Height'),
    bitsPerComponent: positiveInteger(deref(dictionary.get(BITS_PER_COMPONENT)), 'SMask BitsPerComponent'),
    decode: numbers(deref(dictionary.get(DECODE)), deref),
    matte: numbers(deref(dictionary.get(MATTE)), deref),
  };
};

const stencilMask = (object: Extract<PdfObject, { kind: 'stream' }>, deref: Deref): StencilMaskImage | UndecodableMask => {
  const { dictionary } = object;
  const stream = sampleStream(dictionary, object.data, object, deref);
  const undecodable = undecodableFilter(stream.filters);
  if (undecodable !== undefined) {
    return { kind: 'undecodable-mask', of: 'stencil-mask', filter: undecodable };
  }
  const bits = deref(dictionary.get(BITS_PER_COMPONENT));
  return {
    kind: 'stencil-mask',
    stream,
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'Mask Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'Mask Height'),
    // ISO 32000-1:2008, 8.9.6.3: the mask is an image mask, whose BitsPerComponent, if present, is 1 (Table 89).
    bitsPerComponent: bits === undefined ? 1 : positiveInteger(bits, 'Mask BitsPerComponent'),
    decode: numbers(deref(dictionary.get(DECODE)), deref),
  };
};

const maskOf = (dictionary: PdfDictionaryEntries, deref: Deref, inline: boolean): Pick<ImageDescription, 'mask' | 'ignoredMasks'> => {
  // ISO 32000-1:2008, Table 89: an image with both SMask and Mask uses SMask; an inline image has neither an SMask nor a Mask stream, being unable to refer to an object.
  // An SMask that is not a stream, the type Table 89 requires, is ignored as if absent, and the Mask is then read.
  const ignoredMasks: Array<'SMask' | 'Mask'> = [];
  if (!inline) {
    const smask = deref(dictionary.get(SMASK));
    if (smask?.kind === 'stream') {
      return { mask: softMask(smask, deref), ignoredMasks };
    }
    if (present(smask)) {
      ignoredMasks.push('SMask');
    }
  }
  const mask = deref(dictionary.get(MASK));
  if (mask?.kind === 'stream') {
    return { mask: inline ? undefined : stencilMask(mask, deref), ignoredMasks };
  }
  const ranges = numbers(mask, deref);
  if (ranges === 'malformed') {
    ignoredMasks.push('Mask');
  }
  return { mask: ranges === undefined || ranges === 'malformed' ? undefined : { kind: 'colour-key', ranges }, ignoredMasks };
};

/**
 * Reads what an image paint draws from an image XObject's dictionary or an inline image's parameters, whose keys arrive expanded and whose filter names are expanded here (ISO 32000-1:2008, 8.9.7, Tables 92 and 93).
 * Throws ParseError `image-invalid` for a Width, Height or BitsPerComponent that is not a positive integer, and what reading the filters throws for a malformed Filter or DecodeParms; a BitsPerComponent of an unsupported depth and a malformed Decode are left for the caller to judge.
 */
export const readImageDescription = (
  document: DocumentInternals,
  source:
    | { readonly kind: 'image'; readonly dictionary: PdfDictionaryEntries; readonly data: StreamBytes; readonly key: WeakKey }
    | { readonly kind: 'inline-image'; readonly parameters: PdfDictionaryEntries; readonly data: StreamBytes },
  stencil: boolean,
): ImageDescription => {
  const deref = derefOf(document);
  const dictionary = source.kind === 'image' ? source.dictionary : source.parameters;
  const key = source.kind === 'image' ? source.key : source.data;
  const bits = deref(dictionary.get(BITS_PER_COMPONENT));
  const interpolation = deref(dictionary.get(INTERPOLATE));
  return {
    stream: sampleStream(dictionary, source.data, key, deref),
    stencil,
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'Height'),
    // ISO 32000-1:2008, Table 89: an image mask's BitsPerComponent, if present, is 1.
    bitsPerComponent: stencil && bits === undefined ? 1 : positiveInteger(bits, 'BitsPerComponent'),
    decode: numbers(deref(dictionary.get(DECODE)), deref),
    interpolate: interpolation?.kind === 'boolean' && interpolation.value,
    ...(stencil ? { mask: undefined, ignoredMasks: [] } : maskOf(dictionary, deref, source.kind === 'inline-image')),
  };
};
