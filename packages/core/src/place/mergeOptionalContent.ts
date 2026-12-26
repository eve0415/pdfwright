import type { OptionalContentConfiguration, OptionalContentObjects } from '../content/optionalContent.ts';
import type { OrderNode } from '../content/optionalContentOrder.ts';
import type { FormCatalogObjects, FormCatalogUpdate, FormObjects, PlacementReport } from '../document/formRecord.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PageCopy } from './copyPage.ts';

import { checkOptionalContentEntries, readOptionalContentConfiguration } from '../content/optionalContent.ts';
import { readOptionalContentOrder } from '../content/optionalContentOrder.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { versionNumber } from '../document/readStructure.ts';
import { unreadable } from '../error/unreadable.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { decodeTextString, utf8Marked } from '../metadata/documentInfo.ts';
import { dictionaryOf, latin1, nameOf, referenceKey } from '../object/objectValues.ts';
import { parsedDictionaryEntries, repeatsKeys } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

import { groupValue } from './groupValue.ts';
import { layerArray, layerArrayLength } from './layerArray.ts';
import { chargedNameText, oncePerObject } from './oncePerObject.ts';
import { placementHostOf } from './placementHost.ts';

const key = (name: string): Uint8Array => pdfName(name).bytes;
const ROOT = key('Root');
const PROPERTIES = key('OCProperties');
const GROUPS = key('OCGs');
const DEFAULT = key('D');
const CONFIGS = key('Configs');
const OC = key('OC');
const TYPE = key('Type');
const NAME = key('Name');
const INTENT = key('Intent');
const BASE = key('BaseState');
const ON = key('ON');
const OFF = key('OFF');
const ORDER = key('Order');
const LOCKED = key('Locked');
const RADIO = key('RBGroups');
const AS = key('AS');
const EVENT = key('Event');
const CATEGORY = key('Category');
const VERSION = key('Version');
const USAGE = key('Usage');

type Read = (value: PdfDirectObject | undefined) => PdfObject | undefined;
type Intent = OptionalContentConfiguration['intents'];
type State = 'on' | 'off';
type Name = Extract<PdfDirectObject, { kind: 'name' }>;

interface Group {
  readonly id: number;
  readonly name: string;
  readonly state: State;
  readonly intents: ReadonlyArray<string>;
  readonly effective: boolean;
  readonly locked: boolean;
}

interface Application<T> {
  readonly event: Name;
  readonly categories: ReadonlyArray<Name>;
  readonly signature: string;
  readonly groups: ReadonlyArray<T>;
}

interface Radio {
  readonly identity: object;
  readonly groups: ReadonlyArray<number>;
}

/** The source default configuration's Order tree, with the copy id of each carried group by object number and generation. */
interface PlacedOrder {
  readonly nodes: ReadonlyArray<OrderNode>;
  readonly ids: ReadonlyMap<string, number>;
}

/** The layer data a form needs when it is written, by copy id. */
export interface PlacedOptionalContent {
  readonly used: boolean;
  readonly hidden: number;
  readonly groups: ReadonlyArray<Group>;
  readonly applications: ReadonlyArray<Application<number>>;
  readonly radios: ReadonlyArray<Radio>;
  readonly originals: ReadonlyMap<number, PdfReference>;
  /** Every reached group in source catalog order, as the placement reports it but for its target handle, with the copy id that keys its reuse and its handle. */
  readonly reported: ReadonlyArray<Omit<PlacementReport['optionalContent']['groups'][number], 'target'> & { readonly id: number }>;
  /** Undefined when the caller does not ask for it. */
  readonly alternateConfigurations: number | undefined;
  /** The Order tree a 'merge-all' placement carries; undefined for any other placement and for a source configuration without Order. */
  readonly order: PlacedOrder | undefined;
}

const refuse = (): never => {
  throw new UnsupportedFeatureError('the source page uses optional content that cannot be placed', 'optional-content');
};

const conflict = (detail: string): never => {
  throw new UnsupportedFeatureError(detail, 'optional-content-conflict');
};

const view: ReadonlySet<string> = new Set(['View']);
const events: ReadonlySet<string> = new Set(['View', 'Print', 'Export']);
const categories: ReadonlySet<string> = new Set(['View', 'Print', 'Export', 'Zoom', 'User', 'Language']);

const reader =
  (objects: OptionalContentObjects, failed: () => never): Read =>
  value => {
    if (value?.kind !== 'reference') {
      return value;
    }
    if (objects.generationOf(value.objectNumber) !== value.generation) {
      return undefined;
    }
    try {
      const read = objects.resolve(value.objectNumber, value.generation);
      return read.kind === 'null' ? undefined : read;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return failed();
    }
  };

const items = (read: Read, value: PdfDirectObject | undefined, failed: () => never): ReadonlyArray<PdfDirectObject> => {
  const array = read(value);
  if (array === undefined) {
    return [];
  }
  if (array.kind !== 'array') {
    return failed();
  }
  currentMeter().charge(array.items.length * VALUE_WEIGHT);
  return array.items;
};

const references = (values: ReadonlyArray<PdfDirectObject>): Array<PdfReference> => values.filter(value => value.kind === 'reference');

const configuration = (
  objects: OptionalContentObjects,
  catalog: PdfDictionaryEntries | undefined,
  failed: () => never,
  checkCatalog = true,
): OptionalContentConfiguration | undefined => {
  const value = readOptionalContentConfiguration(objects, catalog?.get(PROPERTIES));
  if (value !== undefined && (!value.readable || !value.complete || value.repeated || (checkCatalog && catalog !== undefined && repeatsKeys(catalog)))) {
    return failed();
  }
  return value;
};

