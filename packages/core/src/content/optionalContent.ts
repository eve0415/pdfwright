import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { InspectWarning } from './inspectWarning.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { nameOf } from '../font/fontValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { unreadable } from './unreadable.ts';

const ROOT = pdfName('Root').bytes;
const OC_PROPERTIES = pdfName('OCProperties').bytes;
const OCGS = pdfName('OCGs').bytes;
const DEFAULT = pdfName('D').bytes;
const BASE_STATE = pdfName('BaseState').bytes;
const ON = pdfName('ON').bytes;
const OFF = pdfName('OFF').bytes;
const INTENT = pdfName('Intent').bytes;
const AUTO_STATE = pdfName('AS').bytes;
const EVENT = pdfName('Event').bytes;
const CATEGORY = pdfName('Category').bytes;
const USAGE = pdfName('Usage').bytes;
const TYPE = pdfName('Type').bytes;
const POLICY = pdfName('P').bytes;
const EXPRESSION = pdfName('VE').bytes;

/** Entries read from optional-content arrays in one inspection call: OCGs, ON, OFF, Intent, AS and Category arrays, membership OCGs and visibility-expression elements. */
export const MAX_OPTIONAL_CONTENT_ENTRIES = 1_000_000;

/** Nested arrays of one visibility expression, the outermost counting 1. */
export const MAX_EXPRESSION_DEPTH = 32;

/** Whether content that names an optional content group or membership dictionary is drawn: `none` when the value has no effect on visibility. */
export type Visibility = 'visible' | 'hidden' | 'none';

/** The visibility a value gives, with the warnings its reading raised; complete is false when an object it needed could not be read. */
export interface Membership {
  readonly visibility: Visibility;
  readonly warnings: ReadonlyArray<InspectWarning>;
  readonly complete: boolean;
}

/** The default configuration of a document's optional content (ISO 32000-1:2008, 8.11.4.3 and 8.11.4.5). */
export interface OptionalContentConfiguration {
  /** False when OCProperties cannot be read, so that no group's state is known. */
  readonly readable: boolean;
  /** The state of each group OCProperties OCGs lists, keyed by object number and generation. */
  readonly states: ReadonlyMap<string, 'on' | 'off'>;
  /** The intents whose groups are used, or `all`. */
  readonly intents: ReadonlySet<string> | 'all';
  /** Listed groups whose state a usage application dictionary with Event Print could change. */
  readonly printChanged: ReadonlySet<string>;
  readonly warnings: ReadonlyArray<InspectWarning>;
  readonly complete: boolean;
}

/** What the reader resolves objects through: free and stale references are told apart before resolving. */
export type OptionalContentObjects = Pick<DocumentInternals['objects'], 'generationOf' | 'resolve'>;

type State = 'on' | 'off' | 'none';

// What reading a membership met, reported once for the value read.
type Note = 'unlisted' | 'print-changed' | 'unreadable' | 'not-group' | 'malformed-expression' | 'unknown-policy';

type Trace = Set<Note>;

const QUIET: ReadonlySet<Note> = new Set();

interface GroupRead {
  readonly state: State;
  readonly notes: ReadonlySet<Note>;
}

interface ExpressionRead {
  readonly value: State | 'malformed';
  /** Levels of arrays from this expression down, 1 for an expression of groups only. */
  readonly height: number;
  readonly notes: ReadonlySet<Note>;
}

const NONE: Membership = { visibility: 'none', warnings: [], complete: true };

const POLICIES = new Set(['AllOn', 'AnyOn', 'AnyOff', 'AllOff']);

const NULL: PdfDirectObject = { kind: 'null' };

const STATE_ENTRIES: ReadonlyMap<string, string> = new Map([
  ['Print', 'PrintState'],
  ['View', 'ViewState'],
  ['Export', 'ExportState'],
]);

const SURROUNDINGS = new Set(['Zoom', 'User', 'Language']);

const keyOf = (objectNumber: number, generation: number): string => `${String(objectNumber)} ${String(generation)}`;

const failureDetail = (error: Error): string => `an optional content object cannot be read: ${error.message}`;

class Reads {
  private readonly objects: OptionalContentObjects;
  private entries = 0;

  constructor(objects: OptionalContentObjects) {
    this.objects = objects;
  }

