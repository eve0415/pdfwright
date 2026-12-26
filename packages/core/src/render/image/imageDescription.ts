import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { StreamProducer } from '../../document/editedObjects.ts';
import type { StreamFilter } from '../../filter/decodeStream.ts';
import type { PdfDictionaryEntries, PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { LONGEST_FILTER_NAME, readStreamFilterChain } from '../../filter/decodeStream.ts';
import { MAX_FILTER_STAGES } from '../../filter/streamedChunks.ts';
import { nameEquals, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { MAX_QUOTED_NAME_BYTES } from '../page/renderWarnings.ts';

import { maskWords } from './imagePlan.ts';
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
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;

/** The processed bytes each item of an image's or its mask's Filter and DecodeParms entries is charged before the entry is read, a value that is not an array counting as one item and an absent or null one as none, and each item of a Decode, colour key Mask or Matte array before its items are read (NumberArray). A Filter item's charge covers comparing a name of up to LONGEST_FILTER_NAME bytes with the filters' names, and spelling it when it names none; a longer name names none and is charged the bytes of it that are spelled, at most 256, before they are read (filterNames). */
export const DESCRIPTION_ENTRY_BYTES = 16;

/** The most items a sample stream's Filter or DecodeParms array may hold: MAX_FILTER_STAGES filters that decode and the identity Crypt filter, which comes first (ISO 32000-1:2008, 7.4.10), so that one more is never a chain that decodes. */
export const MAX_FILTER_ENTRIES: number = MAX_FILTER_STAGES + 1;

/** The names of a stream's filters in decoding order, abbreviations expanded (ISO 32000-1:2008, 8.9.7, Table 94); their parameters are taken from DecodeParms by position when the stream is read (describeImage). */
type FilterNames = ReadonlyArray<string>;

/** A stream of samples: its dictionary, its encoded data, its filters with their parameters (abbreviated filter names expanded, ISO 32000-1:2008, 8.9.7, Table 94), and the object that keys its image budget charge. */
export interface SampleStream {
  readonly dictionary: PdfDictionaryEntries;
  readonly data: StreamBytes;
  readonly filters: ReadonlyArray<StreamFilter>;
  /** What generates the encoded data of a stream that a colour conversion made and no save has written yet, whose `data` is then empty; undefined for every other stream. */
  readonly produce?: StreamProducer | undefined;
  /** What the image budget charges once per operation: the stream object, or for an inline image its data. */
  readonly key: WeakKey;
}

/** A Decode, colour key Mask or Matte array as written: how many items it has, which is known without reading them, and `read`, which charges DESCRIPTION_ENTRY_BYTES for each item and then reads them, giving the numbers or undefined when an item is not a finite number. The caller reads the items only once it knows how many its colour space takes, so that an array of another length is never walked. */
export interface NumberArray {
  readonly count: number;
  readonly read: () => ReadonlyArray<number> | undefined;
}

/** A Decode, colour key Mask or Matte entry: its array, `malformed` when it is present and not an array, undefined when absent or null. */
export type NumbersEntry = NumberArray | 'malformed' | undefined;

/** The size and depth of a grid of samples (ISO 32000-1:2008, 8.9.5, Table 89). */
export interface SampleGrid {
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
}

/** A soft mask (ISO 32000-1:2008, 11.6.5.3) as its dictionary is read: a grid of its own size and depth whose samples are alpha, its filters' names, and whether its ColorSpace is DeviceGray. */
export interface SoftMaskEntries extends SampleGrid {
  readonly kind: 'soft-mask';
  readonly filters: FilterNames;
  /** `grey` for a ColorSpace that is absent, the name DeviceGray or the array [/DeviceGray]; `other` for any other, which the caller resolves to judge it. */
  readonly space: 'grey' | 'other';
}

/** A soft mask image with its sample stream, its ColorSpace when it is not DeviceGray, and its own Decode and Matte. */
export interface SoftMaskImage extends Omit<SoftMaskEntries, 'filters' | 'space'> {
  readonly stream: SampleStream;
  /** Its ColorSpace when it is neither absent nor DeviceGray, for the caller to resolve; undefined otherwise. */
  readonly space: PdfObject | undefined;
  /** Its Decode array, checked against one component. */
  readonly decode: NumbersEntry;
  /** Its Matte, the colour, in the parent image's colour space, the parent's samples were blended with (11.6.5.3, Table 146), checked against the parent's components. */
  readonly matte: NumbersEntry;
}

/** An explicit mask (ISO 32000-1:2008, 8.9.6.3) as its dictionary is read: a stencil mask of its own size, one bit a sample, painted where its decoded sample is 0, and its filters' names. */
export interface StencilMaskEntries extends SampleGrid {
  readonly kind: 'stencil-mask';
  readonly filters: FilterNames;
}

/** An explicit mask with its sample stream and its Decode array, checked against one component. */
export interface StencilMaskImage extends Omit<StencilMaskEntries, 'filters'> {
  readonly stream: SampleStream;
  readonly decode: NumbersEntry;
}

/** A Mask entry that is an array (ISO 32000-1:2008, 8.9.6.4), as its dictionary is read: a colour key, its numbers read when the image is drawn. */
export interface ColourKeyEntry {
  readonly kind: 'colour-key';
}

/** A colour key mask (ISO 32000-1:2008, 8.9.6.4): a minimum and maximum raw sample value for each component, checked against the colour space. */
export interface ColourKeyMask {
  readonly kind: 'colour-key';
  readonly ranges: NumbersEntry;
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
  /** Its Decode array, checked against its colour space's components. */
  readonly decode: NumbersEntry;
  /** Whether its Interpolate entry is true (ISO 32000-1:2008, 8.9.5.3, Table 89, default false; an inline image's I, Table 93): any other value, a value that is not a boolean among them, is false. */
  readonly interpolate: boolean;
  /** The SMask, which wins over Mask (ISO 32000-1:2008, 8.9.5, Table 89), else the Mask, else undefined. */
  readonly mask: SoftMaskImage | StencilMaskImage | ColourKeyMask | UndecodableMask | undefined;
  /** The mask entries present and ignored, being of no type Table 89 allows: an SMask that is not a stream, and a Mask, read when no SMask is used, that is neither a stream nor an array. */
  readonly ignoredMasks: ReadonlyArray<'SMask' | 'Mask'>;
}

/** An image as its dictionary or inline parameters are read, holding no object of the document: its grid, its filters' names and Interpolate, and what masks it. */
export interface ImageEntries extends Omit<ImageDescription, 'stream' | 'mask' | 'decode'> {
  readonly kind: 'entries';
  readonly filters: FilterNames;
  readonly mask: SoftMaskEntries | StencilMaskEntries | ColourKeyEntry | UndecodableMask | undefined;
}

/** What reading an image's dictionary gives: its entries, or the first of its filters that cannot be decoded, judged before its grid is read, since an image behind one, such as JPXDecode, may omit what the rest of its dictionary would need (8.9.5, Table 89). */
export type ImageRead = ImageEntries | { readonly kind: 'undecodable'; readonly filter: string };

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

// The items of an entry as written: an array's, one for any other value, none for an absent or null one.
const itemCount = (value: PdfObject | undefined): number => {
  if (value === undefined || value.kind === 'null') {
    return 0;
  }
  return value.kind === 'array' ? value.items.length : 1;
};

const chargeItems = (count: number): void => {
  currentMeter().charge(count * DESCRIPTION_ENTRY_BYTES);
};

// A Decode, colour key Mask or Matte entry as written, its items left unread (NumberArray).
const numbersEntry = (value: PdfObject | undefined, deref: Deref): NumbersEntry => {
  if (!present(value)) {
    return undefined;
  }
  if (value.kind !== 'array') {
    return 'malformed';
  }
  const { items } = value;
  return {
    count: items.length,
    read: () => {
      chargeItems(items.length);
      const result: Array<number> = [];
      for (const item of items) {
        const number = numberOf(deref(item));
        if (number === undefined || !Number.isFinite(number)) {
          return undefined;
        }
        result.push(number);
      }
      return result;
    },
  };
};

// A filter name that names no filter, as an image's warning quotes it: a name of up to LONGEST_FILTER_NAME bytes whole, within its item's DESCRIPTION_ENTRY_BYTES, and a longer one by its first 256 bytes, which are charged before they are read, so that the work of a Filter item is bounded and charged whatever the length of its name. The spelling is built in one piece from a copy of those bytes, one character a byte, so that a reading that keeps it holds no more than its characters.
const spellFilter = (bytes: Uint8Array): string => {
  if (bytes.length > LONGEST_FILTER_NAME) {
    currentMeter().charge(Math.min(bytes.length, MAX_QUOTED_NAME_BYTES));
  }
  return String.fromCharCode(...bytes.slice(0, MAX_QUOTED_NAME_BYTES));
};

// The names of a stream's filters, read as readStreamFilters reads them, without copying a DecodeParms dictionary, a name that names no filter spelled as spellFilter spells it. A Filter or DecodeParms array of more than MAX_FILTER_ENTRIES items is refused with ResourceLimitError `render-filter-stages` before either is read, and their items are charged first. `whose` names the stream for the refusal, as `its`.
const filterNames = (dictionary: PdfDictionaryEntries, data: StreamBytes, deref: Deref, whose: string): FilterNames => {
  const filters = itemCount(deref(dictionary.get(FILTER)));
  const parameters = itemCount(deref(dictionary.get(DECODE_PARMS)));
  for (const [entry, count] of [
    ['Filter', filters],
    ['DecodeParms', parameters],
  ] as const) {
    if (count > MAX_FILTER_ENTRIES) {
      throw new ResourceLimitError(
        'render-filter-stages',
        `${whose} ${entry} array has ${String(count)} entries, more than the ${String(MAX_FILTER_ENTRIES)} a chain of ${String(MAX_FILTER_STAGES)} filters that decode and the identity Crypt filter takes`,
      );
    }
  }
  chargeItems(filters + parameters);
  return readStreamFilterChain({ kind: 'stream', dictionary, data }, deref, spellFilter).map(filter => filter.name);
};

// A value that is present: neither absent nor null, which ISO 32000-1:2008, 7.3.9 makes equivalent to absent, as a reference to no object is.
const present = (value: PdfObject | undefined): value is PdfObject => value !== undefined && value.kind !== 'null';

// ISO 32000-1:2008, 11.6.5.3, Table 145: a soft mask's ColorSpace is "Required; shall be DeviceGray". Producers omit it, so an absent one is read as DeviceGray, as is DeviceGray written as an array of its name alone.
const isGrey = (space: PdfObject | undefined, deref: Deref): boolean => {
  if (!present(space)) {
    return true;
  }
  const name = space.kind === 'array' && space.items.length === 1 ? deref(space.items[0]) : space;
  return nameEquals(name, 'DeviceGray');
};

const softMask = (object: Extract<PdfObject, { kind: 'stream' }>, deref: Deref): SoftMaskEntries | UndecodableMask => {
  const { dictionary } = object;
  const whose = `${maskWords('soft-mask')}'s`;
  const filters = filterNames(dictionary, object.data, deref, whose);
  const undecodable = undecodableFilter(filters);
  if (undecodable !== undefined) {
    return { kind: 'undecodable-mask', of: 'soft-mask', filter: undecodable };
  }
  return {
    kind: 'soft-mask',
    filters,
    space: isGrey(deref(dictionary.get(COLOR_SPACE)), deref) ? 'grey' : 'other',
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'SMask Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'SMask Height'),
    bitsPerComponent: positiveInteger(deref(dictionary.get(BITS_PER_COMPONENT)), 'SMask BitsPerComponent'),
  };
};

const stencilMask = (object: Extract<PdfObject, { kind: 'stream' }>, deref: Deref): StencilMaskEntries | UndecodableMask => {
  const { dictionary } = object;
  const whose = `${maskWords('stencil-mask')}'s`;
  const filters = filterNames(dictionary, object.data, deref, whose);
  const undecodable = undecodableFilter(filters);
  if (undecodable !== undefined) {
    return { kind: 'undecodable-mask', of: 'stencil-mask', filter: undecodable };
  }
  const bits = deref(dictionary.get(BITS_PER_COMPONENT));
  return {
    kind: 'stencil-mask',
    filters,
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'Mask Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'Mask Height'),
    // ISO 32000-1:2008, 8.9.6.3: the mask is an image mask, whose BitsPerComponent, if present, is 1 (Table 89).
    bitsPerComponent: bits === undefined ? 1 : positiveInteger(bits, 'Mask BitsPerComponent'),
  };
};

const maskOf = (dictionary: PdfDictionaryEntries, deref: Deref, inline: boolean): Pick<ImageEntries, 'mask' | 'ignoredMasks'> => {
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
  if (mask?.kind === 'array') {
    return { mask: { kind: 'colour-key' }, ignoredMasks };
  }
  if (present(mask)) {
    ignoredMasks.push('Mask');
  }
  return { mask: undefined, ignoredMasks };
};

/**
 * Reads what an image paint draws from an image XObject's dictionary or an inline image's parameters, whose keys arrive expanded and whose filter names are expanded here (ISO 32000-1:2008, 8.9.7, Tables 93 and 94), and from its SMask or Mask stream; what it gives holds no object of the document, so that it can be kept and its streams taken again from the image (describeImage).
 * The image's filters are judged first, and the first that cannot be decoded is given before anything else is read. Each item of a Filter or DecodeParms entry is charged DESCRIPTION_ENTRY_BYTES before the entry is read, and an array of more than MAX_FILTER_ENTRIES items throws ResourceLimitError `render-filter-stages` before its items are read. No Decode, colour key Mask or Matte array is read here: describeImage gives each with its count, for the caller to read once it knows how many numbers the image's colour space takes.
 * Throws ParseError `image-invalid` for a Width, Height or BitsPerComponent that is not a positive integer, and what reading the filters throws for a malformed Filter or DecodeParms; a BitsPerComponent of an unsupported depth and a Decode of another length are left for the caller to judge.
 */
export const readImageEntries = (
  document: DocumentInternals,
  dictionary: PdfDictionaryEntries,
  data: StreamBytes,
  stencil: boolean,
  inline: boolean,
): ImageRead => {
  const deref = derefOf(document);
  const filters = filterNames(dictionary, data, deref, 'its');
  const undecodable = undecodableFilter(filters);
  if (undecodable !== undefined) {
    return { kind: 'undecodable', filter: undecodable };
  }
  const bits = deref(dictionary.get(BITS_PER_COMPONENT));
  const interpolation = deref(dictionary.get(INTERPOLATE));
  return {
    kind: 'entries',
    filters,
    stencil,
    width: positiveInteger(deref(dictionary.get(WIDTH)), 'Width'),
    height: positiveInteger(deref(dictionary.get(HEIGHT)), 'Height'),
    // ISO 32000-1:2008, Table 89: an image mask's BitsPerComponent, if present, is 1.
    bitsPerComponent: stencil && bits === undefined ? 1 : positiveInteger(bits, 'BitsPerComponent'),
    interpolate: interpolation?.kind === 'boolean' && interpolation.value,
    ...(stencil ? { mask: undefined, ignoredMasks: [] } : maskOf(dictionary, deref, inline)),
  };
};

/** A stream of samples as its object or inline image gives it, before its filters' parameters are read (SampleStream). */
export type StreamSource = Omit<SampleStream, 'filters'>;

// A sample stream whose filters are `names`, each with the item at its position in DecodeParms (ISO 32000-1:2008, 7.3.8.2, Table 5), read as readStreamFilters reads it, each a dictionary or null as filterNames found them.
const sampleStream = (source: StreamSource, names: FilterNames, deref: Deref): SampleStream => {
  const { dictionary } = source;
  const parameters = deref(dictionary.get(DECODE_PARMS));
  return {
    ...source,
    filters: names.map((name, index) => {
      const item = parameters?.kind === 'array' ? deref(parameters.items[index]) : index === 0 ? parameters : undefined;
      return { name, parameters: item?.kind === 'dictionary' ? item.entries : undefined };
    }),
  };
};

/** The producer of the stream `value` refers to (SampleStream `produce`), undefined for a value that is not a reference, since only an indirect object has one. */
export const producerAt = (document: DocumentInternals, value: PdfObject | undefined): StreamProducer | undefined =>
  value?.kind === 'reference' ? document.objects.producedStreams.get(value.objectNumber) : undefined;

// The stream of an image's SMask or Mask entry, which readImageEntries found to be a stream in the same revision of the document's objects.
const maskStream = (document: DocumentInternals, dictionary: PdfDictionaryEntries, mask: SoftMaskEntries | StencilMaskEntries, deref: Deref): SampleStream => {
  const entry = dictionary.get(mask.kind === 'soft-mask' ? SMASK : MASK);
  const object = deref(entry);
  if (object?.kind !== 'stream') {
    throw damaged(`${maskWords(mask.kind)} is not a stream`);
  }
  const { data } = object;
  return sampleStream({ dictionary: object.dictionary, data, produce: producerAt(document, entry), key: object }, mask.filters, deref);
};

// The soft mask an image's dictionary gave `mask`, with its stream and, when it is not DeviceGray, its ColorSpace.
const softMaskImage = (document: DocumentInternals, dictionary: PdfDictionaryEntries, mask: SoftMaskEntries, deref: Deref): SoftMaskImage => {
  const stream = maskStream(document, dictionary, mask, deref);
  return {
    kind: 'soft-mask',
    stream,
    space: mask.space === 'grey' ? undefined : deref(stream.dictionary.get(COLOR_SPACE)),
    width: mask.width,
    height: mask.height,
    bitsPerComponent: mask.bitsPerComponent,
    decode: numbersEntry(deref(stream.dictionary.get(DECODE)), deref),
    matte: numbersEntry(deref(stream.dictionary.get(MATTE)), deref),
  };
};

/**
 * The description of an image whose dictionary or inline parameters gave `entries` in the current revision of the document's objects: its sample stream taken from `source`, the image budget keyed to `source.key`, the stream object or an inline image's data, and its SMask or Mask stream taken again from the dictionary, so that no Filter array is read again; each stream's DecodeParms is followed again, with at most one item of it for each of the stream's filters, by position, as is a soft mask's ColorSpace, none of it charged; its Decode, colour key and its mask's Decode and Matte are given with their counts, their items unread (NumberArray).
 */
export const describeImage = (document: DocumentInternals, entries: ImageEntries, source: StreamSource): ImageDescription => {
  const deref = derefOf(document);
  const { mask } = entries;
  return {
    stream: sampleStream(source, entries.filters, deref),
    stencil: entries.stencil,
    width: entries.width,
    height: entries.height,
    bitsPerComponent: entries.bitsPerComponent,
    decode: numbersEntry(deref(source.dictionary.get(DECODE)), deref),
    interpolate: entries.interpolate,
    mask: maskImage(document, source.dictionary, mask, deref),
    ignoredMasks: entries.ignoredMasks,
  };
};

// The mask an image's dictionary gave `mask`, with its stream and arrays taken again from the dictionary.
const maskImage = (document: DocumentInternals, dictionary: PdfDictionaryEntries, mask: ImageEntries['mask'], deref: Deref): ImageDescription['mask'] => {
  switch (mask?.kind) {
    case 'soft-mask':
      return softMaskImage(document, dictionary, mask, deref);
    case 'stencil-mask': {
      const stream = maskStream(document, dictionary, mask, deref);
      return {
        kind: 'stencil-mask',
        stream,
        width: mask.width,
        height: mask.height,
        bitsPerComponent: mask.bitsPerComponent,
        decode: numbersEntry(deref(stream.dictionary.get(DECODE)), deref),
      };
    }
    case 'colour-key':
      return { kind: 'colour-key', ranges: numbersEntry(deref(dictionary.get(MASK)), deref) };
    default:
      return mask;
  }
};
