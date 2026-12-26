import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { PlacedResources } from './resourcePlace.ts';

import { effectiveResources, inherited } from '../document/loadedPage.ts';
import { ValidationError } from '../error/validationError.ts';
import { referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { resourceWalk } from '../resourceGraph/walkResources.ts';

import { placeKey, placeOf } from './resourcePlace.ts';

/** A page and its effective resource dictionary, borrowed from the document. */
export interface PageResources extends PlacedResources {
  readonly index: number;
  readonly entry: PageEntry;
  /** Text that the pages that name or inherit one resource dictionary share (ISO 32000-1:2008, 7.7.3.4). */
  readonly key: string;
  /** Whether no page before this one has the dictionary. */
  readonly first: boolean;
}

const RESOURCES = pdfName('Resources').bytes;

/** The effective resource dictionary of the page `entry`, empty for a page without one. */
export const resourcesOfPage = ({ objects }: DocumentInternals, entry: PageEntry): PlacedResources => {
  const entries = effectiveResources(objects, entry) ?? new PdfDictionaryEntries();
  const found = inherited(objects, entry, { key: RESOURCES });
  return { entries, place: placeOf({ kind: 'object', reference: found?.from ?? entry.reference }, RESOURCES, found?.value) };
};

/** The pages of the document in order, each with its resources as they are when it is reached. */
export const pageResources = function* (internals: DocumentInternals): Generator<PageResources> {
  const seen = new Set<string>();
  for (const [index, entry] of internals.pages.entries()) {
    const { entries, place } = resourcesOfPage(internals, entry);
    const key = placeKey(place);
    const first = !seen.has(key);
    seen.add(key);
    yield { index, entry, entries, place, key, first };
  }
};

/** Gives pages whose resources were one dictionary `resources` in its place, as one object when there are several of them, so that what is written grows with the dictionaries and not with the pages; returns the objects that their Resources entries named. */
export const replacePageResources = (
  document: LoadedDocument,
  pages: ReadonlyArray<PdfReference>,
  resources: PdfDictionaryEntries,
): ReadonlyArray<PdfReference> => {
  const value = pages.length > 1 ? document.object(pdfDictionary(resources)) : pdfDictionary(resources);
  const replaced = new Map<string, PdfReference>();
  for (const reference of pages) {
    const page = document.get(reference);
    if (page.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary', 'color-space');
    }
    const old = page.entries.get(RESOURCES);
    if (old?.kind === 'reference') {
      replaced.set(referenceKey(old), old);
    }
    page.entries.set(RESOURCES, value);
    document.set(reference, page);
  }
  return [...replaced.values()];
};

/** Goes through the resource dictionaries that pages reach, each once for the pass however many pages reach it; the returned function goes on with those that a further page adds, and throws ValidationError `unreadable-resource` with `problem` when one cannot be read. */
export const pagesWalk = (internals: DocumentInternals, visit: (visit: ResourceVisit) => void, problem: string): ((page: PageResources) => void) => {
  const walk = resourceWalk(internals, { visit });
  return ({ entry, entries, place, key }) => {
    const resources: PdfDirectObject = place.kind === 'object' ? place.reference : { kind: 'dictionary', entries };
    if (walk(entry, { resources, key }).length > 0) {
      throw new ValidationError(problem, 'unreadable-resource');
    }
  };
};