  charge(count: number): void {
    this.entries += count;
    if (this.entries > MAX_OPTIONAL_CONTENT_ENTRIES) {
      throw new ResourceLimitError(
        'optional-content-entries',
        `optional content reads more than ${String(MAX_OPTIONAL_CONTENT_ENTRIES)} array entries in one inspection`,
      );
    }
  }

  // ISO 32000-1:2008, Table 99 ignores "references to deleted objects", and 7.3.10 reads a reference to an undefined object as null, so a free reference or one whose generation is not the in-use one reads as null rather than as an error. An object that does not parse reads as undefined, through `failed`.
  read(value: PdfDirectObject | undefined, failed: (error: Error) => void): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    if (this.objects.generationOf(value.objectNumber) !== value.generation) {
      return NULL;
    }
    try {
      return this.objects.resolve(value.objectNumber, value.generation);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      failed(error);
      return undefined;
    }
  }

  // The items of an array, charged; another value is no items.
  items(value: PdfDirectObject | undefined, failed: (error: Error) => void): ReadonlyArray<PdfDirectObject> {
    const array = this.read(value, failed);
    if (array?.kind !== 'array') {
      return [];
    }
    this.charge(array.items.length);
    return array.items;
  }

  // A name or the names of an array, charged; undefined when the value is neither.
  names(value: PdfDirectObject | undefined, failed: (error: Error) => void): Array<string> | undefined {
    const read = this.read(value, failed);
    if (read?.kind === 'name') {
      this.charge(1);
      return [nameOf(read) ?? ''];
    }
    if (read?.kind !== 'array') {
      return undefined;
    }
    this.charge(read.items.length);
    return read.items.flatMap(item => {
      const name = nameOf(this.read(item, failed));
      return name === undefined ? [] : [name];
    });
  }

  dictionary(value: PdfDirectObject | undefined, failed: (error: Error) => void): PdfDictionaryEntries | undefined {
    const read = this.read(value, failed);
    return read?.kind === 'dictionary' ? read.entries : undefined;
  }
}

const recovery = (detail: string): InspectWarning => ({ code: 'optional-content', detail });

// A usage dictionary's recommendation for one category (ISO 32000-1:2008, 8.11.4.4, Table 102 and the list after Table 103); `maybe` for a category that depends on the reader's surroundings, undefined for none.
const recommendation = (reads: Reads, usage: PdfDictionaryEntries, category: string, failed: (error: Error) => void): 'on' | 'off' | 'maybe' | undefined => {
  const entry = STATE_ENTRIES.get(category);
  if (entry === undefined) {
    return SURROUNDINGS.has(category) && usage.has(pdfName(category).bytes) ? 'maybe' : undefined;
  }
  const state = nameOf(reads.read(reads.dictionary(usage.get(pdfName(category).bytes), failed)?.get(pdfName(entry).bytes), failed));
  if (state === 'ON') {
    return 'on';
  }
  return state === 'OFF' ? 'off' : undefined;
};

// The groups whose state the usage application dictionaries with Event Print could change: Table 103 sets a group ON only when every category of every such dictionary listing it recommends ON, and OFF otherwise; a Print category without PrintState leaves the state unchanged (8.11.4.4).
const printChanges = (reads: Reads, entries: PdfDictionaryEntries, states: ReadonlyMap<string, 'on' | 'off'>, failed: (error: Error) => void): Set<string> => {
  const recommendations = new Map<string, Array<'on' | 'off' | 'maybe'>>();
  for (const item of reads.items(entries.get(AUTO_STATE), failed)) {
    const application = reads.dictionary(item, failed);
    if (application === undefined || nameOf(reads.read(application.get(EVENT), failed)) !== 'Print') {
      continue;
    }
    const categories = reads.names(application.get(CATEGORY), failed) ?? [];
    for (const group of reads.items(application.get(OCGS), failed)) {
      const key = group.kind === 'reference' ? keyOf(group.objectNumber, group.generation) : undefined;
      if (key === undefined || !states.has(key)) {
        continue;
      }
      const usage = reads.dictionary(reads.dictionary(group, failed)?.get(USAGE), failed);
      const list = recommendations.get(key) ?? [];
      for (const category of categories) {
        const recommended = usage === undefined ? undefined : recommendation(reads, usage, category, failed);
        if (recommended !== undefined) {
          list.push(recommended);
        }
      }
      recommendations.set(key, list);
    }
  }
  const changed = new Set<string>();
  for (const [key, list] of recommendations) {
    if (list.length === 0) {
      continue;
    }
    const printed = list.includes('maybe') ? 'maybe' : list.includes('off') ? 'off' : 'on';
    if (printed !== states.get(key)) {
      changed.add(key);
    }
  }
  return changed;
};

