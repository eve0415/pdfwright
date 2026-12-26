import type { ContentOperand, InlineImage } from '../content/contentOperations.ts';
import type { PdfDirectObject, PdfName } from '../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';

import { directValues } from '../content/contentOperations.ts';
import { inlineParameter } from '../content/inlineImageData.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

// ISO 32000-1:2008, 8.9.7, Table 93: inline image keys have the meanings of image dictionary keys and may be abbreviated.
const SPELLINGS = {
  BitsPerComponent: ['BPC', 'BitsPerComponent'],
  ColorSpace: ['CS', 'ColorSpace'],
  Decode: ['D', 'Decode'],
  DecodeParms: ['DP', 'DecodeParms'],
  Filter: ['F', 'Filter'],
  Height: ['H', 'Height'],
  ImageMask: ['IM', 'ImageMask'],
  Width: ['W', 'Width'],
} as const;

type InlineKey = keyof typeof SPELLINGS;

/** The value of the entry `key` of an inline image, however its key is spelled, and the first where it is written twice, as the content reader and the renderer read it. */
export const inlineValue = (parameters: ReadonlyArray<ContentOperand>, key: InlineKey): PdfDirectObject | undefined =>
  inlineParameter(directValues(parameters), SPELLINGS[key]);

/** The entries of an inline image that conversion reads. */
export interface InlineEntries {
  /** The keys and values as written. */
  readonly pairs: ReadonlyArray<readonly [PdfName, PdfDirectObject]>;
  readonly value: (key: InlineKey) => PdfDirectObject | undefined;
  /** An entry that is a positive integer. */
  readonly size: (key: 'Width' | 'Height' | 'BitsPerComponent') => number;
  /** The Decode array of an image of `channels` components, or undefined when it has none. */
  readonly decode: (channels: number) => Array<number> | undefined;
  /** The Filter and DecodeParms entries, as the dictionary of a stream holds them. */
  readonly filterDictionary: () => PdfDictionaryEntries;
}

/** Reads the parameters of `image`, which are pairs of a name and a value; `what` names the image in the errors. */
export const inlineEntries = (image: InlineImage<MemoryStreamBytes>, what: string): InlineEntries => {
  const invalid = (detail: string): never => {
    throw new ValidationError(`${what} ${detail}`, 'color-space');
  };
  const { parameters } = image;
  if (parameters.length % 2 !== 0) {
    return invalid('parameters are unpaired');
  }
  const pairs: Array<readonly [PdfName, PdfDirectObject]> = [];
  for (let index = 0; index < parameters.length; index += 2) {
    const key = parameters[index];
    const value = parameters[index + 1];
    if (key?.kind !== 'name' || value === undefined || value.kind === 'stray-delimiter') {
      return invalid('parameter is malformed');
    }
    pairs.push([key, value]);
  }
  const value = (key: InlineKey): PdfDirectObject | undefined => inlineValue(parameters, key);
  return {
    pairs,
    value,
    size: key => {
      const size = value(key);
      if (size?.kind !== 'integer' || !Number.isSafeInteger(size.value) || size.value < 1) {
        return invalid(`${key} is invalid`);
      }
      return size.value;
    },
    decode: channels => {
      const decode = value('Decode');
      if (decode === undefined) {
        return undefined;
      }
      if (decode.kind !== 'array' || decode.items.length !== channels * 2) {
        return invalid('Decode is invalid');
      }
      return decode.items.map(item =>
        (item.kind === 'integer' || item.kind === 'real') && typeof item.value === 'number' ? item.value : invalid('Decode is invalid'),
      );
    },
    filterDictionary: () => {
      const dictionary = new PdfDictionaryEntries();
      for (const key of ['Filter', 'DecodeParms'] as const) {
        const entry = value(key);
        if (entry !== undefined) {
          dictionary.set(pdfName(key).bytes, entry);
        }
      }
      return dictionary;
    },
  };
};
