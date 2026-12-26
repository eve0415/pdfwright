import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { ObjectIndex } from './objectIndex.ts';

import { pdfName } from '../object/pdfObject.ts';

import { IN_FILE } from './objectIndex.ts';

const LINEARIZED = pdfName('Linearized').bytes;

// What the search reads of an object store: its index, and an object by number.
interface IndexedObjects {
  readonly index: ObjectIndex;
  readonly load: (objectNumber: number) => { readonly value: PdfObject } | undefined;
}

/** The file's linearization parameter dictionary, or undefined when its first object is not one (ISO 32000-1:2008, Annex F: it is the first indirect object in the file). */
export const linearizationDictionary = (store: IndexedObjects): { readonly objectNumber: number; readonly entries: PdfDictionaryEntries } | undefined => {
  let first: number | undefined;
  let offset = Number.POSITIVE_INFINITY;
  for (const number of store.index.inUse()) {
    const entry = store.index.get(number);
    if (entry.type === IN_FILE && entry.location < offset) {
      offset = entry.location;
      first = number;
    }
  }
  const value = first === undefined ? undefined : store.load(first)?.value;
  return first !== undefined && value?.kind === 'dictionary' && value.entries.has(LINEARIZED) ? { objectNumber: first, entries: value.entries } : undefined;
};