/**
 * Reads the default configuration from an OCProperties value (ISO 32000-1:2008, 8.11.4.2 and 8.11.4.3), or undefined when there is none, in which case 8.11.4.2 has a reader "ignore any optional content structures in the document".
 * Where the file departs from Table 101, the reading follows what renderers draw and warns: a BaseState of OFF is applied, Unchanged and other values read as ON, and an Intent other than View is used as given.
 */
export const readOptionalContentConfiguration = (
  objects: OptionalContentObjects,
  value: PdfDirectObject | undefined,
): OptionalContentConfiguration | undefined => readConfiguration(new Reads(objects), value);

const readConfiguration = (reads: Reads, value: PdfDirectObject | undefined): OptionalContentConfiguration | undefined => {
  const warnings: Array<InspectWarning> = [];
  let complete = true;
  const failed = (error: Error): void => {
    warnings.push({ code: 'content-unreadable', detail: failureDetail(error) });
    complete = false;
  };
  if (value === undefined) {
    return undefined;
  }
  const properties = reads.read(value, failed);
  if (properties === undefined) {
    return { readable: false, states: new Map(), intents: new Set(), printChanged: new Set(), warnings, complete };
  }
  if (properties.kind === 'null') {
    return undefined;
  }
  if (properties.kind !== 'dictionary') {
    warnings.push(recovery('OCProperties is not a dictionary, so no group state is known and optional content is drawn'));
    return { readable: false, states: new Map(), intents: new Set(), printChanged: new Set(), warnings, complete };
  }
  const states = new Map<string, 'on' | 'off'>();
  const groups = reads.items(properties.entries.get(OCGS), failed);
  const defaultValue = properties.entries.get(DEFAULT);
  const configuration = reads.read(defaultValue, failed);
  const entries = configuration?.kind === 'dictionary' ? configuration.entries : undefined;
  // Table 100 requires D; one that cannot be read has been reported already.
  if (entries === undefined && (defaultValue === undefined || configuration !== undefined)) {
    warnings.push(recovery('OCProperties has no default configuration dictionary D, so every group is on'));
  }
  // Table 101: "If BaseState is present in the document's default configuration dictionary, its value shall be ON"; the 8.11.4.4 EXAMPLE sets OFF in D, and renderers apply it.
  const baseState = entries === undefined ? undefined : reads.read(entries.get(BASE_STATE), failed);
  const base = nameOf(baseState);
  if (baseState !== undefined && baseState.kind !== 'null' && base !== 'ON') {
    warnings.push(
      recovery(
        base === 'OFF'
          ? 'the default configuration sets BaseState OFF, which is applied'
          : 'the default configuration has a BaseState other than ON or OFF, which reads as ON',
      ),
    );
  }
  for (const group of groups) {
    // A group is listed by reference; a free or stale one lists nothing, since a membership naming it reads null.
    if (group.kind === 'reference') {
      states.set(keyOf(group.objectNumber, group.generation), base === 'OFF' ? 'off' : 'on');
    }
  }
  // 8.11.4.5: BaseState applies to all the groups, then the ON and OFF arrays adjust them; OFF is applied last, so a group both arrays list is off.
  for (const [array, state] of [
    [ON, 'on'],
    [OFF, 'off'],
  ] as const) {
    for (const group of reads.items(entries?.get(array), failed)) {
      const key = group.kind === 'reference' ? keyOf(group.objectNumber, group.generation) : undefined;
      if (key !== undefined && states.has(key)) {
        states.set(key, state);
      }
    }
  }
  // 8.11.2.3 and Table 101: Intent defaults to View, "shall be View for the document's default configuration", and All "shall indicate the set of all intents"; another value is used as given.
  const intentValue = entries?.get(INTENT);
  const named = reads.names(intentValue, failed);
  const intents = named ?? ['View'];
  if (intentValue !== undefined && (named === undefined || named.length !== 1 || named[0] !== 'View')) {
    warnings.push(
      recovery(`the default configuration's Intent is not View; groups of the intents ${intents.length === 0 ? 'none' : intents.join(', ')} are used`),
    );
  }
  const printChanged = entries === undefined ? new Set<string>() : printChanges(reads, entries, states, failed);
  return { readable: true, states, intents: intents.includes('All') ? 'all' : new Set(intents), printChanged, warnings, complete };
};