// Some readers stop reading ON or OFF at its first member that is not a listed group.
const checkSourceStates = (read: Read, defaults: PdfDictionaryEntries | undefined, config: OptionalContentConfiguration | undefined): void => {
  for (const entry of [ON, OFF]) {
    let invalid = false;
    for (const item of items(read, defaults?.get(entry), refuse)) {
      const listed = item.kind === 'reference' && config?.states.has(referenceKey(item)) === true;
      const group = listed ? dictionaryOf(read(item)) : undefined;
      if (group === undefined || nameOf(read(group.get(TYPE))) !== 'OCG') {
        invalid = true;
      } else if (invalid) {
        conflict('a source state array names an unlisted group before a listed group');
      }
    }
  }
};

const applies = (group: ReadonlyArray<string>, configured: Intent): boolean => configured === 'all' || group.some(intent => configured.has(intent));

// ISO 32000-1:2008, 8.11.2.3 and Table 98: a group is considered only when its intent matches the configuration's. The reader holds the text of each name object once, however many groups or configurations name it.
const intentReader = (read: Read): ((entries: PdfDictionaryEntries) => Array<string>) => {
  const textOf = oncePerObject(read, chargedNameText);
  return entries => {
    const intent = entries.get(INTENT);
    const name = textOf(intent);
    if (name !== undefined) {
      return [name];
    }
    const value = read(intent);
    return value?.kind === 'array' ? items(read, value, refuse).flatMap(item => textOf(item) ?? []) : ['View'];
  };
};

const signature = (event: Name, categories: ReadonlyArray<Name>): string =>
  JSON.stringify([latin1(event.bytes), [...new Set(categories.map(category => latin1(category.bytes)))].toSorted((left, right) => left.localeCompare(right))]);

interface ConfigApplication extends Application<PdfReference> {
  readonly index: number;
  readonly entries: PdfDictionaryEntries;
  readonly items: ReadonlyArray<PdfDirectObject>;
}

// ISO 32000-1:2008, 8.11.4.4 and Table 103: an omitted OCGs array affects no group.
// An OCGs array that many applications name is read once, and of those with one signature only the first is returned, since the rest apply nothing more.
const applications = (read: Read, values: ReadonlyArray<PdfDirectObject>, failed: () => never): Array<ConfigApplication> => {
  const known = new Map<ReadonlyArray<PdfDirectObject>, { readonly groups: ReadonlyArray<PdfReference>; readonly signatures: Set<string> }>();
  return values.flatMap((item, index) => {
    const entries = dictionaryOf(read(item));
    if (entries === undefined || repeatsKeys(entries)) {
      return failed();
    }
    const array = read(entries.get(GROUPS));
    if (array === undefined) {
      return [];
    }
    if (array.kind !== 'array') {
      return failed();
    }
    const list = known.get(array.items) ?? { groups: references(items(read, array, failed)), signatures: new Set() };
    known.set(array.items, list);
    const { groups, signatures } = list;
    if (groups.length === 0) {
      return [];
    }
    const event = read(entries.get(EVENT));
    const named = items(read, entries.get(CATEGORY), failed).map(item => {
      const category = read(item);
      return category?.kind === 'name' && categories.has(nameOf(category) ?? '') ? category : failed();
    });
    if (event?.kind !== 'name' || !events.has(nameOf(event) ?? '') || named.length === 0) {
      return failed();
    }
    const applied = signature(event, named);
    if (signatures.has(applied)) {
      return [];
    }
    signatures.add(applied);
    return [{ index, entries, items: array.items, event, categories: named, signature: applied, groups }];
  });
};

const targetFailure = (): never => conflict('the target optional content configuration cannot be merged');
const defaultEntries = (read: Read, properties: PdfDictionaryEntries | undefined): PdfDictionaryEntries | undefined =>
  dictionaryOf(read(properties?.get(DEFAULT)));

// References to absent objects read as null (ISO 32000-1:2008, 7.3.10).
// Allocating a new number must not turn an existing configuration entry into a reference to that object.
const checkTargetReference = (objects: OptionalContentObjects, value: PdfDirectObject | undefined, firstNewObject: number): void => {
  if (value?.kind === 'reference' && (value.objectNumber >= firstNewObject || objects.generationOf(value.objectNumber) === undefined)) {
    conflict('the target optional content configuration names an absent object');
  }
};

const checkTargetReferences = (
  objects: OptionalContentObjects,
  read: Read,
  pending: Array<PdfDirectObject>,
  visited: Set<string>,
  firstNewObject: number,
): void => {
  while (pending.length > 0) {
    const item = pending.pop();
    if (item?.kind === 'reference') {
      checkTargetReference(objects, item, firstNewObject);
      const key = referenceKey(item);
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
    }
    const value = read(item);
    if (value?.kind === 'array') {
      for (const member of items(read, value, targetFailure)) {
        pending.push(member);
      }
    } else if (value?.kind === 'dictionary') {
      for (const [, member] of value.entries.entries()) {
        currentMeter().charge(VALUE_WEIGHT);
        pending.push(member);
      }
    }
  }
};

interface TargetApplication {
  readonly index: number;
  readonly entries: PdfDictionaryEntries;
  readonly groups: ArrayObject;
}

