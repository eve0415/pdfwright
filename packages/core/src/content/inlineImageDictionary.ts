import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ContentOperand } from './contentOperations.ts';

import { copiedBytes } from '../error/allocation.ts';
import { latin1 } from '../object/objectValues.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

/** ISO 32000-1:2008, 8.9.7, Table 93: the abbreviations of inline image keys. */
export const INLINE_KEYS: ReadonlyMap<string, string> = new Map([
  ['BPC', 'BitsPerComponent'],
  ['CS', 'ColorSpace'],
  ['D', 'Decode'],
  ['DP', 'DecodeParms'],
  ['F', 'Filter'],
  ['H', 'Height'],
  ['IM', 'ImageMask'],
  ['I', 'Interpolate'],
  ['W', 'Width'],
]);

// The bytes of the longest abbreviation, BPC.
const LONGEST_INLINE_KEY = 3;

/** The parameters of an inline image under their full key names (Table 93), copied, since the reader reuses its operand arrays; of a key written more than once, in either spelling, the last value. A key the table does not abbreviate keeps its own bytes, which need not make a name a writer may write (7.3.5, Annex C, Table C.1), so that such a key is ignored as any unknown key is. */
export const inlineImageDictionary = (parameters: ReadonlyArray<ContentOperand>): PdfDictionaryEntries => {
  const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  for (let index = 0; index + 1 < parameters.length; index += 2) {
    const key = parameters[index];
    const value = parameters[index + 1];
    if (key?.kind === 'name' && value !== undefined && value.kind !== 'stray-delimiter') {
      const full = key.bytes.length <= LONGEST_INLINE_KEY ? INLINE_KEYS.get(latin1(key.bytes)) : undefined;
      entries.push([full === undefined ? copiedBytes(key.bytes, 'the bytes of a name') : pdfName(full).bytes, value]);
    }
  }
  return parsedDictionaryEntries(entries);
};
