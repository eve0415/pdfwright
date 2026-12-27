import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { latin1 } from '../object/objectValues.ts';
import { forEachEntry, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** Resource names by category, each name as the Latin-1 text of its bytes. */
export type UsedNames = Map<ResourceCategory, Set<string>>;

/** What the copy of a resource dictionary keeps: in `names`, of each category content operators name, only the entries used, the default colour spaces always; in `properties`, every category whole but Properties, which keeps only the entries used. Every key that is no such category is copied as it is. */
export type Pruning = 'names' | 'properties';

const CATEGORY_LIST = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'Properties'] as const;
const CATEGORIES: ReadonlyMap<string, ResourceCategory> = new Map(CATEGORY_LIST.map(category => [category, category]));
const CATEGORY_KEYS: ReadonlyMap<ResourceCategory, Uint8Array> = new Map(CATEGORY_LIST.map(category => [category, pdfName(category).bytes]));

/** The key of a category in a resource dictionary. */
export const categoryKey = (category: ResourceCategory): Uint8Array => CATEGORY_KEYS.get(category) ?? pdfName(category).bytes;

// 8.6.5.6: the default colour spaces replace device spaces without being named, so a copy keeps them.
const DEFAULT_SPACES: ReadonlySet<string> = new Set(['DefaultGray', 'DefaultRGB', 'DefaultCMYK']);

/** Adds `name` to the names of `category` in `names`, and tells whether it was not there before. */
export const addName = (names: UsedNames, category: ResourceCategory, name: string): boolean => {
  const set = names.get(category);
  if (set === undefined) {
    names.set(category, new Set([name]));
    return true;
  }
  if (set.has(name)) {
    return false;
  }
  set.add(name);
  return true;
};

/** Values to write in place of entries of a resource dictionary's categories, by category and name as Latin-1 text. */
export type ReplacedEntries = ReadonlyMap<ResourceCategory, ReadonlyMap<string, PdfDirectObject>>;

// An entry of a category dictionary, with its place among the others.
interface CategoryEntry {
  readonly position: number;
  readonly name: Uint8Array;
  readonly value: PdfDirectObject;
}

const NO_NAMES: ReadonlySet<string> = new Set();

/** Gives the copy of a resource dictionary that `pruning` keeps of it, given the names used, with each entry `replaced` names written as the value given there. */
export type PruneResources = (
  resources: PdfDictionaryEntries,
  used: UsedNames | undefined,
  pruning: Pruning,
  replaced?: ReplacedEntries,
) => PdfDictionaryEntries;

/**
 * Makes the pruning of the resource dictionaries of one placement, with `deref` resolving their values. It returns `resources` itself when the copy would drop and replace nothing, and otherwise a new dictionary whose pruned categories, and those holding a replaced entry, are new direct dictionaries in the source's order, a pruned category left empty or that is no dictionary being left out, since no name resolves in it.
 * Any number of resource dictionaries can name one category dictionary, so its entries are read, and charged, once, after which a pruned copy of it costs the names used rather than its size.
 * A category kept whole with entries replaced has one copy, charged for every entry, that all the resource dictionaries naming the source dictionary for it hold and that takes the entries replaced for any of them, so an entry of one category must have the same replacement in each; `share` is given that copy when a second one takes it, before the entries that one replaces are written in it.
 */
export const resourcePruner = (
  deref: (value: PdfDirectObject) => PdfObject | undefined,
  share: (category: PdfDictionaryEntries) => void = () => undefined,
): PruneResources => {
  const indices = new Map<PdfDictionaryEntries, ReadonlyMap<string, CategoryEntry>>();
  const indexOf = (entries: PdfDictionaryEntries): ReadonlyMap<string, CategoryEntry> => {
    const known = indices.get(entries);
    if (known !== undefined) {
      return known;
    }
    chargeItems(entries.size);
    const index = new Map<string, CategoryEntry>();
    forEachEntry(entries, (name, value) => {
      index.set(latin1(name), { position: index.size, name, value });
    });
    indices.set(entries, index);
    return index;
  };
  const wholes = new Map<PdfDictionaryEntries, Map<ResourceCategory, PdfDictionaryEntries>>();
  const wholeCopy = (source: PdfDictionaryEntries, category: ResourceCategory, swaps: ReadonlyMap<string, PdfDirectObject>): PdfDictionaryEntries => {
    const index = indexOf(source);
    const copies = wholes.get(source) ?? new Map<ResourceCategory, PdfDictionaryEntries>();
    wholes.set(source, copies);
    let copy = copies.get(category);
    if (copy === undefined) {
      chargeItems(source.size);
      copy = new PdfDictionaryEntries(source.entries());
      copies.set(category, copy);
    } else {
      share(copy);
    }
    for (const [text, value] of swaps) {
      const entry = index.get(text);
      if (entry !== undefined) {
        copy.set(entry.name, value);
      }
    }
    return copy;
  };
  return (resources, used, pruning, replaced) => {
    const copy = new PdfDictionaryEntries();
    let changed = false;
    for (const [key, value] of resources.entries()) {
      const category = CATEGORIES.get(latin1(key));
      const pruned = pruning === 'names' || category === 'Properties';
      const swaps = category === undefined ? undefined : replaced?.get(category);
      const object = category === undefined || (!pruned && swaps === undefined) ? undefined : deref(value);
      if (category === undefined || object?.kind !== 'dictionary') {
        if (category !== undefined && pruned) {
          changed = true;
        } else {
          copy.set(key, value);
        }
        continue;
      }
      if (!pruned && swaps !== undefined) {
        changed = true;
        copy.set(key, { kind: 'dictionary', entries: wholeCopy(object.entries, category, swaps) });
        continue;
      }
      const index = indexOf(object.entries);
      const texts = new Set([...(used?.get(category) ?? NO_NAMES), ...(category === 'ColorSpace' ? DEFAULT_SPACES : NO_NAMES)]);
      const kept: Array<CategoryEntry> = [];
      for (const text of texts) {
        const entry = index.get(text);
        const swap = entry === undefined ? undefined : swaps?.get(text);
        if (entry !== undefined) {
          kept.push(swap === undefined ? entry : { ...entry, value: swap });
          changed ||= swap !== undefined;
        }
      }
      changed ||= kept.length < index.size;
      if (kept.length > 0) {
        const entries = kept.sort((left, right) => left.position - right.position).map(({ name, value }) => [name, value] as const);
        copy.set(key, { kind: 'dictionary', entries: new PdfDictionaryEntries(entries) });
      }
    }
    return changed ? copy : resources;
  };
};
