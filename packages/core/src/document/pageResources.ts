import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ObjectResolver } from './loadedPage.ts';
import type { PageEntry } from './pageTree.ts';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { cloneDirect } from '../object/cloneObject.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

import { ancestorsOf } from './pageTree.ts';

/** The resource dictionary categories of ISO 32000-1:2008, 7.8.3, Table 33 that map names to resources. */
export type ResourceCategory = 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'XObject' | 'Font' | 'Properties';

export interface ResourceObjects extends ObjectResolver {
  get: (reference: PdfReference) => PdfObject;
  set: (reference: PdfReference, value: PdfObject) => void;
  add: (value: PdfObject) => PdfReference;
  /** Whether the object was added since loading, so that no object of the source file names it. */
  added: (objectNumber: number) => boolean;
}

export interface ResourceContext {
  readonly objects: ResourceObjects;
  /** Every page of the document, for telling whether a resource object is shared. */
  readonly pages: ReadonlyArray<PageEntry>;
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

// What following a reference threw, by object number and generation, for the rest of one change.
type Failures = Map<string, { readonly error: unknown }>;

// The Resources value that applies to a page: its own, or the nearest ancestor's (7.7.3.4), with where it was found.
const resourcesEntry = (objects: ObjectResolver, entry: PageEntry, failures?: Failures): { value: PdfDirectObject; inherited: boolean } | undefined => {
  // A reference to a missing object reads as null (7.3.10), which is the same as an absent entry (7.3.7).
  const present = (value: PdfDirectObject | undefined): value is PdfDirectObject => {
    if (value === undefined) {
      return false;
    }
    const key = value.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : undefined;
    const known = key === undefined ? undefined : failures?.get(key);
    if (known !== undefined) {
      throw known.error;
    }
    try {
      return objects.deref(value)?.kind !== 'null';
    } catch (error: unknown) {
      if (key !== undefined) {
        failures?.set(key, { error });
      }
      throw error;
    }
  };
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

const sameReference = (left: PdfDirectObject | undefined, right: PdfReference): boolean =>
  left?.kind === 'reference' && left.objectNumber === right.objectNumber && left.generation === right.generation;

// The Resources value that applies to each page other than `page`, or DAMAGED for a page whose Resources does not parse; as when reading that page, no ancestor's Resources applies to it instead. Pages are read as the values are asked for and each is read once for one change, and an object that does not parse is parsed once however many pages name it.
const DAMAGED = Symbol('damaged');
type OtherResource = PdfDirectObject | typeof DAMAGED;
type OtherResources = () => Generator<OtherResource, void>;

const otherPagesResources = (context: ResourceContext, page: PageEntry): OtherResources => {
  const failures: Failures = new Map();
  const read = (other: PageEntry): OtherResource | undefined => {
    try {
      return resourcesEntry(context.objects, other, failures)?.value;
    } catch (error: unknown) {
      if (!(error instanceof ParseError) || error instanceof GenerationMismatchError) {
        throw error;
      }
      return DAMAGED;
    }
  };
  const values: Array<OtherResource> = [];
  let position = 0;
  return function* known() {
    yield* values;
    while (position < context.pages.length) {
      const other = context.pages[position++];
      const value = other === undefined || other.reference.objectNumber === page.reference.objectNumber ? undefined : read(other);
      if (value !== undefined) {
        values.push(value);
        yield value;
      }
    }
  };
};

// Whether a page other than the one changed reaches `reference` as its Resources or as one category of them.
interface Sharing {
  readonly reference: PdfReference;
  /** The category key, when the question is about one category of the resources. */
  readonly category?: Uint8Array;
}

const sharedWithOtherPages = (context: ResourceContext, others: OtherResources, { reference, category }: Sharing): boolean =>
  others().some(value => {
    if (category === undefined) {
      return value !== DAMAGED && sameReference(value, reference);
    }
    // Resources that do not parse may still name a category object of the file, so it is treated as shared and copied rather than changed; they cannot name an object added since loading, such as that copy.
    if (value === DAMAGED) {
      return !context.objects.added(reference.objectNumber);
    }
    // Content interpretation reads the dictionary of a stream given as Resources, so its categories count as shared too.
    const resources = context.objects.deref(value);
    const entries = resources?.kind === 'stream' ? resources.dictionary : resources?.kind === 'dictionary' ? resources.entries : undefined;
    return sameReference(entries?.get(category), reference);
  });

const freeName = (taken: PdfDictionaryEntries, prefix: string): Uint8Array => {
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
const pageResourcesTarget = (context: ResourceContext, page: PageEntry, others: OtherResources): Target => {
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
  if (sharedWithOtherPages(context, others, { reference })) {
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
}

/** Adds named resources to a page; only the page, its own resources, or copies of shared ones change. */
export const addPageResources = (context: ResourceContext, page: PageEntry, additions: ReadonlyArray<ResourceAddition>): void => {
  if (additions.length === 0) {
    return;
  }
  const { objects } = context;
  const others = otherPagesResources(context, page);
  const resources = pageResourcesTarget(context, page, others);
  let resourcesChanged = false;
  for (const category of new Set(additions.map(addition => addition.category))) {
    const categoryKey = pdfName(category).bytes;
    const current = resources.entries.get(categoryKey);
    const entries = asDictionary(objects, current, `the ${category} resources of page ${label(page.reference)}`);
    for (const addition of additions) {
      if (addition.category === category) {
        entries.set(addition.name, addition.value);
      }
    }
    const changed = { kind: 'dictionary', entries } as const;
    // A category object that no other page reaches changes in place, and the resources dictionary that names it stays as it is.
    if (current?.kind === 'reference' && !sharedWithOtherPages(context, others, { reference: current, category: categoryKey })) {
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
  request: { category: ResourceCategory; value: PdfObject; prefix?: string },
): Uint8Array => {
  const name = freeName(takenNames(context, page, request.category), request.prefix ?? DEFAULT_PREFIXES[request.category]);
  // ISO 32000-1:2008, 7.3.8.1: "All streams shall be indirect objects".
  const value = request.value.kind === 'stream' ? context.objects.add(request.value) : request.value;
  addPageResources(context, page, [{ category: request.category, name, value }]);
  return name;
};
