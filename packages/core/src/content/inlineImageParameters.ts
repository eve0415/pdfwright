import type { PdfDirectObject } from '../object/pdfObject.ts';

import { latin1 } from '../object/objectValues.ts';

/** The full name of a key that Table 93 gives an inline image. */
export type InlineImageKey =
  | 'BitsPerComponent'
  | 'ColorSpace'
  | 'Decode'
  | 'DecodeParms'
  | 'Filter'
  | 'Height'
  | 'ImageMask'
  | 'Intent'
  | 'Interpolate'
  | 'Width';

// ISO 32000-1:2008, 8.9.7, Table 93: the keys of an inline image and their abbreviations, which Intent has none of.
const KEYS: ReadonlyMap<string, InlineImageKey> = new Map([
  ['BPC', 'BitsPerComponent'],
  ['BitsPerComponent', 'BitsPerComponent'],
  ['CS', 'ColorSpace'],
  ['ColorSpace', 'ColorSpace'],
  ['D', 'Decode'],
  ['Decode', 'Decode'],
  ['DP', 'DecodeParms'],
  ['DecodeParms', 'DecodeParms'],
  ['F', 'Filter'],
  ['Filter', 'Filter'],
  ['H', 'Height'],
  ['Height', 'Height'],
  ['IM', 'ImageMask'],
  ['ImageMask', 'ImageMask'],
  ['Intent', 'Intent'],
  ['I', 'Interpolate'],
  ['Interpolate', 'Interpolate'],
  ['W', 'Width'],
  ['Width', 'Width'],
]);

// The bytes of the longest key, BitsPerComponent, so that a longer one makes no text.
const LONGEST_KEY = 16;

/** The full name of an inline image's key, written in full or abbreviated; undefined for a key Table 93 does not list. */
export const inlineImageKey = (key: Uint8Array): InlineImageKey | undefined => (key.length > LONGEST_KEY ? undefined : KEYS.get(latin1(key)));

/** The values of an inline image's keys by their full names. */
export type InlineImageParameters = ReadonlyMap<InlineImageKey, PdfDirectObject>;

/**
 * The parameters of an inline image, from the operands between BI and ID in key and value pairs, by the full names of their keys; other keys, an operand that is no name where a key stands and one left without a value are ignored.
 * Of a key written more than once, in either spelling, the last value holds, as in a dictionary that repeats a key (`PdfDictionaryEntries`).
 */
export const inlineImageParameters = (values: ReadonlyArray<PdfDirectObject>): InlineImageParameters => {
  const parameters = new Map<InlineImageKey, PdfDirectObject>();
  for (let index = 0; index + 1 < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    const name = key?.kind === 'name' ? inlineImageKey(key.bytes) : undefined;
    if (name === undefined || value === undefined) {
      continue;
    }
    // 7.3.7: a null value is the same as an absent entry.
    if (value.kind === 'null') {
      parameters.delete(name);
    } else {
      parameters.set(name, value);
    }
  }
  return parameters;
};