interface TargetIndex {
  catalogValue: PdfDirectObject | undefined;
  readonly catalogRepeated: boolean;
  readonly dependencies: Set<number>;
  readonly watch: { readonly revision: number } | undefined;
  revision: number | undefined;
  properties: PdfDictionaryEntries | undefined;
  defaults: PdfDictionaryEntries | undefined;
  alternates: ReadonlyArray<PdfDictionaryEntries>;
  readonly intents: ReadonlyArray<Intent>;
  readonly read: Read;
  readonly checkAddedGroups: (groups: ReadonlyArray<PdfReference>) => void;
  readonly states: Map<string, State>;
  readonly locked: Set<string>;
  readonly values: Set<string>;
  readonly rules: Map<string, Set<string>>;
  readonly applications: Map<string, TargetApplication>;
  readonly radios: Set<string>;
  entryCount: number;
}

const targets = new WeakMap<OptionalContentObjects, TargetIndex>();

const targetIndex = (objects: FormCatalogObjects, catalog: PdfDictionaryEntries, firstNewObject = Infinity): TargetIndex => {
  const catalogValue = catalog.get(PROPERTIES);
  const catalogRepeated = repeatsKeys(catalog);
  const known = targets.get(objects);
  if (known !== undefined && known.catalogValue === catalogValue && known.catalogRepeated === catalogRepeated && known.revision === known.watch?.revision) {
    return known;
  }
  const dependencies = new Set<number>();
  const tracked: OptionalContentObjects = {
    generationOf: number => {
      dependencies.add(number);
      return objects.generationOf(number);
    },
    resolve: (number, generation) => objects.resolve(number, generation),
  };
  checkTargetReference(tracked, catalogValue, firstNewObject);
  const config = configuration(tracked, catalog, targetFailure);
  const read = reader(tracked, targetFailure);
  const properties = dictionaryOf(read(catalogValue));
  const defaults = defaultEntries(read, properties);
  const base = read(defaults?.get(BASE));
  const name = nameOf(base);
  // ISO 32000-1:2008, Table 101: explicit ON and OFF entries override BaseState, including Unchanged.
  if (base !== undefined && name !== 'ON' && name !== 'OFF' && name !== 'Unchanged') {
    conflict('the target default configuration has an unknown optional content base state');
  }
  const intents: Array<Intent> = [config?.intents ?? view];
  const intentsOf = intentReader(read);
  const alternates = items(read, properties?.get(CONFIGS), targetFailure).map(value => {
    const entries = dictionaryOf(read(value));
    if (entries === undefined || repeatsKeys(entries)) {
      return targetFailure();
    }
    const names = intentsOf(entries);
    intents.push(names.includes('All') ? 'all' : new Set(names));
    return entries;
  });
  const groupList = properties?.get(GROUPS);
  checkTargetReference(tracked, groupList, firstNewObject);
  const visited = new Set([catalogValue, groupList].flatMap(value => (value?.kind === 'reference' ? [referenceKey(value)] : [])));
  const pending = [...(properties?.entries() ?? [])].flatMap(([key, value]) => (latin1(key) === 'OCGs' ? [] : [value]));
  const values = new Set<string>();
  for (const item of items(read, groupList, targetFailure)) {
    if (item.kind !== 'reference') {
      pending.push(item);
      continue;
    }
    checkTargetReference(tracked, item, firstNewObject);
    const label = referenceKey(item);
    if (visited.has(label)) {
      continue;
    }
    visited.add(label);
    const group = read(item);
    if (group?.kind === 'dictionary') {
      values.add(groupValue(group));
      pending.push(group);
    } else if (group?.kind === 'array') {
      pending.push(group);
    }
  }
  checkTargetReferences(tracked, read, pending, visited, firstNewObject);
  const knownApps = applications(read, items(read, defaults?.get(AS), targetFailure), targetFailure);
  const slots = new Map<string, TargetApplication>();
  for (const app of knownApps) {
    if (!slots.has(app.signature)) {
      slots.set(app.signature, { index: app.index, entries: app.entries, groups: pdfArray([...app.items]) });
    }
  }
  const watch = objects.watchObjects?.(dependencies);
  const index: TargetIndex = {
    catalogValue,
    catalogRepeated,
    dependencies,
    watch,
    revision: watch?.revision,
    properties,
    defaults,
    alternates,
    intents,
    read,
    checkAddedGroups: groups => {
      checkTargetReferences(tracked, read, [...groups], visited, Infinity);
    },
    states: new Map(config?.states),
    locked: new Set(references(items(read, defaults?.get(LOCKED), targetFailure)).map(referenceKey)),
    values,
    rules: withUsage(knownApps),
    applications: slots,
    radios: new Set(references(items(read, defaults?.get(RADIO), targetFailure)).map(referenceKey)),
    entryCount: config?.entryCount ?? 0,
  };
  if (watch !== undefined) {
    targets.set(objects, index);
  }
  return index;
};

const checkTargetIntents = (target: TargetIndex, groups: ReadonlyArray<Group>): void => {
  if (target.intents.some(intent => groups.some(group => group.effective !== applies(group.intents, intent)))) {
    conflict('the source and target configurations use different intents for a placed group');
  }
};

const radiosByDocument = new WeakMap<OptionalContentObjects, Map<string, object>>();

// The same radio array can contribute different members from different pages. Its identity lets them extend one target array in draw order.
const radioIdentity = (objects: OptionalContentObjects, refs: ReadonlyArray<PdfReference>) => {
  let known = radiosByDocument.get(objects);
  if (known === undefined) {
    known = new Map();
    radiosByDocument.set(objects, known);
  }
  const signature = refs.map(referenceKey).join(';');
  const prior = known.get(signature);
  if (prior !== undefined) {
    return prior;
  }
  const identity = {};
  known.set(signature, identity);
  return identity;
};

