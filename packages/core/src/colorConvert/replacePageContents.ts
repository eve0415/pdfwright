import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfReference } from '../object/pdfObject.ts';

import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

const CONTENTS = pdfName('Contents').bytes;
const FILTER = pdfName('Filter').bytes;

/**
 * Makes `data`, encoded by FlateDecode, the one content stream of `page`, and returns the references that held its content.
 * The stream's dictionary is new: the entries of an old one describe the data it held (ISO 32000-1:2008, 7.3.8.2, Table 5).
 */
export const replacePageContents = (
  document: LoadedDocument,
  internals: DocumentInternals,
  page: PdfDictionaryEntries,
  data: Uint8Array,
): Array<PdfReference> => {
  const old = page.get(CONTENTS);
  // ISO 32000-1:2008, 7.7.3.3, Table 30: Contents is a stream or an array of streams, and the array may itself be indirect.
  const streams = internals.objects.deref(old);
  const held: Array<PdfReference> = old?.kind === 'reference' ? [old] : [];
  for (const item of streams?.kind === 'array' ? streams.items : []) {
    if (item.kind === 'reference') {
      held.push(item);
    }
  }
  page.set(CONTENTS, document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries([[FILTER, pdfName('FlateDecode')]]), data }));
  return held;
};
