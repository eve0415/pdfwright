import type { InlineImage } from '../content/contentOperations.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';

import { latin1 } from '../object/objectValues.ts';
import { forEachEntry, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** A category of a resource dictionary that content operators name entries of (ISO 32000-1:2008, 7.8.3, Table 33). */
export type ResourceCategory = 'XObject' | 'Font' | 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'Properties';

/** Resource names by category, each name as the Latin-1 text of its bytes. */
export type UsedNames = Map<ResourceCategory, Set<string>>;

/** What the copy of a resource dictionary keeps: in `names`, of each category content operators name, only the entries used, the default colour spaces always; in `properties`, every category whole but Properties, which keeps only the entries used. Every key that is no such category is copied as it is. */
export type Pruning = 'names' | 'properties';

const CATEGORY_LIST = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'Properties'] as const;
const CATEGORIES: ReadonlyMap<string, ResourceCategory> = new Map(CATEGORY_LIST.map(category => [category, category]));
const CATEGORY_KEYS: ReadonlyMap<ResourceCategory, Uint8Array> = new Map(CATEGORY_LIST.map(category => [category, pdfName(category).bytes]));

/** The key of a category in a resource dictionary. */
export const categoryKey = (category: ResourceCategory): Uint8Array => CATEGORY_KEYS.get(category) ?? pdfName(category).bytes;

// The operators whose first operand names a resource, with its category.
const FIRST_OPERAND: ReadonlyMap<string, ResourceCategory> = new Map([
  ['Do', 'XObject'],
  ['Tf', 'Font'],
  ['gs', 'ExtGState'],
  ['sh', 'Shading'],
]);

// 8.6.8, Table 74: cs and CS take these names as the colour space family itself, not as a ColorSpace resource.
const FAMILIES: ReadonlySet<string> = new Set(['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Pattern']);

// 8.9.7, Table 93: an inline image's ColorSpace entry names a colour space in the ColorSpace resources unless it names one of these families, written in full or as an abbreviation of Table 94, which "always identify the corresponding colour spaces directly".
const INLINE_FAMILIES: ReadonlySet<string> = new Set(['G', 'RGB', 'CMYK', 'I', 'DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Indexed']);
const INLINE_SPACE_KEYS: ReadonlySet<string> = new Set(['CS', 'ColorSpace']);

// 8.6.5.6: the default colour spaces replace device spaces without being named, so a copy keeps them.
const DEFAULT_SPACES: ReadonlySet<string> = new Set(['DefaultGray', 'DefaultRGB', 'DefaultCMYK']);

/**
 * Calls `use` with the category and name of each resource an operation looks up, given its operator and its checked operands (ISO 32000-1:2008, 7.8.3): Do an XObject, Tf a font, gs a graphics state parameter dictionary, sh a shading, cs and CS a colour space unless the name is a family (8.6.8, Table 74), scn and SCN a pattern by their last operand, BDC and DP a property list by name (14.6, Table 320), and an inline image a colour space by its ColorSpace entry, abbreviated or not, unless the name is a family or its abbreviation (8.9.7, Tables 93 and 94).
 */
export const forEachNameUse = (
  operator: string,
  values: ReadonlyArray<PdfDirectObject>,
  image: InlineImage<MemoryStreamBytes> | undefined,
  use: (category: ResourceCategory, name: Uint8Array) => void,
): void => {
  const first = FIRST_OPERAND.get(operator);
  const head = values[0];
  if (first !== undefined) {
    if (head?.kind === 'name') {
      use(first, head.bytes);
    }
  } else if (operator === 'cs' || operator === 'CS') {
    if (head?.kind === 'name' && !FAMILIES.has(latin1(head.bytes))) {
      use('ColorSpace', head.bytes);
    }
  } else if (operator === 'scn' || operator === 'SCN') {
    const last = values.at(-1);
    if (last?.kind === 'name') {
      use('Pattern', last.bytes);
    }
  } else if (operator === 'BDC' || operator === 'DP') {
    const second = values[1];
    if (second?.kind === 'name') {
      use('Properties', second.bytes);
    }
  } else if (image !== undefined) {
    const { parameters } = image;
    for (let index = 0; index + 1 < parameters.length; index += 2) {
      const key = parameters[index];
      const value = parameters[index + 1];
      if (key?.kind === 'name' && INLINE_SPACE_KEYS.has(latin1(key.bytes)) && value?.kind === 'name' && !INLINE_FAMILIES.has(latin1(value.bytes))) {
        use('ColorSpace', value.bytes);
      }
    }
  }
};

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