interface SourceRadio {
  readonly index: number;
  readonly identity: object;
  readonly groups: ReadonlyArray<PdfReference>;
}

interface SourceRules {
  readonly locked: ReadonlySet<string>;
  readonly applications: ReadonlyMap<string, ReadonlyArray<RuleMember<ConfigApplication>>>;
  readonly radios: ReadonlyMap<string, ReadonlyArray<RuleMember<SourceRadio>>>;
}

interface SourceIndex {
  readonly revision: number;
  readonly catalog: PdfDictionaryEntries | undefined;
  readonly config: OptionalContentConfiguration | undefined;
  readonly order: ReadonlyMap<string, number>;
  readonly read: Read;
  readonly properties: PdfDictionaryEntries | undefined;
  readonly defaults: PdfDictionaryEntries | undefined;
  checkedStates?: boolean;
  rules?: SourceRules;
  alternateCount?: number;
  listed?: ReadonlyArray<PdfReference>;
  tree?: { readonly nodes: ReadonlyArray<OrderNode> | undefined };
}

const sources = new WeakMap<OptionalContentObjects, SourceIndex>();

const sourceIndex = (objects: PageCopy['source']['objects'], catalog: PdfDictionaryEntries | undefined): SourceIndex => {
  const known = sources.get(objects);
  if (known?.revision === objects.objectRevision && known.catalog === catalog) {
    return known;
  }
  const config = configuration(objects, catalog, refuse, false);
  const read = reader(objects, refuse);
  const properties = dictionaryOf(read(catalog?.get(PROPERTIES)));
  const order = new Map<string, number>();
  for (const label of config?.states.keys() ?? []) {
    order.set(label, order.size);
  }
  const index = { revision: objects.objectRevision, catalog, config, order, read, properties, defaults: defaultEntries(read, properties) };
  sources.set(objects, index);
  return index;
};

/**
 * The groups a 'merge-all' placement carries: each reference OCProperties OCGs lists to an optional content group dictionary, all the groups of the document (ISO 32000-1:2008, Table 100), once each in catalog order.
 * A null, free or stale entry, and one to an object that is not a group, lists no group and is left out; an object that cannot be read refuses.
 */
export const listedGroups = (objects: PageCopy['source']['objects'], catalog: PdfDictionaryEntries | undefined): ReadonlyArray<PdfReference> => {
  const source = sourceIndex(objects, catalog);
  if (source.listed === undefined) {
    const { read, config } = source;
    const seen = new Set<string>();
    source.listed = references(items(read, config === undefined ? undefined : source.properties?.get(GROUPS), refuse)).filter(reference => {
      const label = referenceKey(reference);
      if (seen.has(label)) {
        return false;
      }
      seen.add(label);
      const group = dictionaryOf(read(reference));
      return group !== undefined && nameOf(read(group.get(TYPE))) === 'OCG';
    });
  }
  return source.listed;
};

// The merge copies label bytes and never reads their text, so the Order reader is given this in place of each label's decoded text.
const UNREAD_LABEL = decodeTextString(new Uint8Array(0), 0);

// ISO 32000-1:2008, 8.11.4.3, Table 101: the default configuration's Order tree, read once per source revision. Its entries count after the configuration's own against MAX_OPTIONAL_CONTENT_ENTRIES, and each label read counts its bytes, so a label shared by many collections counts once for each.
const sourceOrder = (source: SourceIndex): ReadonlyArray<OrderNode> | undefined => {
  if (source.tree === undefined) {
    const listed = new Set((source.listed ?? []).map(referenceKey));
    let entries = source.config?.entryCount ?? 0;
    source.tree = {
      nodes: readOptionalContentOrder(source.defaults?.get(ORDER), {
        read: source.read,
        count: count => {
          currentMeter().charge(count * VALUE_WEIGHT);
          entries += count;
          checkOptionalContentEntries(entries);
        },
        listed: reference => listed.has(referenceKey(reference)),
        decode: bytes => {
          currentMeter().charge(bytes.length);
          return UNREAD_LABEL;
        },
        leftOut: () => undefined,
      }),
    };
  }
  return source.tree.nodes;
};

// The place of a group in an array of groups, and the rules that name that array, in their order.
interface RuleMember<T> {
  readonly rules: ReadonlyArray<T>;
  readonly position: number;
}

// The rules by the groups they name. An array that many rules name is walked, and listed under each of its groups, once.
const byGroup = <T extends { readonly groups: ReadonlyArray<PdfReference> }>(rules: ReadonlyArray<T>): ReadonlyMap<string, ReadonlyArray<RuleMember<T>>> => {
  const index = new Map<string, Array<RuleMember<T>>>();
  const naming = new Map<ReadonlyArray<PdfReference>, Array<T>>();
  for (const rule of rules) {
    const known = naming.get(rule.groups) ?? [];
    known.push(rule);
    naming.set(rule.groups, known);
  }
  for (const [groups, members] of naming) {
    const seen = new Set<string>();
    for (const [position, reference] of groups.entries()) {
      const key = referenceKey(reference);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const known = index.get(key) ?? [];
      known.push({ rules: members, position });
      index.set(key, known);
    }
  }
  return index;
};

