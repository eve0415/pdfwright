import type { PdfDate } from '../date/pdfDate.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { pdfDateObject } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName, pdfNameFromBytes } from '../object/pdfObject.ts';

/** Optional opaque `/Private` application value in a page-piece entry under ISO 32000-1:2008, 14.5, Table 319; the library keeps its bytes and structure unchanged. */
export interface PieceData {
  private?: PdfDirectObject;
}

/** Application names mapped to `PieceData`, or to the reference of an indirect data dictionary holding the `LastModified` and `Private` of ISO 32000-1:2008, 14.5, Table 319, which several pages can then share and which is written as given, unchecked; names are strings (written as UTF-8) or raw PDF name bytes, and obey the 127-byte and no-null bounds of ISO 32000-1:2008, 7.3.5 and 14.5, and two names with the same bytes, such as `'App'` and its UTF-8 bytes, raise InvalidArgumentError. */
export type PieceDataEntries = Record<string, PieceData | PdfReference> | ReadonlyMap<string | Uint8Array, PieceData | PdfReference>;

/** Page or form application data and its required caller-supplied LastModified date under ISO 32000-1:2008, 14.5, Tables 318–319. */
export interface PieceInfoInput {
  lastModified: PdfDate;
  data: PieceDataEntries;
}

/** Application data for document-level page-piece writing; its names and private values follow ISO 32000-1:2008, 14.5, Tables 318–319. */
export interface DocumentPieceInfoInput {
  data: PieceDataEntries;
}

export interface PieceInfoRecord {
  lastModified: PdfDate;
  value: PdfDirectObject;
}

// A record is a plain object, which never has a Symbol.iterator, while a map, its subclass, one from another realm and a proxy over one all do.
const isDataMap = (data: PieceDataEntries): data is ReadonlyMap<string | Uint8Array, PieceData | PdfReference> => Symbol.iterator in data;

const dataEntries = (data: PieceDataEntries): Array<[string | Uint8Array, PieceData | PdfReference]> =>
  isDataMap(data) ? [...data.entries()] : Object.entries(data);

// PieceData has no kind of its own, so one carrying another field of that name is still PieceData.
const isReference = (data: PieceData | PdfReference): data is PdfReference => {
  const kind: unknown = 'kind' in data ? data.kind : undefined;
  return kind === 'reference';
};

// ISO 32000-1:2008, 14.5, Tables 318 and 319 require a LastModified date in each application data dictionary.
export const pieceInfoRecord = (lastModified: PdfDate, data: PieceDataEntries): PieceInfoRecord => {
  const entries = new PdfDictionaryEntries();
  for (const [app, appData] of dataEntries(data)) {
    const name = pdfNameFromBytes(typeof app === 'string' ? new TextEncoder().encode(app) : app);
    // ISO 32000-1:2008, 7.3.5: names of "the same sequence of characters" are one name, and 7.3.7: "Multiple entries in the same dictionary shall not have the same key".
    if (entries.has(name.bytes)) {
      throw new InvalidArgumentError('two page-piece application names have the same name bytes');
    }
    if (isReference(appData)) {
      entries.set(name.bytes, appData);
      continue;
    }
    const dictionary = new PdfDictionaryEntries([[pdfName('LastModified').bytes, pdfDateObject(lastModified)]]);
    if (appData.private !== undefined) {
      dictionary.set(pdfName('Private').bytes, appData.private);
    }
    entries.set(name.bytes, pdfDictionary(dictionary));
  }
  return { lastModified, value: pdfDictionary(entries) };
};
