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

import { defaultOrder, withoutGroups } from './writeOptionalContent.ts';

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
    const properties = parsedDictionaryEntries([...(entriesOf(read, catalog.get(PROPERTIES))?.entries() ?? [])]);
    const listed = itemsOf(read, properties.get(GROUPS));
    const own = read(reference);
    if (own !== undefined && listed.some(item => item.kind === 'reference' && deepEqual(read(item) ?? { kind: 'null' }, own, 'strict'))) {
      separate();
    }
    const state = (configuration: PdfDictionaryEntries): PdfDictionaryEntries => {
      if (!considersView(read, configuration)) {
        conflict('a configuration of the file ignores the View intent, which a created group has');
      }
      const next = parsedDictionaryEntries([...configuration.entries()]);
      append(read, next, group.visible ? ON : OFF, reference);
      if (read(next.get(ORDER)) !== undefined) {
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

// Whether an Order item names one of the groups, itself or in the arrays nested directly in it.
const names = (item: PdfDirectObject, groups: ReadonlySet<number>): boolean =>
  item.kind === 'reference' ? groups.has(item.objectNumber) : item.kind === 'array' && item.items.some(nested => names(nested, groups));

// The items without the moved groups. Those before the first one that names such a group are kept as written, whatever they nest; the merge and this module add only at the end.
const withoutMoved = (items: ReadonlyArray<PdfDirectObject>, moved: ReadonlySet<number>): ReadonlyArray<PdfDirectObject> => {
  const first = items.findIndex(item => names(item, moved));
  if (first === -1) {
    return items;
  }
  // The array of a group's children is read with the group before it (Table 101).
  const start = first > 0 && items[first]?.kind === 'array' && items[first - 1]?.kind === 'reference' ? first - 1 : first;
  return [...items.slice(0, start), ...withoutGroups(items.slice(start), moved)];
};

/**
 * Writes the default configuration's Order of a loaded document (ISO 32000-1:2008, 8.11.4.3, Table 101) for `order`: the items it holds beside those written for the order this one replaces, then the order tree and the created groups it does not name.
 * A placed group only an earlier order named stays listed, after everything else.
 */
export const orderLoadedGroups =
  (layers: LoadedLayers, order: OptionalContentOrderRecord, copies: ReadonlyMap<object, number>): FormCatalogEdit =>
  (catalog, objects) => {
    const read = (value: PdfDirectObject | undefined): PdfObject | undefined =>
      value?.kind === 'reference' ? objects.resolve(value.objectNumber, value.generation) : value;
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