// ISO 32000-1:2008, Table 101: the arrays of groups RBGroups lists, of which a later one with the members of an earlier one, or that array again, adds nothing and is left out.
const sourceRadios = (objects: OptionalContentObjects, { read, defaults }: SourceIndex): Array<SourceRadio> => {
  const arrays = new Set<ReadonlyArray<PdfDirectObject>>();
  const identities = new Set<object>();
  return items(read, defaults?.get(RADIO), refuse).flatMap((item, index) => {
    const array = read(item);
    if (array === undefined) {
      return [];
    }
    if (array.kind !== 'array') {
      return refuse();
    }
    if (arrays.has(array.items)) {
      return [];
    }
    arrays.add(array.items);
    const groups = references(items(read, array, refuse));
    const identity = radioIdentity(objects, groups);
    if (identities.has(identity)) {
      return [];
    }
    identities.add(identity);
    return [{ index, identity, groups }];
  });
};

const sourceRules = (objects: OptionalContentObjects, source: SourceIndex): SourceRules => {
  if (source.rules === undefined) {
    const { read, defaults } = source;
    source.rules = {
      locked: new Set(references(items(read, defaults?.get(LOCKED), refuse)).map(referenceKey)),
      applications: byGroup(applications(read, items(read, defaults?.get(AS), refuse), refuse)),
      radios: byGroup(sourceRadios(objects, source)),
    };
  }
  return source.rules;
};

// The rules that name a copied group, in their order, each with the copy ids of those it names, one list for all the rules that name one array.
const selectRules = <T extends { readonly index: number }>(
  index: ReadonlyMap<string, ReadonlyArray<RuleMember<T>>>,
  copied: ReadonlyMap<string, number>,
): Array<readonly [T, ReadonlyArray<number>]> => {
  const reached = new Map<ReadonlyArray<T>, Array<{ readonly id: number; readonly position: number }>>();
  for (const [key, id] of copied) {
    for (const { rules, position } of index.get(key) ?? []) {
      const members = reached.get(rules) ?? [];
      members.push({ id, position });
      reached.set(rules, members);
    }
  }
  return [...reached]
    .flatMap(([rules, members]) => {
      const ids = members.sort((left, right) => left.position - right.position).map(({ id }) => id);
      return rules.map(rule => [rule, ids] as const);
    })
    .sort(([left], [right]) => left.index - right.index);
};

/** What the source reads beyond the groups the page reaches: whether to count the source's alternate configurations. */
export interface SourceReads {
  readonly alternateConfigurations: boolean;
}

/** Reads the configuration of the groups the page's copied objects reach. */
export const prepareOptionalContent = (
  target: PdfDocument | LoadedDocument,
  page: PageCopy,
  catalog: PdfDictionaryEntries | undefined,
  policy: 'merge' | 'merge-all' | 'refuse',
  features: { readonly membership: boolean; readonly layers: ReadonlySet<number | undefined> },
  reads: SourceReads,
): PlacedOptionalContent => {
  const { objects } = page.source;
  const own = 'page' in target && internalsOf(target)?.objects === objects;
  const merging = policy !== 'refuse';
  // Under 'merge-all' every listed group is registered, so the configuration is used whether or not the page reaches a group.
  const listed = policy === 'merge-all' && !own ? listedGroups(objects, catalog) : [];
  const used = features.layers.size > 0 || features.membership || page.page.has(OC) || listed.length > 0;
  const source = sourceIndex(objects, catalog);
  const { config, read, properties, defaults } = source;
  if (used && config !== undefined && catalog !== undefined && repeatsKeys(catalog)) {
    return refuse();
  }
  // Page dictionaries are outside the form closure. Page-level OC has no form-independent meaning (ISO 32000-1:2008, 8.11.3).
  if (page.page.has(OC) || (policy === 'refuse' && features.membership)) {
    return refuse();
  }
  if (used && merging && config === undefined) {
    conflict('the source has optional content without a configuration');
  }
  if (used && merging && !source.checkedStates) {
    checkSourceStates(read, defaults, config);
    source.checkedStates = true;
  }
  const originals = new Map<number, PdfReference>();
  const groups: Array<Group> = [];
  const copied = new Map<string, number>();
  let hidden = 0;
  const reached = page.references.flatMap(({ reference, id }) => {
    const label = referenceKey(reference);
    const order = source.order.get(label);
    const state = config?.states.get(label);
    return order === undefined || state === undefined ? [] : [{ label, reference, id, state, order }];
  });
  if (policy === 'refuse' && reached.length > 0) {
    return refuse();
  }
  const rules = reached.length === 0 || own ? undefined : sourceRules(objects, source);
  const sourceVersion = (): number => Math.max(versionNumber(page.source.structure.headerVersion), versionNumber(nameOf(read(catalog?.get(VERSION))) ?? ''));
  // A document placing itself reads the catalog Version only to decode a name marked as UTF-8, the only text strings the version changes (ISO 32000-2:2020, 7.9.2.2), as readTextString does.
  let version = rules === undefined ? undefined : sourceVersion();
  // A name object that many groups share is decoded, and its text held, once.
  const nameTextOf = oncePerObject(read, object => {
    if (object?.kind !== 'string') {
      return '';
    }
    currentMeter().charge(object.bytes.length);
    return decodeTextString(object.bytes, utf8Marked(object.bytes) ? (version ??= sourceVersion()) : 0).text;
  });
  const intentsOf = intentReader(read);
  const known = placementHostOf(target)?.optionalGroups;
  const reported: Array<PlacedOptionalContent['reported'][number]> = [];
  for (const { reference, label, id, state } of reached.sort((left, right) => left.order - right.order)) {
    const object = read(reference);
    const entries = object?.kind === 'dictionary' ? object.entries : undefined;
    if (entries === undefined || repeatsKeys(entries) || nameOf(read(entries.get(TYPE))) !== 'OCG') {
      return refuse();
    }
    copied.set(label, id);
    const intents = intentsOf(entries);
    const effective = applies(intents, config?.intents ?? view);
    hidden += Number(effective && state === 'off');
    const name = nameTextOf(entries.get(NAME));
    const { objectNumber, generation } = reference;
    reported.push({ id, source: { kind: 'reference', objectNumber, generation }, name, state, added: !own && known?.has(id) !== true });
    if (own) {
      originals.set(id, reference);
      continue;
    }
    groups.push({ id, name, state, intents, effective, locked: rules?.locked.has(label) ?? false });
  }
  if (merging) {
    const registered = new Set(copied.values());
    for (const id of features.layers) {
      if (id === undefined || !registered.has(id)) {
        conflict('the source optional content configuration does not list a reached group');
      }
    }
  }
  const alternateConfigurations = !reads.alternateConfigurations
    ? undefined
    : !used || own || policy === 'refuse'
      ? 0
      : (source.alternateCount ??= items(read, properties?.get(CONFIGS), refuse).length);
  if (groups.length === 0) {
    return { used, hidden, groups, originals, applications: [], radios: [], reported, alternateConfigurations, order: undefined };
  }
  if ('page' in target) {
    const parts = internalsOf(target);
    if (parts !== undefined) {
      withDocumentOperation(target, () => {
        const catalog = dictionaryOf(reader(parts.objects, targetFailure)(parts.objects.trailer(parts.structure.trailer).get(ROOT)));
        checkTargetIntents(targetIndex(parts.objects, catalog ?? targetFailure(), parts.objects.size), groups);
      });
    }
  } else if (groups.some(group => group.effective !== applies(group.intents, view))) {
    conflict('the source configuration uses different intents from a new document');
  }
  const byRule = new Map<string, Omit<Application<number>, 'groups'> & { readonly groups: Set<number> }>();
  const radios = new Map<object, Radio>();
  if (rules !== undefined) {
    for (const [{ event, categories, signature }, selected] of selectRules(rules.applications, copied)) {
      const app = byRule.get(signature) ?? { event, categories, signature, groups: new Set() };
      chargeItems(selected.length);
      for (const id of selected) {
        app.groups.add(id);
      }
      byRule.set(signature, app);
    }
    for (const [{ identity }, groups] of selectRules(rules.radios, copied)) {
      radios.set(identity, { identity, groups });
    }
  }
  const usage = [...byRule.values()].map(app => ({ ...app, groups: [...app.groups] }));
  const nodes = policy === 'merge-all' ? sourceOrder(source) : undefined;
  const order = nodes === undefined ? undefined : { nodes, ids: copied };
  return { used, hidden, groups, originals, applications: usage, radios: [...radios.values()], reported, alternateConfigurations, order };
};

