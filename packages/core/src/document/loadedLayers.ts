import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { FormCatalogEdit, FormCatalogObjects, OptionalContentVersion, PlacedGroupRecord } from './formRecord.ts';
import type { OptionalContentGroupRecord, OptionalContentOrderRecord } from './writeOptionalContent.ts';

import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { dictionaryOf, nameOf } from '../object/objectValues.ts';
import { parsedDictionaryEntries, repeatsKeys } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfString } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { VALUE_WEIGHT } from '../parse/parseObject.ts';

import { defaultOrder, pushAll, withoutGroups } from './writeOptionalContent.ts';

// This module adds one plain group at a time and stays apart from the merge of a placement's optional content in place/, so that loading a document bundles no page copier.

const PROPERTIES = pdfName('OCProperties').bytes;
const GROUPS = pdfName('OCGs').bytes;
const DEFAULT = pdfName('D').bytes;
const CONFIGS = pdfName('Configs').bytes;
const NAME = pdfName('Name').bytes;
const INTENT = pdfName('Intent').bytes;
const ON = pdfName('ON').bytes;
const OFF = pdfName('OFF').bytes;
const LOCKED = pdfName('Locked').bytes;
const ORDER = pdfName('Order').bytes;
const USAGE = pdfName('Usage').bytes;

type Read = (value: PdfDirectObject | undefined) => PdfObject | undefined;

const conflict = (detail: string): never => {
  throw new UnsupportedFeatureError(detail, 'optional-content-conflict');
};

// Reads a value the configuration names; one that does not parse cannot be extended.
const reader =
  (objects: FormCatalogObjects): Read =>
  value => {
    if (value?.kind !== 'reference') {
      return value;
    }
    try {
      const object = objects.resolve(value.objectNumber, value.generation);
      return object.kind === 'null' ? undefined : object;
    } catch (error: unknown) {
      if (error instanceof ParseError) {
        return conflict("the file's optional content configuration cannot be read");
      }
      throw error;
    }
  };

const itemsOf = (read: Read, value: PdfDirectObject | undefined): ReadonlyArray<PdfDirectObject> => {
  const array = read(value);
  if (array !== undefined && array.kind !== 'array') {
    return conflict("the file's optional content configuration has a value that is not an array");
  }
  const items = array?.items ?? [];
  currentMeter().charge(items.length * VALUE_WEIGHT);
  return items;
};

const entriesOf = (read: Read, value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined => {
  const object = read(value);
  if (object === undefined) {
    return undefined;
  }
  // A key written twice has no one value to extend (7.3.7).
  return object.kind === 'dictionary' && !repeatsKeys(object.entries)
    ? object.entries
    : conflict("the file's optional content configuration has a dictionary that cannot be extended");
};

// ISO 32000-1:2008, Table 101, Intent: a configuration that considers neither the View intent nor All ignores the state of a group with the intent View, which a created group has (Table 98).
const considersView = (read: Read, configuration: PdfDictionaryEntries): boolean => {
  const intent = read(configuration.get(INTENT));
  const names = intent === undefined ? ['View'] : intent.kind === 'array' ? intent.items.map(item => nameOf(read(item))) : [nameOf(intent)];
  return names.includes('View') || names.includes('All');
};

// Whether the configuration names the object number already. Such a reference reads as null while no object has the number (7.3.10), and would come to mean the created group.
const mentions = (read: Read, configuration: PdfDirectObject | undefined, number: number): boolean => {
  const pending = [configuration];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (item?.kind === 'reference') {
      if (item.objectNumber === number) {
        return true;
      }
      if (visited.has(item.objectNumber)) {
        continue;
      }
      visited.add(item.objectNumber);
    }
    const value = read(item);
    const members = value?.kind === 'array' ? value.items : value?.kind === 'dictionary' ? [...value.entries.entries()].map(([, member]) => member) : [];
    currentMeter().charge(members.length * VALUE_WEIGHT);
    for (const member of members) {
      pending.push(member);
    }
  }
  return false;
};

const append = (read: Read, entries: PdfDictionaryEntries, key: Uint8Array, group: PdfReference): void => {
  entries.set(key, pdfArray([...itemsOf(read, entries.get(key)), group]));
};

/** The version a created group's entries need: optional content is PDF 1.5 (ISO 32000-1:2008, 8.11.1), and the Locked array PDF 1.6 (Table 101). */
export const createdGroupVersion = (group: OptionalContentGroupRecord): OptionalContentVersion => (group.locked ? 16 : 15);

