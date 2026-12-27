import type { LoadedDocument } from '../document/loadDocument.ts';
import type { OverprintNames } from './rewriteContent.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';

const EXT_G_STATE = pdfName('ExtGState').bytes;
const OPM = pdfName('OPM').bytes;

/** The overprint state names that conversion in a resource dictionary adds, and the pairs of names the search for them examined. */
export interface OverprintSearch {
  readonly names: OverprintNames;
  readonly steps: number;
}

/** The first pair `PWOPM0` and `PWOPM1`, `PWOPM2` and `PWOPM3` and so on of which `states`, an ExtGState category, holds neither name, so that planned content names the states that the writers define. */
export const searchOverprintNames = (states: PdfDictionaryEntries | undefined): OverprintSearch => {
  for (let steps = 1; ; steps++) {
    const off = `PWOPM${String(2 * steps - 2)}`;
    const on = `PWOPM${String(2 * steps - 1)}`;
    if (states?.has(pdfName(off).bytes) !== true && states?.has(pdfName(on).bytes) !== true) {
      return { names: { off, on }, steps };
    }
  }
};

export const chooseOverprintNames = (document: LoadedDocument, resources: PdfDictionaryEntries): OverprintNames => {
  const internals = requireInternals(document);
  const category = internals.objects.deref(resources.get(EXT_G_STATE));
  return searchOverprintNames(category?.kind === 'dictionary' ? category.entries : undefined).names;
};

export const addOverprintStates = (document: LoadedDocument, resources: PdfDictionaryEntries, names: OverprintNames): void => {
  const internals = requireInternals(document);
  const category = internals.objects.deref(resources.get(EXT_G_STATE));
  const states = category?.kind === 'dictionary' ? new PdfDictionaryEntries(category.entries.entries()) : new PdfDictionaryEntries();
  const off = pdfDictionary(new PdfDictionaryEntries([[OPM, pdfInteger(0)]]));
  const on = pdfDictionary(new PdfDictionaryEntries([[OPM, pdfInteger(1)]]));
  states.set(pdfName(names.off).bytes, off);
  states.set(pdfName(names.on).bytes, on);
  resources.set(EXT_G_STATE, pdfDictionary(states));
};