type ArrayObject = Extract<PdfDirectObject, { kind: 'array' }>;

const array = (read: Read, value: PdfDirectObject | undefined): ArrayObject | undefined => {
  const prior = read(value);
  if (prior === undefined || prior.kind === 'array') {
    return prior;
  }
  return targetFailure();
};

const append = (read: Read, entries: PdfDictionaryEntries, key: Uint8Array, more: ReadonlyArray<PdfDirectObject>, first = false): void => {
  if (more.length > 0) {
    entries.set(key, layerArray(array(read, entries.get(key)), more, first));
  }
};

const writeStates = (read: Read, entries: PdfDictionaryEntries, on: ReadonlyArray<PdfReference>, off: ReadonlyArray<PdfReference>): void => {
  append(read, entries, ON, on, true);
  append(read, entries, OFF, off, true);
};

const withUsage = (known: ReadonlyArray<Application<PdfReference>>): Map<string, Set<string>> => {
  const rules = new Map<string, Set<string>>();
  for (const app of known) {
    // Applications of different signatures can name one array, and each adds its signature to every group of it.
    chargeItems(app.groups.length);
    for (const group of app.groups) {
      const key = referenceKey(group);
      let groupRules = rules.get(key);
      if (groupRules === undefined) {
        groupRules = new Set();
        rules.set(key, groupRules);
      }
      groupRules.add(app.signature);
    }
  }
  return rules;
};

interface Registration {
  readonly placement: PlacedOptionalContent;
  readonly reference: (id: number) => PdfReference;
}

const registrations = new WeakMap<FormObjects, Array<Registration>>();

/** Registers a placement's optional content once for the target, as `objects.registered` scopes it, whether its form or content under one of its groups registers it first. */
export const registerOptionalContent = (placement: PlacedOptionalContent, objects: FormObjects, reference: Registration['reference']): void => {
  if (placement.groups.length === 0 || objects.registered.has(placement)) {
    return;
  }
  objects.registered.add(placement);
  let batch = registrations.get(objects);
  if (batch === undefined) {
    const pending: Array<Registration> = [];
    batch = pending;
    registrations.set(objects, pending);
    objects.catalogEdits.add((catalog, resolver) => merge(pending, objects, catalog, resolver));
  }
  batch.push({ placement, reference });
};

