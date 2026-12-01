import type { OptionalContentConfiguration, OptionalContentObjects } from '../../content/optionalContent.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { FormObjects } from '../formRecord.ts';
import type { LoadedDocument } from '../loadDocument.ts';
import type { PdfDocument } from '../pdfDocument.ts';
import type { PageCopy } from './copyPage.ts';

import { readOptionalContentConfiguration } from '../../content/optionalContent.ts';
import { unreadable } from '../../content/unreadable.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { dictionaryOf, latin1, nameOf } from '../../font/fontValues.ts';
import { readTextString } from '../../metadata/documentInfo.ts';
import { PdfDictionaryEntries, parsedDictionaryEntries, repeatsKeys } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference } from '../../object/pdfObject.ts';
import { VALUE_WEIGHT } from '../../parse/parseObject.ts';
import { internalsOf, withDocumentOperation } from '../documentInternals.ts';
import { currentMeter } from '../operation.ts';
import { versionNumber } from '../readStructure.ts';

import { groupValue } from './groupValue.ts';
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

/** The layer data a form needs when it is written, by copy id. */
export interface PlacedOptionalContent {
  readonly used: boolean;
  readonly hidden: number;
  readonly groups: ReadonlyArray<Group>;
  readonly applications: ReadonlyArray<Application<number>>;
  readonly radios: ReadonlyArray<Radio>;
  readonly originals: ReadonlyMap<number, PdfReference>;
  readonly addedGroups: ReadonlyArray<Group>;
  readonly alternateConfigurations: number;
}

const refuse = (): never => {
  throw new UnsupportedFeatureError('the source page uses optional content that cannot be placed', 'optional-content');
};

const conflict = (detail: string): never => {
  throw new UnsupportedFeatureError(detail, 'optional-content-conflict');
};

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;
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

// ISO 32000-1:2008, 8.11.2.3 and Table 98: a group is considered only when its intent matches the configuration's.
const groupIntents = (read: Read, entries: PdfDictionaryEntries): Array<string> => {
  const value = read(entries.get(INTENT));
  const name = nameOf(value);
  return name === undefined ? (value?.kind === 'array' ? items(read, value, refuse).flatMap(item => nameOf(read(item)) ?? []) : ['View']) : [name];
};

const signature = (event: Name, categories: ReadonlyArray<Name>): string =>
  JSON.stringify([latin1(event.bytes), [...new Set(categories.map(category => latin1(category.bytes)))].toSorted((left, right) => left.localeCompare(right))]);

interface ConfigApplication extends Application<PdfReference> {
  readonly index: number;
  readonly entries: PdfDictionaryEntries;
  readonly items: ReadonlyArray<PdfDirectObject>;
}

// ISO 32000-1:2008, 8.11.4.4 and Table 103: an omitted OCGs array affects no group.
const applications = (read: Read, values: ReadonlyArray<PdfDirectObject>, failed: () => never): Array<ConfigApplication> =>
  values.flatMap((item, index) => {
    const entries = dictionaryOf(read(item));
    if (entries === undefined || repeatsKeys(entries)) {
      return failed();
    }
    const members = items(read, entries.get(GROUPS), failed);
    const groups = references(members);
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
    return [{ index, entries, items: members, event, categories: named, signature: signature(event, named), groups }];
  });

const targetFailure = (): never => conflict('the target optional content configuration cannot be merged');
const defaultEntries = (read: Read, properties: PdfDictionaryEntries | undefined): PdfDictionaryEntries | undefined =>
  dictionaryOf(read(properties?.get(DEFAULT)));

// References to absent objects read as null (ISO 32000-1:2008, 7.3.10).
// Allocating a new number must not turn an existing configuration entry into a reference to that object.
const checkTargetReferences = (objects: OptionalContentObjects, read: Read, defaults: PdfDictionaryEntries | undefined, firstNewObject: number): void => {
  const pending = [ON, OFF, LOCKED, ORDER, RADIO, AS].map(key => defaults?.get(key));
  const visited = new Set<string>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (item?.kind === 'reference') {
      if (item.objectNumber >= firstNewObject || objects.generationOf(item.objectNumber) === undefined) {
        conflict('the target optional content configuration names an absent object');
      }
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
    } else if (value?.kind === 'dictionary' && nameOf(read(value.entries.get(TYPE))) !== 'OCG') {
      pending.push(value.entries.get(GROUPS), value.entries.get(EVENT), value.entries.get(CATEGORY));
    }
  }
};