/**
 * Lists a created group in a loaded document's OCProperties (ISO 32000-1:2008, 8.11.4.2 and 8.11.4.3, Tables 100 and 101): in OCGs, in the ON or OFF array of every configuration, in the default one's Locked, and in each Order there is.
 * A file without a default configuration gains one, whose Order lists every group. `separate` is called when another group's dictionary equals the created one's, which some readers would take for the same group.
 */
export const listCreatedGroup =
  (group: OptionalContentGroupRecord, separate: () => void): FormCatalogEdit =>
  (catalog, objects) => {
    const read = reader(objects);
    if (repeatsKeys(catalog)) {
      conflict('the document catalog writes a key twice');
    }
    const { reference } = group;
    if (mentions(read, catalog.get(PROPERTIES), reference.objectNumber)) {
      conflict("the file's optional content configuration names an absent object");
    }
    const properties = parsedDictionaryEntries([...(entriesOf(read, catalog.get(PROPERTIES))?.entries() ?? [])]);
    const listed = itemsOf(read, properties.get(GROUPS));
    const own = read(reference);
    if (own !== undefined && listed.some(item => item.kind === 'reference' && deepEqual(read(item) ?? { kind: 'null' }, own, 'lenient'))) {
      separate();
    }
    const state = (configuration: PdfDictionaryEntries): PdfDictionaryEntries => {
      if (!considersView(read, configuration)) {
        conflict('a configuration of the file ignores the View intent, which a created group has');
      }
      const next = parsedDictionaryEntries([...configuration.entries()]);
      // First, since Poppler reads such an array only up to a member that is not a reference.
      const states = group.visible ? ON : OFF;
      next.set(states, pdfArray([reference, ...itemsOf(read, next.get(states))]));
      if (read(next.get(ORDER)) === undefined) {
        // An entry that reads as null is no entry (7.3.7), and a later merge tests for the key.
        next.delete(ORDER);
      } else {
        append(read, next, ORDER, reference);
      }
      return next;
    };
    // ISO 19005-2:2011, 6.9 requires the Name that Table 101 makes optional.
    const initial = parsedDictionaryEntries([
      [NAME, pdfString(new TextEncoder().encode('Default'))],
      [ORDER, pdfArray([...listed])],
    ]);
    const defaults = state(entriesOf(read, properties.get(DEFAULT)) ?? initial);
    if (group.locked) {
      append(read, defaults, LOCKED, reference);
    }
    const alternates = itemsOf(read, properties.get(CONFIGS)).map(item =>
      pdfDictionary(state(entriesOf(read, item) ?? conflict('an alternate configuration of the file is missing'))),
    );
    properties.set(GROUPS, pdfArray([...listed, reference]));
    properties.set(DEFAULT, pdfDictionary(defaults));
    if (alternates.length > 0) {
      properties.set(CONFIGS, pdfArray(alternates));
    }
    catalog.set(PROPERTIES, pdfDictionary(properties));
    return { changed: true, installed: () => undefined };
  };

/** Sets a created group's dictionary apart from an equal one with an empty Usage dictionary of its own, an indirect object (ISO 32000-1:2008, Table 98), whose every entry Table 102 makes optional. */
export const separatedGroup = (group: PdfObject, usage: PdfReference): PdfDirectObject => {
  const entries = parsedDictionaryEntries([...(dictionaryOf(group)?.entries() ?? [])]);
  entries.set(USAGE, usage);
  return pdfDictionary(entries);
};

/** What a loaded document last wrote for the order a caller gave its layers. */
export interface WrittenOrder {
  readonly order: OptionalContentOrderRecord;
  /** The top-level Order items written for it. */
  readonly items: ReadonlySet<PdfDirectObject>;
  /** The placed groups this order or one before it names. */
  readonly placed: ReadonlySet<PlacedGroupRecord>;
  /** Those of them the file held when the order was written. */
  readonly listed: ReadonlySet<PlacedGroupRecord>;
}

/** The groups created in a loaded document in creation order, and the order in force. */
export interface LoadedLayers {
  readonly groups: Array<OptionalContentGroupRecord>;
  written: WrittenOrder | undefined;
}

/** Whether content has written a placed group the order names since the order was written, so that it has a place in the tree to take. */
export const orderAwaits = ({ written }: LoadedLayers, copies: ReadonlyMap<object, number>): boolean =>
  written !== undefined && [...written.order.placed].some(group => !written.listed.has(group) && group.reference(copies) !== undefined);

// The depth of Order arrays `listOptionalContent` reads.
const MAX_ORDER_DEPTH = 32;

