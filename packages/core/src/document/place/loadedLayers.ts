import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { FormCatalogEdit, FormObjects, OptionalContentVersion } from '../formRecord.ts';
import type { OptionalContentGroupRecord, OptionalContentOrderRecord } from '../writeOptionalContent.ts';

import { dictionaryOf } from '../../object/objectValues.ts';
import { parsedDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../../object/pdfObject.ts';
import { defaultOrder, withoutGroups } from '../writeOptionalContent.ts';

import { registerOptionalContent } from './mergeOptionalContent.ts';

const PROPERTIES = pdfName('OCProperties').bytes;
const GROUPS = pdfName('OCGs').bytes;
const DEFAULT = pdfName('D').bytes;
const ORDER = pdfName('Order').bytes;

/** The version a created group's entries need: optional content is PDF 1.5 (ISO 32000-1:2008, 8.11.1), and the Locked array PDF 1.6 (Table 101). */
export const createdGroupVersion = (group: OptionalContentGroupRecord): OptionalContentVersion => (group.locked ? 16 : 15);

/** Registers a group created in a loaded document as a placement that carries that one group would, which keeps the file's configurations and refuses one that cannot take the group. */
export const registerCreatedGroup = (name: string, group: OptionalContentGroupRecord, objects: FormObjects): void => {
  registerOptionalContent(
    {
      used: true,
      hidden: 0,
      // ISO 32000-1:2008, Table 98: a group without an Intent has the intent View.
      groups: [{ id: 0, name, state: group.visible ? 'on' : 'off', intents: ['View'], effective: true, locked: group.locked }],
      applications: [],
      radios: [],
      originals: new Map(),
      reported: [],
      alternateConfigurations: undefined,
      order: undefined,
    },
    objects,
    () => group.reference,
  );
};

/** The groups created in a loaded document in creation order, the order the caller gave them, and the top-level Order items the document last wrote for that order. */
export interface LoadedLayers {
  readonly groups: Array<OptionalContentGroupRecord>;
  order: OptionalContentOrderRecord | undefined;
  written: ReadonlySet<PdfDirectObject>;
}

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
 * A placed group only the replaced order named stays listed, after everything else.
 */
export const orderLoadedGroups =
  (layers: LoadedLayers, order: OptionalContentOrderRecord, copies: ReadonlyMap<object, number>): FormCatalogEdit =>
  (catalog, objects) => {
    const read = (value: PdfDirectObject | undefined): PdfObject | undefined =>
      value?.kind === 'reference' ? objects.resolve(value.objectNumber, value.generation) : value;
    const properties = dictionaryOf(read(catalog.get(PROPERTIES)));
    const defaults = dictionaryOf(read(properties?.get(DEFAULT)));
    const install = (written: ReadonlySet<PdfDirectObject>) => (): void => {
      layers.order = order;
      layers.written = written;
    };
    // Without a configuration the document has no group the order could list, since registering one writes it.
    if (properties === undefined || defaults === undefined) {
      return { changed: false, installed: install(new Set()) };
    }
    const tree = defaultOrder(layers.groups, order, group => group.reference(copies));
    const dropped = [...(layers.order?.placed ?? [])].flatMap((group): Array<PdfReference> => {
      const reference = group.reference(copies);
      return reference === undefined || tree.placed.has(reference.objectNumber) ? [] : [reference];
    });
    const moved = new Set([...layers.groups.map(group => group.reference), ...dropped].map(reference => reference.objectNumber));
    for (const number of tree.placed) {
      moved.add(number);
    }
    const current = read(defaults.get(ORDER));
    const listed = read(properties.get(GROUPS));
    const held = current?.kind === 'array' ? current.items : listed?.kind === 'array' ? listed.items : [];
    const kept = withoutMoved(
      held.filter(item => !layers.written.has(item)),
      moved,
    );
    const nextDefaults = parsedDictionaryEntries([...defaults.entries()]);
    nextDefaults.set(ORDER, pdfArray([...kept, ...tree.items, ...dropped]));
    const nextProperties = parsedDictionaryEntries([...properties.entries()]);
    nextProperties.set(DEFAULT, pdfDictionary(nextDefaults));
    catalog.set(PROPERTIES, pdfDictionary(nextProperties));
    return { changed: true, installed: install(new Set(tree.items)) };
  };
