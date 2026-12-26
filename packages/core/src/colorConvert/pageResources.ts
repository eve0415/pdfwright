import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { PlacedResources } from './resourcePlace.ts';

import { effectiveResources, inherited } from '../document/loadedPage.ts';
import { ValidationError } from '../error/validationError.ts';
import { latin1, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { resourceWalk } from '../resourceGraph/walkResources.ts';

import { integerIn } from './indirectNumbers.ts';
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
const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;

/** The pages of the document in order, each with its resources as they are when it is reached. */
export const pageResources = function* (internals: DocumentInternals): Generator<PageResources> {
  const seen = new Set<string>();
  for (const [index, entry] of internals.pages.entries()) {
    const entries = effectiveResources(internals.objects, entry) ?? new PdfDictionaryEntries();
    const found = inherited(internals.objects, entry, { key: RESOURCES });
    const place = placeOf({ kind: 'object', reference: found?.from ?? entry.reference }, RESOURCES, found?.value);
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

/** The resource categories that one pass has gone through, so that one that many resource dictionaries name is gone through once. */
export class CategoriesSeen {
  private readonly internals: DocumentInternals;
  private readonly seen = new Set<string>();
  /** The indirect categories gone through beside any other. */
  private readonly categories = new Set<string>();

  constructor(internals: DocumentInternals) {
    this.internals = internals;
  }

  /**
   * The entries of category `key` of `resources`, or none when the pass went through the same ones beside the same category `beside`, in which names that the entries hold resolve, such as the DefaultRGB that an image or shading in DeviceRGB takes from the ColorSpace category (ISO 32000-1:2008, 8.6.5.6).
   * Going through an indirect category again beside another one is charged, as any number of resource dictionaries can name it.
   */
  entries(resources: PdfDictionaryEntries, key: Uint8Array, beside: Uint8Array): ReadonlyArray<readonly [Uint8Array, PdfDirectObject]> {
    const value = resources.get(key);
    const category = this.internals.objects.deref(value);
    if (category?.kind !== 'dictionary') {
      return [];
    }
    if (value?.kind === 'reference') {
      const id = `${latin1(key)} ${referenceKey(value)}`;
      const other = resources.get(beside);
      if (other === undefined || other.kind === 'reference') {
        const both = `${id} ${other === undefined ? '-' : referenceKey(other)}`;
        if (this.seen.has(both)) {
          return [];
        }
        this.seen.add(both);
      }
      if (this.categories.has(id)) {
        chargeItems(category.entries.size);
      }
      this.categories.add(id);
    }
    return [...category.entries.entries()];
  }
}

/**
 * The entries of the Shading category of `resources`, then the Shading of each shading pattern of its Pattern category with the value that names the pattern (ISO 32000-1:2008, 8.7.4.1, Table 76), from the categories that `categories` has not gone through.
 */
export const namedShadings = function* (
  internals: DocumentInternals,
  categories: CategoriesSeen,
  resources: PdfDictionaryEntries,
): Generator<{ readonly value: PdfDirectObject; readonly pattern: PdfDirectObject | undefined }> {
  for (const [, value] of categories.entries(resources, SHADING, COLOR_SPACE)) {
    yield { value, pattern: undefined };
  }
  for (const [, pattern] of categories.entries(resources, PATTERN, COLOR_SPACE)) {
    const found = internals.objects.deref(pattern);
    const value = found?.kind === 'dictionary' && integerIn(internals, found.entries.get(PATTERN_TYPE)) === 2 ? found.entries.get(SHADING) : undefined;
    if (value !== undefined) {
      yield { value, pattern };
    }
  }
};