// An Order item with the arrays and labels it reaches through references written in place, when it names a moved group; undefined when it names none, so that the file's own item stays as written.
const naming = (read: Read, item: PdfDirectObject, moved: ReadonlySet<number>, depth = 0): PdfDirectObject | undefined => {
  if (item.kind === 'reference' && moved.has(item.objectNumber)) {
    return item;
  }
  const value = item.kind === 'reference' ? read(item) : item;
  if (value?.kind !== 'array' || depth === MAX_ORDER_DEPTH) {
    return undefined;
  }
  currentMeter().charge(value.items.length * VALUE_WEIGHT);
  const named = value.items.map(nested => naming(read, nested, moved, depth + 1));
  if (named.every(nested => nested === undefined)) {
    return undefined;
  }
  return pdfArray(
    value.items.map((nested, index): PdfDirectObject => {
      const label = index === 0 && nested.kind === 'reference' ? read(nested) : undefined;
      return named[index] ?? (label?.kind === 'string' ? label : nested);
    }),
  );
};

// The items without the moved groups; an item that names none is kept as written.
const withoutMoved = (read: Read, items: ReadonlyArray<PdfDirectObject>, moved: ReadonlySet<number>): ReadonlyArray<PdfDirectObject> => {
  const kept: Array<PdfDirectObject> = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const named = item === undefined ? undefined : naming(read, item, moved);
    if (item === undefined || named === undefined) {
      pushAll(kept, item === undefined ? [] : [item]);
    } else if (named.kind !== 'array') {
      // ISO 32000-1:2008, 8.11.4.3, Table 101: an array without a label after a group nests under it, and takes the place of a group that moves.
      const next = items[index + 1];
      const children = read(next);
      const [head] = children?.kind === 'array' ? children.items : [];
      if (next !== undefined && children?.kind === 'array' && read(head)?.kind !== 'string') {
        const nested = naming(read, next, moved);
        pushAll(kept, withoutGroups(nested?.kind === 'array' ? nested.items : children.items, moved));
        index++;
      }
    } else if (named.items[0]?.kind === 'string') {
      pushAll(kept, withoutGroups([named], moved));
    } else {
      const rest = withoutGroups(named.items, moved);
      pushAll(kept, rest.length === 0 ? [] : [pdfArray(rest)]);
    }
  }
  return kept;
};

/**
 * Writes the default configuration's Order of a loaded document (ISO 32000-1:2008, 8.11.4.3, Table 101) for `order`: the items it holds beside those written for the order this one replaces, then the order tree and the created groups it does not name.
 * A placed group only an earlier order named stays listed, after everything else.
 */
export const orderLoadedGroups =
  (layers: LoadedLayers, order: OptionalContentOrderRecord, copies: ReadonlyMap<object, number>): FormCatalogEdit =>
  (catalog, objects) => {
    const read = reader(objects);
    const properties = dictionaryOf(read(catalog.get(PROPERTIES)));
    const defaults = dictionaryOf(read(properties?.get(DEFAULT)));
    const placed = new Set([...(layers.written?.placed ?? []), ...order.placed]);
    const listed = new Set([...placed].filter(group => group.reference(copies) !== undefined));
    const install = (items: ReadonlySet<PdfDirectObject>) => (): void => {
      layers.written = { order, items, placed, listed };
    };
    // Without a configuration the document has no group the order could list, since registering one writes it.
    if (properties === undefined || defaults === undefined) {
      return { changed: false, installed: install(new Set()) };
    }
    const tree = defaultOrder(layers.groups, order, group => group.reference(copies));
    const dropped = [...listed].flatMap((group): Array<PdfReference> => {
      const reference = order.placed.has(group) ? undefined : group.reference(copies);
      return reference === undefined ? [] : [reference];
    });
    const moved = new Set([...layers.groups.map(group => group.reference), ...dropped].map(reference => reference.objectNumber));
    for (const number of tree.placed) {
      moved.add(number);
    }
    const current = read(defaults.get(ORDER));
    const all = read(properties.get(GROUPS));
    const held = current?.kind === 'array' ? current.items : all?.kind === 'array' ? all.items : [];
    const kept = withoutMoved(
      read,
      held.filter(item => layers.written?.items.has(item) !== true),
      moved,
    );
    const nextDefaults = parsedDictionaryEntries([...defaults.entries()]);
    nextDefaults.set(ORDER, pdfArray([...kept, ...tree.items, ...dropped]));
    const nextProperties = parsedDictionaryEntries([...properties.entries()]);
    nextProperties.set(DEFAULT, pdfDictionary(nextDefaults));
    catalog.set(PROPERTIES, pdfDictionary(nextProperties));
    return { changed: true, installed: install(new Set([...tree.items, ...dropped])) };
  };
