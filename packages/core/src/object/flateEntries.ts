import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';

import { pdfName } from './pdfObject.ts';

const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const DECODED_LENGTH = pdfName('DL').bytes;

/** Makes the dictionary of a stream describe new data that FlateDecode alone encodes: DecodeParms and DL describe the data it held (ISO 32000-1:2008, 7.3.8.2, Table 5). A writer sets Length. */
export const setFlateEntries = (dictionary: PdfDictionaryEntries): void => {
  dictionary.set(FILTER, pdfName('FlateDecode'));
  dictionary.delete(DECODE_PARMS);
  dictionary.delete(DECODED_LENGTH);
};