const expressionLimit = (): ResourceLimitError =>
  new ResourceLimitError('visibility-expression-depth', `a visibility expression nests more than ${String(MAX_EXPRESSION_DEPTH)} arrays`);

/**
 * Reads the visibility that optional content groups and membership dictionaries give content (ISO 32000-1:2008, 8.11), under the document's default configuration as a printing application uses it (8.11.4.5).
 * One reader serves one inspection call: its reads are memoised and charged to one budget of `MAX_OPTIONAL_CONTENT_ENTRIES` array entries.
 */
export class OptionalContent {
  private readonly document: Pick<DocumentInternals, 'objects' | 'structure'>;
  private readonly reads: Reads;
  private configuration: OptionalContentConfiguration | undefined | null = null;
  private readonly byReference = new Map<string, Membership>();
  private readonly byIdentity = new WeakMap<PdfDictionaryEntries, Membership>();
  private readonly groups = new Map<string, GroupRead>();
  private readonly expressions = new Map<string, ExpressionRead>();
  private readonly active = new Set<string>();

  constructor(document: Pick<DocumentInternals, 'objects' | 'structure'>) {
    this.document = document;
    this.reads = new Reads(document.objects);
  }

  /**
   * The visibility a property list, or a form, image or annotation OC entry, gives its content: only a dictionary typed OCG or OCMD has an effect (8.11.3.2).
   * A group OCProperties OCGs does not list, one whose intents the configuration does not use, and a membership dictionary whose groups all have no effect give `none`.
   */
  membership(value: PdfDirectObject | undefined): Membership {
    const configuration = this.defaultConfiguration();
    if (configuration === undefined || value === undefined) {
      return NONE;
    }
    const key = value.kind === 'reference' ? keyOf(value.objectNumber, value.generation) : undefined;
    const known = key === undefined ? (value.kind === 'dictionary' ? this.byIdentity.get(value.entries) : undefined) : this.byReference.get(key);
    if (known !== undefined) {
      return known;
    }
    const membership = this.read(configuration, value, key);
    if (key !== undefined) {
      this.byReference.set(key, membership);
    } else if (value.kind === 'dictionary') {
      this.byIdentity.set(value.entries, membership);
    }
    return membership;
  }

  private defaultConfiguration(): OptionalContentConfiguration | undefined {
    if (this.configuration === null) {
      const warnings: Array<InspectWarning> = [];
      const catalog = this.reads.read(this.document.structure.trailer.get(ROOT), error => {
        warnings.push({ code: 'content-unreadable', detail: failureDetail(error) });
      });
      this.configuration =
        catalog === undefined
          ? { readable: false, states: new Map(), intents: new Set(), printChanged: new Set(), warnings, complete: false }
          : catalog.kind === 'dictionary'
            ? readConfiguration(this.reads, catalog.entries.get(OC_PROPERTIES))
            : undefined;
    }
    return this.configuration;
  }

  private read(configuration: OptionalContentConfiguration, value: PdfDirectObject, key: string | undefined): Membership {
    const trace: Trace = new Set();
    const failed = (): void => {
      trace.add('unreadable');
    };
    const object = this.reads.read(value, failed);
    const type = object?.kind === 'dictionary' ? nameOf(this.reads.read(object.entries.get(TYPE), failed)) : undefined;
    if (object?.kind !== 'dictionary' || (type !== 'OCG' && type !== 'OCMD')) {
      return trace.size === 0 ? NONE : this.verdict(configuration, 'none', trace, key === undefined ? 'an optional content entry' : `object ${key} R`);
    }
    const label = `${type === 'OCG' ? 'the optional content group' : 'the membership dictionary'} ${key === undefined ? 'written in place' : `${key} R`}`;
    if (!configuration.readable) {
      return this.verdict(configuration, 'none', trace, label);
    }
    const state = type === 'OCG' ? this.group(configuration, key, object.entries, trace) : this.membershipDictionary(configuration, object.entries, trace);
    return this.verdict(configuration, state, trace, label);
  }

