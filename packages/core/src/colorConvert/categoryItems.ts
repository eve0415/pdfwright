import type { EditedObjects } from '../document/editedObjects.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { latin1, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

// ISO 32000-1:2008, 7.8.3, Table 33: each entry of a resource dictionary but ProcSet is a category, a dictionary of named resources, which any number of resource dictionaries can name as one indirect object.
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;

type Objects = Pick<EditedObjects, 'deref'>;

/**
 * Goes through the entries of categories for a reader to which an entry matters only the first time it is met, whichever resource dictionary names its category.
 * An indirect category is gone through once, and each entry is charged as `chargeItems` charges it. A reader that meets a category again from inside its own loop over it goes on from the entry after the one it is at, and the outer loop then ends.
 */
export class CategoryWalk {
  private readonly objects: Objects;
  private readonly begun = new Map<string, Iterable<[Uint8Array, PdfDirectObject]>>();

  constructor(objects: Objects) {
    this.objects = objects;
  }

  /** The entries of category `key` of `resources` that no earlier call went through. */
  entries(resources: PdfDictionaryEntries, key: Uint8Array): Iterable<[Uint8Array, PdfDirectObject]> {
    const named = resources.get(key);
    const known = named?.kind === 'reference' ? `${latin1(key)} ${referenceKey(named)}` : undefined;
    const begun = known === undefined ? undefined : this.begun.get(known);
    if (begun !== undefined) {
      return begun;
    }
    const category = this.objects.deref(named);
    if (category?.kind !== 'dictionary') {
      return [];
    }
    chargeItems(category.entries.size);
    const entries = category.entries.entries();
    if (known !== undefined) {
      this.begun.set(known, entries);
    }
    return entries;
  }
}

/**
 * Finds the entries of one category that a reader converts, for a reader whose result for an entry depends on the ColorSpace category beside it, through the names and the DefaultRGB it holds (ISO 32000-1:2008, 8.6.5.6), and on nothing else in the resource dictionary.
 * An indirect category is searched once, and what it holds is given once for each ColorSpace category it is met with. Each entry searched and each item given again is charged as `chargeItems` charges it.
 */
export class CategoryItems<Item> {
  private readonly objects: Objects;
  private readonly key: Uint8Array;
  private readonly read: (value: PdfDirectObject) => Item | undefined;
  private readonly found = new Map<string, ReadonlyArray<Item>>();
  private readonly given = new Set<string>();

  /** `read` gives what the reader converts for a value of category `key`, or undefined for a value it leaves alone. */
  constructor(objects: Objects, key: Uint8Array, read: (value: PdfDirectObject) => Item | undefined) {
    this.objects = objects;
    this.key = key;
    this.read = read;
  }

  /** The items in the category of `resources`, or none when an earlier call gave them for the same indirect category and the same ColorSpace category. A direct ColorSpace category is taken to differ from every other. */
  take(resources: PdfDictionaryEntries): ReadonlyArray<Item> {
    const named = resources.get(this.key);
    if (named?.kind !== 'reference') {
      return this.search(named);
    }
    const category = referenceKey(named);
    const spaces = resources.get(COLOR_SPACE);
    if (spaces === undefined || spaces.kind === 'reference') {
      const context = `${category} ${spaces === undefined ? '' : referenceKey(spaces)}`;
      if (this.given.has(context)) {
        return [];
      }
      this.given.add(context);
    }
    const known = this.found.get(category);
    if (known !== undefined) {
      chargeItems(known.length);
      return known;
    }
    const items = this.search(named);
    this.found.set(category, items);
    return items;
  }

  private search(value: PdfDirectObject | undefined): ReadonlyArray<Item> {
    const category = this.objects.deref(value);
    if (category?.kind !== 'dictionary') {
      return [];
    }
    chargeItems(category.entries.size);
    const items: Array<Item> = [];
    for (const [, entry] of category.entries.entries()) {
      const item = this.read(entry);
      if (item !== undefined) {
        items.push(item);
      }
    }
    return items;
  }
}

/** The image XObjects that XObject categories name (ISO 32000-1:2008, 8.9.5, Table 89). */
export const imageItems = (objects: Objects): CategoryItems<PdfReference> =>
  new CategoryItems(objects, XOBJECT, value => {
    const image = objects.deref(value);
    return value.kind === 'reference' && image?.kind === 'stream' && nameEquals(objects.deref(image.dictionary.get(SUBTYPE)), 'Image') ? value : undefined;
  });

/** The Shading entry of `value` where it is a shading pattern (ISO 32000-1:2008, 8.7.4.1, Table 76), as the pattern holds it. */
export const patternShading = (objects: Objects, value: PdfDirectObject): PdfDirectObject | undefined => {
  const pattern = objects.deref(value);
  const type = pattern?.kind === 'dictionary' ? objects.deref(pattern.entries.get(PATTERN_TYPE)) : undefined;
  return pattern?.kind === 'dictionary' && type?.kind === 'integer' && type.value === 2 ? pattern.entries.get(SHADING) : undefined;
};

/** The indirect shadings of one kind, apart from those of the other: a mesh shading is a stream and any other a dictionary (ISO 32000-1:2008, 8.7.4.3). */
export interface ShadingItems {
  /** Those that Shading categories name. */
  readonly shadings: CategoryItems<PdfReference>;
  /** Those that the shading patterns in Pattern categories name. */
  readonly patternShadings: CategoryItems<PdfReference>;
}

/** The indirect shadings of `kind` that categories name. */
export const shadingItems = (objects: Objects, kind: 'dictionary' | 'stream'): ShadingItems => {
  const ofKind = (value: PdfDirectObject | undefined): PdfReference | undefined =>
    value?.kind === 'reference' && objects.deref(value)?.kind === kind ? value : undefined;
  return {
    shadings: new CategoryItems(objects, SHADING, ofKind),
    patternShadings: new CategoryItems(objects, PATTERN, value => ofKind(patternShading(objects, value))),
  };
};
