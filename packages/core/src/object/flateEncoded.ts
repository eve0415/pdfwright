import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';

import { pdfName } from './pdfObject.ts';

const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const DECODED_LENGTH = pdfName('DL').bytes;

/** Gives the dictionary of a stream whose data is replaced by Flate-encoded data the FlateDecode filter, without the parameters and the decoded length that described the data replaced (ISO 32000-1:2008, 7.3.8.2, Table 5). */
export const setFlateEncoded = (dictionary: PdfDictionaryEntries): void => {
  dictionary.set(FILTER, pdfName('FlateDecode'));
  dictionary.delete(DECODE_PARMS);
  dictionary.delete(DECODED_LENGTH);
};