  private verdict(configuration: OptionalContentConfiguration, state: State, notes: ReadonlySet<Note>, label: string): Membership {
    const warnings = [...configuration.warnings];
    const details: ReadonlyArray<readonly [Note, string]> = [
      ['unlisted', `${label} reads an optional content group that OCProperties OCGs does not list, which has no effect`],
      [
        'print-changed',
        `${label} reads an optional content group whose state a usage application dictionary with Event Print could change; the default configuration's state is used`,
      ],
      ['not-group', `${label} lists an OCGs entry that is not an optional content group, which is ignored`],
      ['malformed-expression', `${label} has a malformed visibility expression VE, so OCGs and P are used`],
      ['unknown-policy', `${label} has a visibility policy P other than AllOn, AnyOn, AnyOff and AllOff, which reads as AnyOn`],
    ];
    for (const [note, detail] of details) {
      if (notes.has(note)) {
        warnings.push(recovery(detail));
      }
    }
    const complete = configuration.complete && !notes.has('unreadable');
    if (notes.has('unreadable')) {
      warnings.push({ code: 'content-unreadable', detail: `${label} reads an object that cannot be read, which is ignored` });
    }
    return { visibility: state === 'none' ? 'none' : state === 'on' ? 'visible' : 'hidden', warnings, complete };
  }

  // The state of a group dictionary: none for a group OCProperties OCGs does not list (a group must be indirect to be listed, Table 100) and for one whose intents the configuration does not use (8.11.2.3: "the group shall have no effect on visibility").
  private group(configuration: OptionalContentConfiguration, key: string | undefined, entries: PdfDictionaryEntries, trace: Trace): State {
    const known = this.knownGroup(key, trace);
    if (known !== undefined) {
      return known;
    }
    const own: Trace = new Set();
    const listed = key === undefined ? undefined : configuration.states.get(key);
    let state: State = 'none';
    if (listed === undefined) {
      own.add('unlisted');
    } else {
      // Table 98: a group's Intent defaults to View.
      const intents = this.reads.names(entries.get(INTENT), () => {
        own.add('unreadable');
      }) ?? ['View'];
      const used = configuration.intents;
      if (used === 'all' || intents.some(intent => used.has(intent))) {
        state = listed;
        if (key !== undefined && configuration.printChanged.has(key)) {
          own.add('print-changed');
        }
      }
    }
    if (key !== undefined) {
      this.groups.set(key, { state, notes: own });
    }
    for (const note of own) {
      trace.add(note);
    }
    return state;
  }

  // An operand of OCGs or of a visibility expression: a group's state, `ignored` for null or a free, stale or unreadable reference (Table 99), or `other`.
  private operand(configuration: OptionalContentConfiguration, value: PdfDirectObject, trace: Trace): State | 'ignored' | 'other' {
    const key = value.kind === 'reference' ? keyOf(value.objectNumber, value.generation) : undefined;
    const known = this.knownGroup(key, trace);
    if (known !== undefined) {
      return known;
    }
    const object = this.reads.read(value, () => {
      trace.add('unreadable');
    });
    if (object === undefined || object.kind === 'null') {
      return 'ignored';
    }
    if (object.kind !== 'dictionary' || nameOf(this.reads.read(object.entries.get(TYPE), () => undefined)) !== 'OCG') {
      return 'other';
    }
    return this.group(configuration, key, object.entries, trace);
  }

  // The state of a group read before, with what its reading met.
  private knownGroup(key: string | undefined, trace: Trace): State | undefined {
    const known = key === undefined ? undefined : this.groups.get(key);
    for (const note of known?.notes ?? []) {
      trace.add(note);
    }
    return known?.state;
  }