// Some readers compare the group dictionaries by value. Table 98 permits an indirect Usage dictionary, and every entry in Table 102 is optional.
const separateGroup = (read: Read, ref: PdfReference, values: Set<string>, objects: FormObjects): void => {
  const group = read(ref);
  if (group?.kind !== 'dictionary') {
    return targetFailure();
  }
  const key = groupValue(group);
  if (!values.has(key)) {
    values.add(key);
    return;
  }
  const usage = read(group.entries.get(USAGE));
  if (usage !== undefined && usage.kind !== 'dictionary') {
    conflict('equal optional content groups have an unreadable usage dictionary');
  }
  const number = objects.reserve();
  const entries = parsedDictionaryEntries([...group.entries.entries()]);
  entries.set(USAGE, pdfReference(number, 0));
  const next = pdfDictionary(entries);
  const identity = groupValue(next);
  if (values.has(identity)) {
    conflict('equal optional content group dictionaries cannot be distinguished');
  }
  objects.write(number, usage ?? pdfDictionary());
  objects.write(ref.objectNumber, next);
  values.add(identity);
};

// ISO 32000-1:2008, Tables 100–103: register groups and project the source configuration onto their new references.
const merge = (batch: ReadonlyArray<Registration>, objects: FormObjects, catalog: PdfDictionaryEntries, resolver: FormCatalogObjects): FormCatalogUpdate => {
  const target = targetIndex(resolver, catalog, objects.firstNewObject);
  try {
    for (const { placement } of batch) {
      checkTargetIntents(target, placement.groups);
    }
    const changed = mergeGroups(batch, objects, catalog, target);
    return {
      changed,
      installed: () => {
        target.catalogValue = catalog.get(PROPERTIES);
        target.revision = target.watch?.revision;
      },
    };
  } catch (error: unknown) {
    // The draw discards its object edits on failure. The next draw will rebuild the index of that state.
    targets.delete(resolver);
    throw error;
  }
};

type OrderEntry =
  | { readonly kind: 'group'; readonly reference: PdfReference; readonly children: ReadonlyArray<OrderEntry> }
  | { readonly kind: 'collection'; readonly label: Uint8Array; readonly children: ReadonlyArray<OrderEntry> };

/**
 * Projects a source Order tree onto the groups this merge adds (ISO 32000-1:2008, 8.11.4.3, Table 101), keeping labels and the children that follow a group.
 * A group appears once in an Order: a group placed before, in this tree or by an earlier merge, is left out and its children take its place. Other items are left out, and so is a collection left with no group.
 * An array without a label nests groups under the group before it (Table 101 and 8.11.4.3, EXAMPLE 2). One that follows no group in the source would read as the children of whatever group precedes it once appended to the target's Order, so its items take its place.
 * A node list reached again, as the reader shares one list for each indirect array, holds only groups placed by then and projects to nothing, so the work is linear in the tree as read.
 * Each collection kept charges its label's bytes once for each of the `receivers` configurations its copy is written to, since collections sharing one indirect label each write their own copy.
 */
const projectOrder = (order: PlacedOrder, added: ReadonlyMap<number, PdfReference>, placed: Set<number>, receivers: number): Array<OrderEntry> => {
  const visited = new Set<ReadonlyArray<OrderNode>>();
  // The reader bounds the nesting at MAX_ORDER_DEPTH arrays, so this recursion does too.
  const project = (nodes: ReadonlyArray<OrderNode>): Array<OrderEntry> => {
    const result: Array<OrderEntry> = [];
    if (visited.has(nodes)) {
      return result;
    }
    visited.add(nodes);
    for (const node of nodes) {
      currentMeter().charge(VALUE_WEIGHT);
      if (node.kind === 'group') {
        const id = order.ids.get(referenceKey(node.reference));
        const reference = id === undefined || placed.has(id) ? undefined : added.get(id);
        if (id !== undefined && reference !== undefined) {
          placed.add(id);
        }
        const children = project(node.children);
        if (reference === undefined) {
          for (const child of children) {
            result.push(child);
          }
        } else {
          result.push({ kind: 'group', reference, children });
        }
        continue;
      }
      const children = project(node.children);
      if (node.label === undefined) {
        for (const child of children) {
          result.push(child);
        }
      } else if (children.length > 0) {
        currentMeter().charge(node.label.bytes.length * receivers);
        result.push({ kind: 'collection', label: node.label.bytes, children });
      }
    }
    return result;
  };
  return project(order.nodes);
};

const orderObjects = (entries: ReadonlyArray<OrderEntry>): Array<PdfDirectObject> =>
  entries.flatMap(entry =>
    entry.kind === 'group'
      ? entry.children.length === 0
        ? [entry.reference]
        : [entry.reference, pdfArray(orderObjects(entry.children))]
      : [pdfArray([pdfString(entry.label), ...orderObjects(entry.children)])],
  );