const checkedTarget = (objects: OptionalContentObjects, catalog: PdfDictionaryEntries | undefined, groups: ReadonlyArray<Group>, firstNewObject = Infinity) => {
  const config = configuration(objects, catalog, targetFailure);
  const read = reader(objects, targetFailure);
  const properties = dictionaryOf(read(catalog?.get(PROPERTIES)));
  const defaults = defaultEntries(read, properties);
  checkTargetReferences(objects, read, defaults, firstNewObject);
  const alternates = items(read, properties?.get(CONFIGS), targetFailure).map(value => {
    const entries = dictionaryOf(read(value));
    if (entries === undefined || repeatsKeys(entries)) {
      return targetFailure();
    }
    checkTargetReferences(objects, read, entries, firstNewObject);
    const names = groupIntents(read, entries);
    const intents = names.includes('All') ? 'all' : new Set(names);
    if (groups.some(group => group.effective !== applies(group.intents, intents))) {
      conflict('a target alternate configuration uses a different intent for a placed group');
    }
    return entries;
  });
  const base = read(defaults?.get(BASE));
  const name = nameOf(base);
  // ISO 32000-1:2008, Table 101: explicit ON and OFF entries override BaseState. They also set a state for each placed group when the base state is Unchanged.
  if (base !== undefined && name !== 'ON' && name !== 'OFF' && name !== 'Unchanged') {
    conflict('the target default configuration has no fixed optional content base state');
  }
  if (groups.some(group => group.effective !== applies(group.intents, config?.intents ?? view))) {
    conflict('the source and target configurations use different intents for a placed group');
  }
  return { config, read, properties, defaults, alternates };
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
  readonly applications: ReadonlyMap<string, ReadonlyArray<ConfigApplication>>;
  readonly radios: ReadonlyMap<string, ReadonlyArray<SourceRadio>>;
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

const byGroup = <T extends { readonly groups: ReadonlyArray<PdfReference> }>(rules: ReadonlyArray<T>): ReadonlyMap<string, ReadonlyArray<T>> => {
  const index = new Map<string, Array<T>>();
  for (const rule of rules) {
    for (const key of new Set(rule.groups.map(referenceKey))) {
      const known = index.get(key) ?? [];
      known.push(rule);
      index.set(key, known);
    }
  }
  return index;
};

const sourceRules = (objects: OptionalContentObjects, source: SourceIndex): SourceRules => {
  if (source.rules === undefined) {
    const { read, defaults } = source;
    source.rules = {
      locked: new Set(references(items(read, defaults?.get(LOCKED), refuse)).map(referenceKey)),
      applications: byGroup(applications(read, items(read, defaults?.get(AS), refuse), refuse)),
      radios: byGroup(
        items(read, defaults?.get(RADIO), refuse).map((item, index) => {
          const groups = references(items(read, item, refuse));
          return { index, identity: radioIdentity(objects, groups), groups };
        }),
      ),
    };
  }
  return source.rules;
};

const selectRules = <T extends { readonly index: number }>(
  index: ReadonlyMap<string, ReadonlyArray<T>>,
  copied: ReadonlyMap<string, number>,
): Array<readonly [T, ReadonlyArray<number>]> => {
  const reached = new Map<T, Array<number>>();
  for (const [key, id] of copied) {
    for (const rule of index.get(key) ?? []) {
      const members = reached.get(rule) ?? [];
      members.push(id);
      reached.set(rule, members);
    }
  }
  return [...reached].sort(([left], [right]) => left.index - right.index);
};

/** Reads the configuration of the groups the page's copied objects reach. */
export const prepareOptionalContent = (
  target: PdfDocument | LoadedDocument,
  page: PageCopy,
  catalog: PdfDictionaryEntries | undefined,
  policy: 'merge' | 'refuse',
  features: { readonly membership: boolean; readonly layers: ReadonlySet<number | undefined> },
): PlacedOptionalContent => {
  const { objects } = page.source;
  const used = features.layers.size > 0 || features.membership || page.page.has(OC);
  const source = sourceIndex(objects, catalog);
  const { config, read, properties, defaults } = source;
  if (used && config !== undefined && catalog !== undefined && repeatsKeys(catalog)) {
    return refuse();
  }
  // Page dictionaries are outside the form closure. Page-level OC has no form-independent meaning (ISO 32000-1:2008, 8.11.3).
  if (page.page.has(OC) || (policy === 'refuse' && features.membership)) {
    return refuse();
  }
  if (used && policy === 'merge' && config === undefined) {
    conflict('the source has optional content without a configuration');
  }
  if (used && policy === 'merge' && !source.checkedStates) {
    checkSourceStates(read, defaults, config);
    source.checkedStates = true;
  }
  const originals = new Map<number, PdfReference>();
  const groups: Array<Group> = [];
  const copied = new Map<string, number>();
  let hidden = 0;
  const own = 'page' in target && internalsOf(target)?.objects === objects;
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
  const version =
    rules === undefined ? 0 : Math.max(versionNumber(page.source.structure.headerVersion), versionNumber(nameOf(read(catalog?.get(VERSION))) ?? ''));
  for (const { reference, label, id, state } of reached.sort((left, right) => left.order - right.order)) {
    const object = read(reference);
    const entries = object?.kind === 'dictionary' ? object.entries : undefined;
    if (entries === undefined || repeatsKeys(entries) || nameOf(read(entries.get(TYPE))) !== 'OCG') {
      return refuse();
    }
    copied.set(label, id);
    const intents = groupIntents(read, entries);
    const effective = applies(intents, config?.intents ?? view);
    hidden += Number(effective && state === 'off');
    if (own) {
      originals.set(id, reference);
      continue;
    }
    const labelValue = read(entries.get(NAME));
    const name = labelValue?.kind === 'string' ? readTextString(labelValue.bytes, version).text : '';
    groups.push({ id, name, state, intents, effective, locked: rules?.locked.has(label) ?? false });
  }
  if (policy === 'merge') {
    const registered = new Set(copied.values());
    for (const id of features.layers) {
      if (id === undefined || !registered.has(id)) {
        conflict('the source optional content configuration does not list a reached group');
      }
    }
  }
  const alternateConfigurations = !used || own || policy === 'refuse' ? 0 : (source.alternateCount ??= items(read, properties?.get(CONFIGS), refuse).length);
  if (groups.length === 0) {
    return { used, hidden, groups, originals, applications: [], radios: [], addedGroups: [], alternateConfigurations };
  }
  if ('page' in target) {
    const parts = internalsOf(target);
    if (parts !== undefined) {
      withDocumentOperation(target, () => {
        const catalog = dictionaryOf(reader(parts.objects, targetFailure)(parts.objects.trailer(parts.structure.trailer).get(ROOT)));
        if (catalog === undefined) {
          targetFailure();
        }
        checkedTarget(parts.objects, catalog, groups, parts.objects.size);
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
  const known = placementHostOf(target)?.optionalGroups;
  const addedGroups = groups.filter(group => known?.has(group.id) !== true);
  return { used, hidden, groups, originals, applications: usage, radios: [...radios.values()], addedGroups, alternateConfigurations };
};

const append = (read: Read, entries: PdfDictionaryEntries, key: Uint8Array, more: ReadonlyArray<PdfDirectObject>, first = false): void => {
  if (more.length > 0) {
    const prior = items(read, entries.get(key), targetFailure);
    entries.set(key, pdfArray(first ? [...more, ...prior] : [...prior, ...more]));
  }
};

const withUsage = (known: ReadonlyArray<Application<PdfReference>>): Map<string, Set<string>> => {
  const rules = new Map<string, Set<string>>();
  for (const app of known) {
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

export const registerOptionalContent = (placement: PlacedOptionalContent, objects: FormObjects, reference: Registration['reference']): void => {
  if (placement.groups.length === 0) {
    return;
  }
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
const merge = (batch: ReadonlyArray<Registration>, objects: FormObjects, catalog: PdfDictionaryEntries, resolver: OptionalContentObjects): boolean => {
  const { config, read, properties, defaults, alternates } = checkedTarget(
    resolver,
    catalog,
    batch.flatMap(({ placement }) => placement.groups),
    objects.firstNewObject,
  );
  const nextProperties = parsedDictionaryEntries([...(properties?.entries() ?? [])]);
  const nextDefault = parsedDictionaryEntries([...(defaults?.entries() ?? [])]);
  const all: Array<PdfReference> = [];
  const on: Array<PdfReference> = [];
  const off: Array<PdfReference> = [];
  const locked: Array<PdfReference> = [];
  const states = new Map(config?.states);
  const values = new Set<string>();
  for (const ref of references(items(read, properties?.get(GROUPS), targetFailure))) {
    const group = read(ref);
    if (group?.kind === 'dictionary') {
      values.add(groupValue(group));
    }
  }
  const existingLocked = new Set(references(items(read, defaults?.get(LOCKED), targetFailure)).map(referenceKey));
  const raw = [...items(read, defaults?.get(AS), targetFailure)];
  const knownApps = applications(read, raw, targetFailure);
  const rules = withUsage(knownApps);
  const slots = new Map<string, { readonly index: number; readonly entries: PdfDictionaryEntries; readonly groups: Array<PdfDirectObject> }>();
  for (const app of knownApps) {
    if (!slots.has(app.signature)) {
      slots.set(app.signature, { index: app.index, entries: app.entries, groups: [...app.items] });
    }
  }
  const changed = new Set<string>();
  const radioMembers = new Map<object, Array<PdfReference>>();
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
          existingLocked.add(key);
        }
      } else {
        const before = rules.get(key);
        if (
          prior !== group.state ||
          existingLocked.has(key) !== group.locked ||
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
      let slot = slots.get(app.signature);
      if (slot === undefined) {
        slot = {
          index: raw.length,
          entries: new PdfDictionaryEntries([
            [EVENT, app.event],
            [CATEGORY, pdfArray([...app.categories])],
          ]),
          groups: [],
        };
        slots.set(app.signature, slot);
        raw.push(pdfDictionary());
      }
      for (const ref of members) {
        slot.groups.push(ref);
      }
      changed.add(app.signature);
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
  }
  if (all.length === 0) {
    return false;
  }
  append(read, nextProperties, GROUPS, all);
  append(read, nextDefault, ON, on, true);
  append(read, nextDefault, OFF, off, true);
  append(read, nextDefault, LOCKED, locked);
  // Table 101: append the placed groups as layer-list entries in source catalog order.
  append(read, nextDefault, ORDER, all);
  for (const signature of changed) {
    const slot = slots.get(signature);
    if (slot !== undefined) {
      const entries = parsedDictionaryEntries([...slot.entries.entries()]);
      entries.set(GROUPS, pdfArray(slot.groups));
      raw[slot.index] = pdfDictionary(entries);
    }
  }
  if (changed.size > 0) {
    nextDefault.set(AS, pdfArray(raw));
  }

  const existingRadios = new Set(references(items(read, defaults?.get(RADIO), targetFailure)).map(referenceKey));
  const newRadios: Array<PdfReference> = [];
  for (const [identity, members] of radioMembers) {
    const number = objects.copies.get(identity);
    const ref = number === undefined ? undefined : pdfReference(number, 0);
    if (ref !== undefined && existingRadios.has(referenceKey(ref))) {
      objects.write(ref.objectNumber, pdfArray([...items(read, ref, targetFailure), ...members]));
    } else {
      const number = objects.reserve();
      objects.copies.set(identity, number);
      objects.write(number, pdfArray(members));
      newRadios.push(pdfReference(number, 0));
    }
  }
  append(read, nextDefault, RADIO, newRadios);
  nextProperties.set(DEFAULT, pdfDictionary(nextDefault));
  if (alternates.length > 0) {
    nextProperties.set(
      CONFIGS,
      pdfArray(
        alternates.map(entries => {
          const next = parsedDictionaryEntries([...entries.entries()]);
          // Table 101: explicit ON and OFF entries override the configuration's base state.
          append(read, next, ON, on, true);
          append(read, next, OFF, off, true);
          return pdfDictionary(next);
        }),
      ),
    );
  }
  const value = pdfDictionary(nextProperties);
  readOptionalContentConfiguration(resolver, value);
  catalog.set(PROPERTIES, value);
  return true;
};
