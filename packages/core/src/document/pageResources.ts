import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference, ReadonlyPdfObject } from '../object/pdfObject.ts';
import type { ObjectResolver } from './loadedPage.ts';
import type { PageEntry } from './pageTree.ts';
import type { ResourceCategory, ResourceSharing } from './resourceSharing.ts';

import { ParseError } from '../error/parseError.ts';
import { cloneDirect } from '../object/cloneObject.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

import { ancestorsOf } from './pageTree.ts';

export interface ResourceObjects extends ObjectResolver {
  get: (reference: PdfReference) => PdfObject;
  set: (reference: PdfReference, value: PdfObject) => void;
  add: (value: ReadonlyPdfObject) => PdfReference;
}

export interface ResourceContext {
  readonly objects: ResourceObjects;
  /** Which resource objects several pages of the document reach. */
  readonly sharing: ResourceSharing;
}

const RESOURCES = pdfName('Resources').bytes;

const DEFAULT_PREFIXES: Readonly<Record<ResourceCategory, string>> = {
  ExtGState: 'GS',
  ColorSpace: 'CS',
  Pattern: 'P',
  Shading: 'Sh',
  XObject: 'X',
  Font: 'F',
  Properties: 'Pr',
};

const label = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)} R`;

const dictionaryOf = (objects: ObjectResolver, reference: PdfReference): PdfDictionaryEntries => {
  const value = objects.resolve(reference.objectNumber, reference.generation);
  if (value.kind !== 'dictionary') {
    throw new ParseError(`object ${label(reference)} is not a dictionary`, 0);
  }
  return value.entries;
};

// The Resources value that applies to a page: its own, or the nearest ancestor's (7.7.3.4), with where it was found.
const resourcesEntry = (objects: ObjectResolver, entry: PageEntry): { value: PdfDirectObject; inherited: boolean } | undefined => {
  // A reference to a missing object reads as null (7.3.10), which is the same as an absent entry (7.3.7).
  const present = (value: PdfDirectObject | undefined): value is PdfDirectObject => value !== undefined && objects.deref(value)?.kind !== 'null';
  const own = dictionaryOf(objects, entry.reference).get(RESOURCES);
  if (present(own)) {
    return { value: own, inherited: false };
  }
  for (const ancestor of ancestorsOf(entry)) {
    const value = dictionaryOf(objects, ancestor).get(RESOURCES);
    if (present(value)) {
      return { value, inherited: true };
    }
  }
  return undefined;
};

const copyEntries = (entries: PdfDictionaryEntries): PdfDictionaryEntries =>
  parsedDictionaryEntries([...entries.entries()].map(([key, value]) => [key, cloneDirect(value)] as const));

// The dictionary a value names, empty when there is none; a value that is present but not a dictionary throws ParseError.
const dictionaryValue = (objects: ObjectResolver, value: PdfDirectObject | undefined, what: string): PdfDictionaryEntries => {
  const resolved = objects.deref(value);
  if (resolved === undefined || resolved.kind === 'null') {
    return parsedDictionaryEntries([]);
  }
  if (resolved.kind !== 'dictionary') {
    throw new ParseError(`${what} is not a dictionary`, 0);
  }
  return resolved.entries;
};

const asDictionary = (objects: ObjectResolver, value: PdfDirectObject | undefined, what: string): PdfDictionaryEntries =>
  copyEntries(dictionaryValue(objects, value, what));

const resourcesDictionary = (objects: ObjectResolver, page: PageEntry, found: { value: PdfDirectObject } | undefined): PdfDictionaryEntries =>
  dictionaryValue(objects, found?.value, `the Resources of page ${label(page.reference)}`);

const freeName = (taken: PdfDictionaryEntries, prefix: string): Uint8Array<ArrayBuffer> => {
  for (let ordinal = 1; ; ordinal++) {
    const name = pdfName(`${prefix}${String(ordinal)}`).bytes;
    if (!taken.has(name)) {
      return name;
    }
  }
};

interface Target {
  /** The dictionary to change, as a copy. */
  readonly entries: PdfDictionaryEntries;
  /** Stores the changed copy. */
  readonly store: (entries: PdfDictionaryEntries) => void;
}

// ISO 32000-1:2008, 7.8.3: a page's resources are the dictionary its Resources entry names, own or inherited. An indirect dictionary that other pages share is copied before it changes, so that they keep what they had.
const pageResourcesTarget = (context: ResourceContext, page: PageEntry): Target => {
  const { objects } = context;
  const found = resourcesEntry(objects, page);
  const pageEntries = (): PdfDictionaryEntries => {
    const value = objects.get(page.reference);
    if (value.kind !== 'dictionary') {
      throw new ParseError(`page ${label(page.reference)} is not a dictionary`, 0);
    }
    return value.entries;
  };
  const setOnPage = (value: PdfDirectObject): void => {
    const entries = pageEntries();
    entries.set(RESOURCES, value);
    objects.set(page.reference, { kind: 'dictionary', entries });
  };
  const reference = found?.value.kind === 'reference' ? found.value : undefined;
  const entries = copyEntries(resourcesDictionary(objects, page, found));
  const inline = (changed: PdfDictionaryEntries): void => {
    setOnPage({ kind: 'dictionary', entries: changed });
  };
  if (found === undefined || found.inherited || reference === undefined) {
    return { entries, store: inline };
  }
  if (context.sharing.resources(page, reference)) {
    return {
      entries,
      store: changed => {
        setOnPage(objects.add({ kind: 'dictionary', entries: changed }));
      },
    };
  }
  return {
    entries,
    store: changed => {
      objects.set(reference, { kind: 'dictionary', entries: changed });
    },
  };
};

export interface ResourceAddition {
  readonly category: ResourceCategory;
  readonly name: Uint8Array;
  readonly value: PdfDirectObject;
  /** Whether the page's category gave the resource this name already: it then keeps what it holds, and the resource is added only where the name has gone since. */
  readonly found?: boolean;
}

/** Adds named resources to a page; only the page, its own resources, or copies of shared ones change, and nothing does where every name was found. */
export const addPageResources = (context: ResourceContext, page: PageEntry, additions: ReadonlyArray<ResourceAddition>): void => {
  if (additions.length === 0) {
    return;
  }
  const { objects } = context;
  const resources = pageResourcesTarget(context, page);
  let resourcesChanged = false;
  for (const category of new Set(additions.map(addition => addition.category))) {
    const categoryKey = pdfName(category).bytes;
    const current = resources.entries.get(categoryKey);
    const entries = asDictionary(objects, current, `the ${category} resources of page ${label(page.reference)}`);
    const missing = additions.filter(({ category: given, name, found = false }) => given === category && !(found && entries.has(name)));
    if (missing.length === 0) {
      continue;
    }
    for (const { name, value } of missing) {
      entries.set(name, value);
    }
    const changed = { kind: 'dictionary', entries } as const;
    // A category object that no other page reaches changes in place, and the resources dictionary that names it stays as it is.
    if (current?.kind === 'reference' && !context.sharing.category(page, category, current)) {
      objects.set(current, changed);
    } else {
      resources.entries.set(categoryKey, current?.kind === 'reference' ? objects.add(changed) : changed);
      resourcesChanged = true;
    }
  }
  if (resourcesChanged) {
    resources.store(resources.entries);
  }
};

/** Names already used in a category of the page's effective resources. */
export const takenNames = (context: ResourceContext, page: PageEntry, category: ResourceCategory): PdfDictionaryEntries => {
  // Refused here as when adding, so that a caller refuses before writing any object the resource needs.
  const resources = resourcesDictionary(context.objects, page, resourcesEntry(context.objects, page));
  return asDictionary(context.objects, resources.get(pdfName(category).bytes), `the ${category} resources of page ${label(page.reference)}`);
};

/** Adds a resource under a name unused in its category and returns the name's bytes. */
export const addPageResource = (
  context: ResourceContext,
  page: PageEntry,
  request: { category: ResourceCategory; value: ReadonlyPdfObject; prefix?: string },
): Uint8Array<ArrayBuffer> => {
  const name = freeName(takenNames(context, page, request.category), request.prefix ?? DEFAULT_PREFIXES[request.category]);
  // ISO 32000-1:2008, 7.3.8.1: "All streams shall be indirect objects". A direct value, which may be borrowed, is copied only after the Resources is read, so a Resources that does not parse is refused first; storing it copies it again.
  const value = request.value.kind === 'stream' ? context.objects.add(request.value) : cloneDirect(request.value);
  addPageResources(context, page, [{ category: request.category, name, value }]);
  return name;
};