const mergeGroups = (batch: ReadonlyArray<Registration>, objects: FormObjects, catalog: PdfDictionaryEntries, target: TargetIndex): boolean => {
  const { read, properties, defaults, alternates, states, values, rules, applications: slots, radios } = target;
  const nextProperties = parsedDictionaryEntries([...(properties?.entries() ?? [])]);
  const nextDefault = parsedDictionaryEntries([...(defaults?.entries() ?? [])]);
  const all: Array<PdfReference> = [];
  const on: Array<PdfReference> = [];
  const off: Array<PdfReference> = [];
  const locked: Array<PdfReference> = [];
  const raw = array(read, defaults?.get(AS));
  const newApps: Array<PdfDirectObject> = [];
  const changed = new Map<number, PdfDirectObject>();
  const radioMembers = new Map<object, Array<PdfReference>>();
  // The Order items of the groups this merge adds: a placement's groups flat, or the projection of the Order tree it carries.
  const order: Array<PdfDirectObject> = [];
  const placed = new Set<number>();
  let projected = false;
  // A kept collection is written into the default configuration and into each alternate configuration that has an Order.
  const receivers = 1 + alternates.filter(entries => entries.has(ORDER)).length;
  for (const { placement, reference } of batch) {
    const add = new Map<number, PdfReference>();
    const newRules = withUsage(placement.applications.map(app => ({ ...app, groups: app.groups.map(reference) })));
    for (const group of placement.groups) {
      const ref = reference(group.id);
      const key = referenceKey(ref);
      const prior = states.get(key);
      const after = newRules.get(key);
      if (prior === undefined) {
        separateGroup(read, ref, values, objects);
        add.set(group.id, ref);
        all.push(ref);
        (group.state === 'on' ? on : off).push(ref);
        states.set(key, group.state);
        if (after !== undefined) {
          rules.set(key, after);
        }
        if (group.locked) {
          locked.push(ref);
          target.locked.add(key);
        }
      } else {
        const before = rules.get(key);
        if (
          prior !== group.state ||
          target.locked.has(key) !== group.locked ||
          before?.size !== after?.size ||
          [...(after ?? [])].some(rule => !before?.has(rule))
        ) {
          conflict('a placed group is already registered with a different state or usage');
        }
      }
    }
    for (const app of placement.applications) {
      const members = app.groups.flatMap(id => add.get(id) ?? []);
      if (members.length === 0) {
        continue;
      }
      const print = nameOf(app.event) === 'Print';
      const slot = slots.get(app.signature);
      const index = slot?.index ?? layerArrayLength(raw) + newApps.length;
      const entries = parsedDictionaryEntries(
        slot === undefined
          ? [
              [EVENT, app.event],
              [CATEGORY, pdfArray([...app.categories])],
            ]
          : [...slot.entries.entries()],
      );
      const groups = layerArray(slot?.groups, members);
      entries.set(GROUPS, groups);
      const value = pdfDictionary(entries);
      slots.set(app.signature, { index, entries, groups });
      if (slot === undefined) {
        newApps.push(value);
        target.entryCount += 1 + (print ? app.categories.length : 0);
      } else {
        changed.set(index, value);
      }
      if (print) {
        target.entryCount += members.length * (1 + new Set(app.categories.map(category => latin1(category.bytes))).size);
      }
    }
    for (const radio of placement.radios) {
      for (const id of radio.groups) {
        const ref = add.get(id);
        if (ref === undefined) {
          continue;
        }
        const known = radioMembers.get(radio.identity) ?? [];
        known.push(ref);
        radioMembers.set(radio.identity, known);
      }
    }
    // Pushed one by one, since a spread call is bounded by the engine's argument limit.
    const items = placement.order === undefined ? add.values() : orderObjects(projectOrder(placement.order, add, placed, receivers));
    for (const item of items) {
      order.push(item);
    }
    // A carried Order tree decides the layer list even when none of its items is left, since the groups it omits are not presented.
    projected ||= placement.order !== undefined && add.size > 0;
  }
  if (all.length === 0) {
    return false;
  }
  target.checkAddedGroups(all);
  // Each new group is read once in OCGs and once in ON or OFF.
  target.entryCount += 2 * all.length;
  checkOptionalContentEntries(target.entryCount);
  append(read, nextProperties, GROUPS, all);
  writeStates(read, nextDefault, on, off);
  append(read, nextDefault, LOCKED, locked);
  // ISO 32000-1:2008, Table 101: Order controls the layer list. An existing configuration keeps the viewer's fallback when it has no Order, unless a source Order tree is carried: an Order then lists the target's own groups first, since a group it omits is not presented.
  if (defaults === undefined && projected) {
    nextDefault.set(ORDER, layerArray(undefined, order));
  } else if (defaults === undefined || nextDefault.has(ORDER)) {
    append(read, nextDefault, ORDER, order);
  } else if (projected) {
    const own = new Map(references(items(read, properties?.get(GROUPS), targetFailure)).map(group => [referenceKey(group), group]));
    nextDefault.set(ORDER, layerArray(undefined, [...own.values(), ...order]));
  }
  if (newApps.length > 0 || changed.size > 0) {
    nextDefault.set(AS, layerArray(raw, newApps, false, changed));
  }
  const newRadios: Array<PdfReference> = [];
  for (const [identity, members] of radioMembers) {
    const number = objects.copies.get(identity);
    const ref = number === undefined ? undefined : pdfReference(number, 0);
    if (ref !== undefined && radios.has(referenceKey(ref))) {
      objects.write(ref.objectNumber, layerArray(array(read, ref), members));
    } else {
      const number = objects.reserve();
      const reference = pdfReference(number, 0);
      objects.copies.set(identity, number);
      objects.write(number, pdfArray(members));
      target.dependencies.add(number);
      radios.add(referenceKey(reference));
      newRadios.push(reference);
    }
  }
  append(read, nextDefault, RADIO, newRadios);
  nextProperties.set(DEFAULT, pdfDictionary(nextDefault));
  const nextAlternates = alternates.map(entries => {
    const next = parsedDictionaryEntries([...entries.entries()]);
    writeStates(read, next, on, off);
    if (next.has(ORDER)) {
      append(read, next, ORDER, order);
    }
    return next;
  });
  if (nextAlternates.length > 0) {
    nextProperties.set(CONFIGS, pdfArray(nextAlternates.map(pdfDictionary)));
  }
  const value = pdfDictionary(nextProperties);
  catalog.set(PROPERTIES, value);
  target.properties = nextProperties;
  target.defaults = nextDefault;
  target.alternates = nextAlternates;
  return true;
};