  // Table 99: a valid VE is used in preference to OCGs and P (NOTE 2); without one, P (default AnyOn) applies to the OCGs entries that have an effect, and none having an effect leaves the dictionary without effect.
  private membershipDictionary(configuration: OptionalContentConfiguration, entries: PdfDictionaryEntries, trace: Trace): State {
    const expression = entries.get(EXPRESSION);
    if (expression !== undefined) {
      const read = this.expression(configuration, expression, 1);
      for (const note of read.notes) {
        trace.add(note);
      }
      if (read.value !== 'malformed') {
        return read.value;
      }
      trace.add('malformed-expression');
    }
    const failed = (): void => {
      trace.add('unreadable');
    };
    const groups = this.reads.read(entries.get(OCGS), failed);
    let members: ReadonlyArray<PdfDirectObject> = [];
    if (groups?.kind === 'dictionary') {
      this.reads.charge(1);
      members = [entries.get(OCGS) ?? NULL];
    } else if (groups?.kind === 'array') {
      this.reads.charge(groups.items.length);
      members = groups.items;
    }
    const states: Array<'on' | 'off'> = [];
    for (const member of members) {
      const state = this.operand(configuration, member, trace);
      if (state === 'other') {
        trace.add('not-group');
      } else if (state === 'on' || state === 'off') {
        states.push(state);
      }
    }
    const policyValue = this.reads.read(entries.get(POLICY), failed);
    const named = nameOf(policyValue);
    const policy = named !== undefined && POLICIES.has(named) ? named : 'AnyOn';
    if (policyValue !== undefined && policyValue.kind !== 'null' && policy !== named) {
      trace.add('unknown-policy');
    }
    if (states.length === 0) {
      return 'none';
    }
    const on = states.filter(state => state === 'on').length;
    const visible = policy === 'AllOn' ? on === states.length : policy === 'AnyOn' ? on > 0 : policy === 'AnyOff' ? on < states.length : on === 0;
    return visible ? 'on' : 'off';
  }

  // A visibility expression at a depth (Table 99 and the list after it): And and Or take one or more operands, Not exactly one, each a group or an expression. An operand with no effect is left out, and an expression left with none has no effect. An expression reached through a reference is read once; its height is kept so that the depth limit holds wherever it is met again.
  private expression(configuration: OptionalContentConfiguration, value: PdfDirectObject, depth: number): ExpressionRead {
    if (value.kind !== 'reference') {
      return this.expressionArray(configuration, value, depth);
    }
    const key = keyOf(value.objectNumber, value.generation);
    if (this.active.has(key)) {
      return { value: 'malformed', height: 0, notes: QUIET };
    }
    const known = this.expressions.get(key);
    if (known !== undefined) {
      if (depth + known.height - 1 > MAX_EXPRESSION_DEPTH) {
        throw expressionLimit();
      }
      return known;
    }
    this.active.add(key);
    const trace: Trace = new Set();
    const object = this.reads.read(value, () => {
      trace.add('unreadable');
    });
    const read = object === undefined ? { value: 'malformed' as const, height: 0, notes: QUIET } : this.expressionArray(configuration, object, depth);
    this.active.delete(key);
    const stored = { ...read, notes: new Set([...read.notes, ...trace]) };
    this.expressions.set(key, stored);
    return stored;
  }

  private expressionArray(configuration: OptionalContentConfiguration, value: PdfObject, depth: number): ExpressionRead {
    if (value.kind !== 'array') {
      return { value: 'malformed', height: 0, notes: QUIET };
    }
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw expressionLimit();
    }
    this.reads.charge(value.items.length);
    const [operator, ...operands] = value.items;
    const name = operator?.kind === 'name' ? nameOf(operator) : undefined;
    let malformed = !(name === 'Not' ? operands.length === 1 : (name === 'And' || name === 'Or') && operands.length > 0);
    const trace: Trace = new Set();
    const values: Array<'on' | 'off'> = [];
    let height = 1;
    // Every operand is read, malformed or not, so that the height kept is the whole expression's.
    for (const operand of operands) {
      let state: State | 'ignored' | 'other' | 'malformed';
      if (this.isExpression(operand)) {
        const read = this.expression(configuration, operand, depth + 1);
        for (const note of read.notes) {
          trace.add(note);
        }
        height = Math.max(height, read.height + 1);
        state = read.value;
      } else {
        state = this.operand(configuration, operand, trace);
      }
      if (state === 'other' || state === 'malformed') {
        malformed = true;
      } else if (state === 'on' || state === 'off') {
        values.push(state);
      }
    }
    if (malformed) {
      return { value: 'malformed', height, notes: trace };
    }
    if (values.length === 0) {
      return { value: 'none', height, notes: trace };
    }
    const on = values.includes('on');
    const result = name === 'And' ? !values.includes('off') : name === 'Or' ? on : !on;
    return { value: result ? 'on' : 'off', height, notes: trace };
  }

  // An array, or a reference to one, is an expression; a reference is resolved here only to tell the two apart.
  private isExpression(value: PdfDirectObject): boolean {
    if (value.kind === 'array') {
      return true;
    }
    if (value.kind !== 'reference') {
      return false;
    }
    return this.reads.read(value, () => undefined)?.kind === 'array';
  }
}
