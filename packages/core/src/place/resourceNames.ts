import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { latin1 } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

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

/** The copy of a resource dictionary that `pruning` keeps of it, given the names used, with `deref` resolving its values and each entry `replaced` names written as the value given there: `resources` itself when the copy would drop and replace nothing, and otherwise a new dictionary whose pruned categories, and those holding a replaced entry, are new direct dictionaries in the source's order, a pruned category left empty or that is no dictionary being left out, since no name resolves in it. */
export const prunedResources = (
  resources: PdfDictionaryEntries,
  used: UsedNames | undefined,
  pruning: Pruning,
  deref: (value: PdfDirectObject) => PdfObject | undefined,
  replaced?: ReplacedEntries,
): PdfDictionaryEntries => {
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
    const names = used?.get(category);
    const kept = new PdfDictionaryEntries();
    for (const [name, entry] of object.entries.entries()) {
      const text = latin1(name);
      const swap = swaps?.get(text);
      if (pruned && names?.has(text) !== true && !(category === 'ColorSpace' && DEFAULT_SPACES.has(text))) {
        changed = true;
      } else if (swap === undefined) {
        kept.set(name, entry);
      } else {
        kept.set(name, swap);
        changed = true;
      }
    }
    if (kept.size > 0 || !pruned) {
      copy.set(key, { kind: 'dictionary', entries: kept });
    }
  }
  return changed ? copy : resources;
};
