import type { InlineImage } from '../content/contentOperations.ts';
import type { InlineImageKey } from '../content/inlineImageParameters.ts';
import type { PdfDirectObject, PdfName } from '../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';

import { directValues } from '../content/contentOperations.ts';
import { inlineImageParameters } from '../content/inlineImageParameters.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

/** The entries of an inline image that conversion reads. */
export interface InlineEntries {
  /** The keys and values as written. */
  readonly pairs: ReadonlyArray<readonly [PdfName, PdfDirectObject]>;
  /** The value `inlineImageParameters` gives for a key, which `renderPage` draws with. */
  readonly value: (key: InlineImageKey) => PdfDirectObject | undefined;
  /** An entry that is a positive integer. */
  readonly size: (key: 'Width' | 'Height' | 'BitsPerComponent') => number;
  /** The Decode array of an image of `channels` components, or undefined when it has none. */
  readonly decode: (channels: number) => Array<number> | undefined;
  /** The Filter and DecodeParms entries, as the dictionary of a stream holds them. */
  readonly filterDictionary: () => PdfDictionaryEntries;
}

/** The entry that keeps the interpolation of an inline image in one written in its place (ISO 32000-1:2008, 8.9.5.3), or no text for one that has none. */
export const interpolateText = (entries: InlineEntries): string => {
  const interpolate = entries.value('Interpolate');
  return interpolate?.kind === 'boolean' && interpolate.value ? ' /I true' : '';
};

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
  const values = inlineImageParameters(directValues(parameters));
  const value = (key: InlineImageKey): PdfDirectObject | undefined => values.get(key);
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
