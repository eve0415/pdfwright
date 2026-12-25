import type { DocumentInternals } from '../document/documentInternals.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { InspectWarning, InspectWarningReason } from './inspectWarning.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { unreadable } from '../error/unreadable.ts';
import { nameOf } from '../object/objectValues.ts';
import { repeatsKey, repeatsKeys } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

import { inspectWarning } from './inspectWarning.ts';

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

/** Array entries read for optional content in one inspection call: OCProperties OCGs; the default configuration's ON, OFF, Intent and AS arrays, each AS dictionary's Category and OCGs, and its categories once more for each group it lists; a group's Intent array; a membership dictionary's OCGs, one for a single group; the elements of each visibility expression array read; for `groupsOf`, each OCGs and visibility expression array it reads again to collect its groups, a direct visibility expression array once more to check that it is valid, and each group of a nested expression, direct or referenced, it adds to the expression containing it; for each distinct pair of lists of groups `walkPaints` and `walkGeometry` merge for a paint or clip event, the groups of both lists; for each distinct list of groups `listOptionalContent` merges into the groups a page names and into those it paints, its groups once for each page; and, in `listOptionalContent`, the default configuration's Locked array and the elements of each Order array read. */
export const MAX_OPTIONAL_CONTENT_ENTRIES = 1_000_000;

/** Nested arrays of one visibility expression, the outermost counting 1. */
export const MAX_EXPRESSION_DEPTH = 32;

/** The bytes a reader counts for an entry of a map it keeps for the call, the group states and print categories of its configuration, the groups, expressions and failures it read, and the memberships it read by reference or by dictionary: the entry and its slots in a growing map, and its key, a string of an object number and generation, or a weak reference to a dictionary. */
export const OC_ENTRY_BYTES = 96;

/** The bytes a reader counts beside OC_ENTRY_BYTES for each object it could not read, beside two bytes for each UTF-16 code unit of the failure's message: the failure's object of two fields and its message's header. */
export const OC_FAILURE_BYTES = 64;

/** The bytes a reader counts for its configuration and for each membership it makes, the six it shares among values that raise no warning of their own included: an object of up to ten fields and its warnings array. */
export const OC_MEMBERSHIP_BYTES = 192;

/** The bytes a reader counts for each warning its configuration or a membership of its own keeps, beside two bytes for each UTF-16 code unit of its detail: the warning's object and its detail's header; a membership that keeps the configuration's warnings counts OC_WARNING_SLOT_BYTES for each. */
export const OC_WARNING_BYTES = 96;

/** The bytes a reader counts for each of its configuration's warnings that a membership of its own copies: its slot in the membership's warnings array. */
export const OC_WARNING_SLOT_BYTES = 16;

/** The bytes a reader counts for each list of groups `groupsOf` keeps that names at least one group: the array object. */
export const OC_GROUPS_BYTES = 32;

/** The bytes a reader counts for each group a list `groupsOf` keeps names: its slot in the list and its key, a string of an object number and generation. */
export const OC_GROUP_KEY_BYTES = 48;

// The bytes a reader counts for warnings it keeps.
const warningsBytes = (warnings: ReadonlyArray<InspectWarning>): number =>
  warnings.reduce((bytes, warning) => bytes + OC_WARNING_BYTES + 2 * warning.detail.length, 0);

/** Whether content that names an optional content group or membership dictionary is drawn: `none` when the value has no effect on visibility. */
export type Visibility = 'visible' | 'hidden' | 'none';

/** The visibility a value gives, with the warnings its reading raised; complete is false when an object it needed could not be read. */
export interface Membership {
  readonly visibility: Visibility;
  /**
   * Whether renderers read the value otherwise, so that content it hides may be drawn: a membership dictionary with a visibility expression, which Ghostscript 10.05.1 and MuPDF 1.25.1 ignore, the AllOn policy or an OCGs entry that is not a group, which MuPDF reads otherwise, an unknown policy, which Poppler 25.03 reads otherwise, an OCGs that is not an array, or, in mode `print`, a group the default configuration turns off and its own PrintState turns on, which Ghostscript 10.05.1 with `-dPrinted` and pdf.js leave off.
   */
  readonly contested: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
  readonly complete: boolean;
}

/** The default configuration of a document's optional content (ISO 32000-1:2008, 8.11.4.3 and 8.11.4.5). */
export interface OptionalContentConfiguration {
  /** False when OCProperties cannot be read, so that no group's state is known. */
  readonly readable: boolean;
  /** The array entries charged while reading this configuration. */
  readonly entryCount: number;
  /** The state of each group OCProperties OCGs lists, keyed by object number and generation. */
  readonly states: ReadonlyMap<string, 'on' | 'off'>;
  /** The intents whose groups are used, or `all`. */
  readonly intents: ReadonlySet<string> | 'all';
  /** For each listed group that a usage application dictionary with Event Print names, the categories of Table 102 of every such dictionary that names it, as `packCategory` keeps them; a group's usage dictionary is read only when the group is. */
  readonly printCategories: ReadonlyMap<string, number>;
  /** At most one warning of each kind, so that copying them into each membership costs a constant. */
  readonly warnings: ReadonlyArray<InspectWarning>;
  readonly complete: boolean;
  /** Whether the catalog, OCProperties or D repeats a key, of which Ghostscript 10.05.1 reads the first and MuPDF 1.25.1, Poppler 25.03 and this the last, so that renderers may read every group's state otherwise; under a selection, D counts only when it repeats Intent, the one entry of D a selection reads. */
  readonly repeated: boolean;
}

/**
 * The optional content groups to draw, for the `optionalContent` option of `renderPage`, `walkPaints`, `extractText` and `listColorants`: each group OCProperties OCGs lists is on when `on` holds a reference with its object number and generation, and off otherwise, as a configuration's ON and OFF arrays name groups by reference (ISO 32000-1:2008, 8.11.4.3, Table 101).
 * Everything else is read as in mode `default`: membership dictionaries with their visibility policies and expressions, form, image and annotation OC entries, and the default configuration's Intent, so a group whose intents it does not use has no effect even when `on` holds it (8.11.2.3). A reference that OCGs does not list changes nothing.
 * The array is read and copied once, before the call starts; it holds at most 1,000,000 references.
 */
export interface OptionalContentSelection {
  readonly on: ReadonlyArray<PdfReference>;
}

/** A selection as `selectedGroups` copies it: the groups it turns on, keyed by object number and generation. */
export interface SelectedGroups {
  readonly kind: 'selection';
  readonly on: ReadonlySet<string>;
}

/** How a reader reads the state of each group: under the default configuration, with each group's own PrintState applied over it, or as a selection sets it. */
export type OptionalContentReading = 'default' | 'print' | SelectedGroups;

/** What the reader resolves objects through: free and stale references are told apart before resolving. */
export type OptionalContentObjects = Pick<DocumentInternals['objects'], 'generationOf' | 'resolve'>;

type State = 'on' | 'off' | 'none';

// What reading a membership met, reported once for the value read. usage-unreadable is an object of a group's usage dictionary that cannot be read, kept apart from unreadable because usage never decides whether a group has an effect (ISO 32000-1:2008, 8.11.2.3 and 8.11.4.4), so `groupsOf` misses no group through it.
type Note =
  | 'unlisted'
  | 'print-changed'
  | 'unreadable'
  | 'missing'
  | 'not-group'
  | 'malformed-expression'
  | 'unknown-policy'
  | 'renderers-differ'
  | 'usage-unreadable';

// Each note is one bit of a set of notes, so that a group or expression read is kept as one small integer.
const NOTE_BITS = {
  unlisted: 1,
  'print-changed': 2,
  unreadable: 4,
  missing: 8,
  'not-group': 16,
  'malformed-expression': 32,
  'unknown-policy': 64,
  'renderers-differ': 128,
  'usage-unreadable': 256,
} as const satisfies Record<Note, number>;

// The notes that give a membership a warning of its own: every note but renderers-differ.
const WARNED_NOTES = 383;

// The notes a reading met, as bits of NOTE_BITS.
class Trace {
  bits = 0;

  add(note: Note): void {
    this.merge(NOTE_BITS[note]);
  }

  merge(bits: number): void {
    this.bits |= bits;
  }
}

const hasNote = (bits: number, note: Note): boolean => (bits & NOTE_BITS[note]) !== 0;

interface ExpressionRead {
  readonly value: State | 'malformed';
  /** Levels of arrays from this expression down, 1 for an expression of groups only. */
  readonly height: number;
  /** Bits of NOTE_BITS. */
  readonly notes: number;
  /** The depth of the shallowest expression still being read that this one leads back to, or Infinity; a result that leads back above itself depends on where it was entered and is not kept. */
  readonly reached: number;
}

// A state or an expression's value in two bits.
const valueCode = (value: State | 'malformed'): number => (value === 'on' ? 0 : value === 'off' ? 1 : value === 'none' ? 2 : 3);

const stateOf = (code: number): State => (code === 0 ? 'on' : code === 1 ? 'off' : 'none');

// A group read is kept as its state in the two low bits and its notes above them.
const packGroup = (state: State, notes: number): number => valueCode(state) | (notes << 2);

// An expression read is kept as its value in the two low bits, its height in the next six, at most MAX_EXPRESSION_DEPTH, and its notes above them; only a read that leads back to no expression above it is kept, so its reached is Infinity.
const packExpression = ({ value, height, notes }: ExpressionRead): number => valueCode(value) | (height << 2) | (notes << 8);

const unpackExpression = (packed: number): ExpressionRead => {
  const code = packed & 3;
  return { value: code === 3 ? 'malformed' : stateOf(code), height: (packed >> 2) & 63, notes: packed >> 8, reached: Infinity };
};

// The message and reason of the error an object raised, the only parts of it any reading reports.
interface Failure {
  readonly message: string;
  readonly reason: InspectWarningReason | undefined;
}

type Failed = (failure: Failure) => void;

const NONE: Membership = { visibility: 'none', warnings: [], complete: true, contested: false };

const NO_GROUPS: ReadonlyArray<string> = [];

// A read whose failure the visibility of the same value reports.
const ignoreFailure = (): void => undefined;

// The label groupsOf reports a value by, given its key when it is a reference.
const valueLabel = (key: string | undefined): string =>
  key === undefined ? 'an optional content value written in place' : `the optional content value ${key} R`;

const POLICIES = new Set(['AllOn', 'AnyOn', 'AnyOff', 'AllOff']);

// The categories of Table 102 a usage application dictionary can name.
const CATEGORY_NAMES = ['Print', 'View', 'Export', 'Zoom', 'User', 'Language'] as const;

const CATEGORY_KEYS: ReadonlyMap<string, Uint8Array> = new Map(CATEGORY_NAMES.map(name => [name, pdfName(name).bytes]));

const CATEGORY_CODES: ReadonlyMap<string, number> = new Map(CATEGORY_NAMES.map((name, index) => [name, index + 1]));

const PRINT_CATEGORY: ReadonlyArray<string> = ['Print'];

// A group's print categories are kept as one integer: the position in CATEGORY_NAMES plus one of each category in the order first named, three bits each. A name the table does not define is left out, since a usage dictionary is never read for it.
const packCategory = (packed: number, category: string): number => {
  const code = CATEGORY_CODES.get(category) ?? 0;
  let shift = 0;
  for (let rest = packed; rest !== 0; rest >>= 3, shift += 3) {
    if ((rest & 7) === code) {
      return packed;
    }
  }
  return code === 0 ? packed : packed | (code << shift);
};

const categoriesOf = (packed: number): Array<string> => {
  const names: Array<string> = [];
  for (let rest = packed; rest !== 0; rest >>= 3) {
    const name = CATEGORY_NAMES[(rest & 7) - 1];
    if (name !== undefined) {
      names.push(name);
    }
  }
  return names;
};

const STATE_ENTRIES: ReadonlyMap<string, string> = new Map([
  ['Print', 'PrintState'],
  ['View', 'ViewState'],
  ['Export', 'ExportState'],
]);

const keyOf = (objectNumber: number, generation: number): string => `${String(objectNumber)} ${String(generation)}`;

const recovery = (detail: string): InspectWarning => ({ code: 'optional-content', detail });

const unreadableConfiguration = (warnings: ReadonlyArray<InspectWarning>): OptionalContentConfiguration => ({
  readable: false,
  entryCount: 0,
  states: new Map(),
  intents: new Set(),
  printCategories: new Map(),
  warnings,
  complete: false,
  repeated: false,
});

/** Enforces the shared optional content array-entry limit. */
export const checkOptionalContentEntries = (count: number): void => {
  if (count > MAX_OPTIONAL_CONTENT_ENTRIES) {
    throw new ResourceLimitError(
      'optional-content-entries',
      `optional content reads more than ${String(MAX_OPTIONAL_CONTENT_ENTRIES)} array entries in one inspection`,
    );
  }
};

export class Reads {
  private readonly objects: OptionalContentObjects;
  private entries = 0;
  // The object store keeps no record of an object that failed to parse, so the failure is kept here rather than parsing the object again at each reference: its message and reason alone, since the error would keep its stack too.
  private readonly failures = new Map<string, Failure>();
  /** Takes the bytes of what the reader keeps for the call before it keeps them; undefined counts nothing. */
  readonly held: HeldCount | undefined;
  // The bytes taken through `held`, given back when the reader's call ends.
  private heldBytes = 0;

  constructor(objects: OptionalContentObjects, held?: HeldCount) {
    this.objects = objects;
    this.held = held;
  }

  // Takes `bytes` through `held`, when there is one.
  take(bytes: number): void {
    if (this.held !== undefined) {
      this.held.reserve(bytes);
      this.heldBytes += bytes;
    }
  }

  // Takes OC_ENTRY_BYTES for a key `map` does not hold yet, when there is a `held`.
  takeEntry(map: ReadonlyMap<string, unknown>, key: string): void {
    if (this.held !== undefined && !map.has(key)) {
      this.take(OC_ENTRY_BYTES);
    }
  }

  releaseHeld(): void {
    this.held?.release(this.heldBytes);
    this.heldBytes = 0;
  }

  get entryCount(): number {
    return this.entries;
  }

  charge(count: number): void {
    this.entries += count;
    checkOptionalContentEntries(this.entries);
  }

  // A value with references resolved, or undefined for null and for an object that cannot be read, which is reported through `failed`. ISO 32000-1:2008, 7.3.10 reads a reference to an undefined object as null, and Table 99 ignores "references to deleted objects", so a free reference or one whose generation is not the in-use one reads as null rather than as an error.
  read(value: PdfObject | undefined, failed: Failed): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value?.kind === 'null' ? undefined : value;
    }
    if (this.objects.generationOf(value.objectNumber) !== value.generation) {
      return undefined;
    }
    const key = keyOf(value.objectNumber, value.generation);
    const known = this.failures.get(key);
    if (known !== undefined) {
      failed(known);
      return undefined;
    }
    try {
      const object = this.objects.resolve(value.objectNumber, value.generation);
      return object.kind === 'null' ? undefined : object;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.take(OC_ENTRY_BYTES + OC_FAILURE_BYTES + 2 * error.message.length);
      const failure = { message: error.message, reason: error.reason };
      this.failures.set(key, failure);
      failed(failure);
      return undefined;
    }
  }

  // The items of an array, charged; another value is no items.
  items(value: PdfObject | undefined, failed: Failed): ReadonlyArray<PdfDirectObject> {
    const array = this.read(value, failed);
    if (array?.kind !== 'array') {
      return [];
    }
    this.charge(array.items.length);
    return array.items;
  }

  // A name or the names of an array, charged; undefined when the value is neither.
  names(value: PdfObject | undefined, failed: Failed): Array<string> | undefined {
    const read = this.read(value, failed);
    if (read?.kind === 'name') {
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

  dictionary(value: PdfObject | undefined, failed: Failed): PdfDictionaryEntries | undefined {
    const read = this.read(value, failed);
    return read?.kind === 'dictionary' ? read.entries : undefined;
  }
}

// A usage dictionary's recommendation for one category, by the list after ISO 32000-1:2008, Table 103: `maybe` where it depends on the reader's surroundings, undefined for none. A Print category without PrintState leaves the state unchanged; a group without the Language or User entry gets OFF, as "All other groups" and "otherwise" say.
const recommendation = (reads: Reads, usage: PdfDictionaryEntries | undefined, category: string, failed: Failed): 'on' | 'off' | 'maybe' | undefined => {
  // Only the names Table 102 defines are looked up, so a name no constant spells, such as one with an escaped space, is passed over rather than rebuilt.
  const key = CATEGORY_KEYS.get(category);
  if (key === undefined) {
    return undefined;
  }
  const entry = STATE_ENTRIES.get(category);
  const present = usage?.has(key) ?? false;
  if (entry === undefined) {
    if (category === 'Language' || category === 'User') {
      return present ? 'maybe' : 'off';
    }
    return category === 'Zoom' && present ? 'maybe' : undefined;
  }
  const state = nameOf(reads.read(reads.dictionary(usage?.get(key), failed)?.get(pdfName(entry).bytes), failed));
  if (state === 'ON') {
    return 'on';
  }
  return state === 'OFF' ? 'off' : undefined;
};

// The categories of the usage application dictionaries with Event Print that name each listed group. Table 103 and the paragraph after it: a group is ON only when every category of every such dictionary recommends ON, so the categories of all of them are taken together.
const printCategories = (reads: Reads, entries: PdfDictionaryEntries, states: ReadonlyMap<string, 'on' | 'off'>, failed: Failed): Map<string, number> => {
  const packedOf = new Map<string, number>();
  for (const item of reads.items(entries.get(AUTO_STATE), failed)) {
    const application = reads.dictionary(item, failed);
    if (application === undefined || nameOf(reads.read(application.get(EVENT), failed)) !== 'Print') {
      continue;
    }
    const categories = new Set(reads.names(application.get(CATEGORY), failed));
    for (const group of reads.items(application.get(OCGS), failed)) {
      const key = group.kind === 'reference' ? keyOf(group.objectNumber, group.generation) : undefined;
      if (key === undefined || !states.has(key)) {
        continue;
      }
      reads.charge(categories.size);
      reads.takeEntry(packedOf, key);
      let known = packedOf.get(key) ?? 0;
      for (const category of categories) {
        known = packCategory(known, category);
      }
      packedOf.set(key, known);
    }
  }
  return packedOf;
};

// Whether printing could give a group another state than the default configuration does: any OFF recommendation makes it OFF, whatever the categories that depend on the surroundings give.
const printChanges = (
  reads: Reads,
  { usage, categories, state }: { usage: PdfDictionaryEntries | undefined; categories: ReadonlyArray<string>; state: 'on' | 'off' },
  failed: Failed,
): boolean => {
  const found = new Set<'on' | 'off' | 'maybe'>();
  for (const category of categories) {
    const recommended = recommendation(reads, usage, category, failed);
    if (recommended !== undefined) {
      found.add(recommended);
    }
  }
  const printed = found.has('off') ? 'off' : found.has('maybe') ? 'maybe' : found.has('on') ? 'on' : undefined;
  return printed !== undefined && printed !== state;
};

/**
 * Reads the default configuration from an OCProperties value (ISO 32000-1:2008, 8.11.4.2 and 8.11.4.3), or undefined when there is none, in which case 8.11.4.2 has a reader "ignore any optional content structures in the document".
 * Where the file departs from Table 101, the reading follows what renderers draw and warns: a BaseState of OFF is applied, Unchanged and other values read as ON, and an Intent other than View is used as given.
 */
export const readOptionalContentConfiguration = (
  objects: OptionalContentObjects,
  value: PdfDirectObject | undefined,
): OptionalContentConfiguration | undefined => readConfiguration(new Reads(objects), value);

// Under a selection, which gives every listed group its state, BaseState, ON, OFF and AS are not read, so neither what they say nor how they are written is reported.
export const readConfiguration = (reads: Reads, value: PdfDirectObject | undefined, selection?: SelectedGroups): OptionalContentConfiguration | undefined => {
  let failures = 0;
  let firstFailure: Failure | undefined;
  const failed = (failure: Failure): void => {
    failures += 1;
    if (firstFailure === undefined || firstFailure.message === '') {
      firstFailure = failure;
    }
  };
  const warnings: Array<InspectWarning> = [];
  const unreadableWarnings = (): Array<InspectWarning> =>
    firstFailure === undefined
      ? []
      : [
          inspectWarning(
            'content-unreadable',
            `the optional content configuration reads ${String(failures)} objects that cannot be read, the first: ${firstFailure.message}`,
            firstFailure.reason,
          ),
        ];
  const properties = reads.read(value, failed);
  if (properties === undefined) {
    return failures === 0 ? undefined : unreadableConfiguration(unreadableWarnings());
  }
  // Table 100 makes OCProperties a dictionary that holds the default configuration D; without either, which groups are off is not known, so what optional content hides is not either.
  if (properties.kind !== 'dictionary') {
    return unreadableConfiguration([recovery('OCProperties is not a dictionary, so no group state is known and optional content is drawn')]);
  }
  const states = new Map<string, 'on' | 'off'>();
  // Table 100 and Table 101 make OCGs, ON, OFF and AS arrays; one of another type leaves which groups are off unknown, and an OCGs of another type which groups are listed.
  const shape = { malformed: false, groupsMalformed: false };
  const arrayItems = (value: PdfDirectObject | undefined): ReadonlyArray<PdfDirectObject> => {
    const read = reads.read(value, failed);
    shape.malformed ||= read !== undefined && read.kind !== 'array';
    return reads.items(read, failed);
  };
  const groups = arrayItems(properties.entries.get(OCGS));
  shape.groupsMalformed = shape.malformed;
  const before = failures;
  const configuration = reads.read(properties.entries.get(DEFAULT), failed);
  const entries = configuration?.kind === 'dictionary' ? configuration.entries : undefined;
  // Table 100 requires D; one that cannot be read has been reported already. A selection needs D only for its Intent, which defaults to View.
  if (entries === undefined && failures === before && selection === undefined) {
    warnings.push(recovery('OCProperties has no default configuration dictionary D, so every group is on'));
  }
  // Table 101: "If BaseState is present in the document's default configuration dictionary, its value shall be ON"; the 8.11.4.4 EXAMPLE sets OFF in D, and renderers apply it.
  const baseState = selection === undefined ? reads.read(entries?.get(BASE_STATE), failed) : undefined;
  const base = nameOf(baseState);
  if (baseState !== undefined && base !== 'ON') {
    warnings.push(
      recovery(
        base === 'OFF'
          ? 'the default configuration sets BaseState OFF, which is applied'
          : 'the default configuration has a BaseState other than ON or OFF, which reads as ON',
      ),
    );
  }
  // A group is listed by reference; a free or stale one lists nothing, since a membership naming it reads null. A selection turns on the listed groups it holds and turns off the others, as Table 101 has ON and OFF name groups by object number and generation.
  for (const group of groups) {
    if (group.kind === 'reference') {
      const key = keyOf(group.objectNumber, group.generation);
      reads.takeEntry(states, key);
      states.set(key, selection === undefined ? (base === 'OFF' ? 'off' : 'on') : selection.on.has(key) ? 'on' : 'off');
    }
  }
  // 8.11.4.5: BaseState applies to all the groups, then the ON and OFF arrays adjust them; OFF is applied last, so a group both arrays list is off.
  for (const [array, state] of [
    [ON, 'on'],
    [OFF, 'off'],
  ] as const) {
    if (selection !== undefined) {
      break;
    }
    for (const group of arrayItems(entries?.get(array))) {
      const key = group.kind === 'reference' ? keyOf(group.objectNumber, group.generation) : undefined;
      if (key !== undefined && states.has(key)) {
        states.set(key, state);
      }
    }
  }
  // 8.11.2.3 and Table 101: Intent defaults to View, "shall be View for the document's default configuration", and All "shall indicate the set of all intents"; another value is used as given.
  const intentValue = reads.read(entries?.get(INTENT), failed);
  const named = reads.names(intentValue, failed);
  const intents = named ?? ['View'];
  if (intentValue !== undefined && (named === undefined || named.length !== 1 || named[0] !== 'View')) {
    warnings.push(
      recovery(`the default configuration's Intent is not View; groups of the intents ${intents.length === 0 ? 'none' : intents.join(', ')} are used`),
    );
  }
  if (entries !== undefined && selection === undefined) {
    const autoState = reads.read(entries.get(AUTO_STATE), failed);
    shape.malformed ||= autoState !== undefined && autoState.kind !== 'array';
  }
  const printCategoriesOf = entries === undefined || selection !== undefined ? new Map<string, number>() : printCategories(reads, entries, states, failed);
  if (selection !== undefined) {
    return {
      readable: true,
      entryCount: reads.entryCount,
      states,
      intents: intents.includes('All') ? 'all' : new Set(intents),
      printCategories: printCategoriesOf,
      warnings: [
        ...warnings,
        ...(shape.groupsMalformed ? [recovery('OCProperties OCGs is not an array, so which groups are listed is not known')] : []),
        ...unreadableWarnings(),
      ],
      complete: failures === 0 && !shape.groupsMalformed,
      repeated: repeatsKeys(properties.entries) || (entries !== undefined && repeatsKey(entries, 'Intent')),
    };
  }
  return {
    readable: true,
    entryCount: reads.entryCount,
    states,
    intents: intents.includes('All') ? 'all' : new Set(intents),
    printCategories: printCategoriesOf,
    warnings: [
      ...warnings,
      ...(shape.malformed
        ? [recovery('the optional content configuration has an OCGs, ON, OFF or AS entry that is not an array, so which groups are off is not known')]
        : []),
      ...unreadableWarnings(),
    ],
    complete: failures === 0 && entries !== undefined && !shape.malformed,
    repeated: repeatsKeys(properties.entries) || (entries !== undefined && repeatsKeys(entries)),
  };
};

const expressionLimit = (): ResourceLimitError =>
  new ResourceLimitError('visibility-expression-depth', `a visibility expression nests more than ${String(MAX_EXPRESSION_DEPTH)} arrays`);

const MALFORMED: ExpressionRead = { value: 'malformed', height: 0, notes: 0, reached: Infinity };

/** Builds the error for a part of a selection, named by its path below the options, that is not what `expected` says. */
export type SelectionRefusal = (path: string, value: unknown, expected: string) => InvalidArgumentError;

/**
 * Checks and copies an `OptionalContentSelection` given as the `optionalContent` option, before the call reads anything, so that a change the caller makes to it during the call, from a `visit` callback for one, changes nothing: `on` is read once, its length once and checked against `MAX_OPTIONAL_CONTENT_ENTRIES` before any item is read, and each item and its fields once.
 * Each item must be a reference, as a configuration's ON array holds (ISO 32000-1:2008, 8.11.4.3, Table 101), with a positive safe-integer object number and a generation from 0 to 65535 (7.3.10 and Annex C, Table C.1); anything else throws what `refuse` builds.
 */
export const selectedGroups = (value: unknown, refuse: SelectionRefusal): SelectedGroups => {
  if (typeof value !== 'object' || value === null) {
    throw refuse('optionalContent', value, 'one of default, ignore, print or an object with an array of references on');
  }
  const on = 'on' in value ? value.on : undefined;
  if (!Array.isArray(on)) {
    throw refuse('optionalContent.on', on, 'an array of references');
  }
  const { length } = on;
  if (length > MAX_OPTIONAL_CONTENT_ENTRIES) {
    throw refuse('optionalContent.on', on, `an array of at most ${String(MAX_OPTIONAL_CONTENT_ENTRIES)} references`);
  }
  const keys = new Set<string>();
  for (let index = 0; index < length; index++) {
    const item: unknown = on[index];
    const path = `optionalContent.on[${String(index)}]`;
    if (typeof item !== 'object' || item === null) {
      throw refuse(path, item, 'a reference');
    }
    const kind = 'kind' in item ? item.kind : undefined;
    const objectNumber = 'objectNumber' in item ? item.objectNumber : undefined;
    const generation = 'generation' in item ? item.generation : undefined;
    if (kind !== 'reference') {
      throw refuse(path, item, 'a reference');
    }
    if (typeof objectNumber !== 'number' || !Number.isSafeInteger(objectNumber) || objectNumber < 1) {
      throw refuse(`${path}.objectNumber`, objectNumber, 'a positive safe integer');
    }
    if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0 || generation > 65_535) {
      throw refuse(`${path}.generation`, generation, 'an integer from 0 to 65535');
    }
    keys.add(keyOf(objectNumber, generation));
  }
  return { kind: 'selection', on: keys };
};

/** An inspection entry's `optionalContent` option, `default` when absent or null, with a selection checked and copied by `selectedGroups`; any other mode outside the type, as a caller without type checking can pass, is refused rather than read as one of the others. */
export const optionalContentMode = (caller: string, value: unknown): 'ignore' | OptionalContentReading => {
  const mode = value ?? 'default';
  if (mode === 'default' || mode === 'ignore' || mode === 'print') {
    return mode;
  }
  return selectedGroups(mode, (path, shown, expected) => new InvalidArgumentError(`${caller}: ${path} ${shownValue(shown)} is not ${expected}`));
};

/**
 * Reads the visibility that optional content groups and membership dictionaries give content (ISO 32000-1:2008, 8.11), under the document's default configuration as a printing application uses it (8.11.4.5) in mode `default`, in mode `print` with each group's own PrintState applied over it, as some renderers do when they print, and under a selection with each listed group on or off as the selection says and the configuration's Intent applied (8.11.4.3, Table 101, and 8.11.2.3).
 * One reader serves one inspection call: its reads are memoised and charged to one budget of `MAX_OPTIONAL_CONTENT_ENTRIES` array entries.
 */
export class OptionalContent {
  private readonly document: Pick<DocumentInternals, 'objects' | 'structure'>;
  private readonly reads: Reads;
  private configuration: OptionalContentConfiguration | undefined | null = null;
  private readonly byReference = new Map<string, Membership>();
  private readonly byIdentity = new WeakMap<PdfDictionaryEntries, Membership>();
  // The membership of each visibility and contested value whose reading met no note with a warning, shared by every value that gives it.
  private readonly plain: Array<Membership | undefined> = [];
  // Each group read, by reference, as packGroup gives it.
  private readonly groups = new Map<string, number>();
  // Each expression read that is kept, by reference, as packExpression gives it.
  private readonly expressions = new Map<string, number>();
  // The expressions being read, by reference, with the depth each was entered at.
  private readonly active = new Map<string, number>();
  // The groups each value given to groupsOf names, by reference or by dictionary, and the groups each valid expression reached through a reference names.
  private readonly groupsByReference = new Map<string, ReadonlyArray<string>>();
  private readonly groupsByIdentity = new WeakMap<PdfDictionaryEntries, ReadonlyArray<string>>();
  private readonly expressionGroups = new Map<string, ReadonlyArray<string>>();
  // The values given to groupsOf whose reading met an object that cannot be read, by reference or by dictionary.
  private readonly unreadableByReference = new Map<string, true>();
  private readonly unreadableByIdentity = new WeakSet<PdfDictionaryEntries>();
  private readonly mode: OptionalContentReading;

  /**
   * `held`, where given, takes the bytes of what the reader keeps for its call before it keeps them, and releaseHeld gives them back: OC_ENTRY_BYTES for each entry of the maps it keeps, the state of each group its configuration lists and the print categories of each group a usage application dictionary with Event Print names (ISO 32000-1:2008, 8.11.4.3 and 8.11.4.4), and each group (8.11.2.1), visibility expression (8.11.2.2) and membership by reference or by dictionary it reads; OC_FAILURE_BYTES more and two bytes for each UTF-16 code unit of the message for each object it cannot read; OC_MEMBERSHIP_BYTES for its configuration, with OC_ENTRY_BYTES and two bytes for each UTF-16 code unit of each intent it uses (8.11.2.3) and the bytes of its warnings, as OC_WARNING_BYTES gives them; for each membership it makes, OC_MEMBERSHIP_BYTES, with, for one that keeps warnings of its own, OC_WARNING_SLOT_BYTES for each warning of the configuration it copies and the bytes of each of its own; and for each value `groupsOf` reads and each expression reached through a reference whose groups it collects, OC_ENTRY_BYTES, with OC_GROUPS_BYTES for a list that names a group and OC_GROUP_KEY_BYTES for each group it names, and OC_ENTRY_BYTES more for a value whose reading met an object that cannot be read other than one of a group's usage dictionary. Each figure is at least what it counts holds in V8, and identical input is counted identically by a freshly made reader.
   */
  constructor(document: Pick<DocumentInternals, 'objects' | 'structure'>, mode: OptionalContentReading = 'default', held?: HeldCount) {
    this.document = document;
    this.reads = new Reads(document.objects, held);
    this.mode = mode;
  }

  /** Gives back what the reader took through the `held` it was made with, which its maker calls when the call ends. */
  releaseHeld(): void {
    this.reads.releaseHeld();
  }

  /** Charges `count` entries to the reader's budget of MAX_OPTIONAL_CONTENT_ENTRIES, for work a caller does over the groups `groupsOf` gives, and throws ResourceLimitError `optional-content-entries` past it. */
  chargeEntries(count: number): void {
    this.reads.charge(count);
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
      this.reads.takeEntry(this.byReference, key);
      this.byReference.set(key, membership);
    } else if (value.kind === 'dictionary') {
      this.reads.take(OC_ENTRY_BYTES);
      this.byIdentity.set(value.entries, membership);
    }
    return membership;
  }

  /**
   * The groups whose states decide the visibility a property list, or a form, image or annotation OC entry, gives its content, as keys of object number and generation in the order first named: a group gives itself, and a membership dictionary with a valid visibility expression VE the groups the expression names, at any depth, and otherwise the groups its OCGs names (ISO 32000-1:2008, 8.11.2.2, Table 99, NOTE 2: a valid VE is used in preference to OCGs and P).
   * Whether a group's state makes the content visible or hidden does not matter, so a group under the AllOff policy or a Not operator counts. Only a group that OCProperties OCGs lists and whose intents the configuration uses counts, since any other "shall have no effect on visibility" (8.11.2.3); a value that has no effect, a membership dictionary whose expression has no effect among them, names none.
   * It reads only what `membership` reads for the value, with the same limits, memoises its answer for each value, and charges the arrays it reads again to the same entries; a visibility expression nested past MAX_EXPRESSION_DEPTH throws ResourceLimitError `visibility-expression-depth`, as `membership` does.
   * When reading the value met an object that cannot be read, so that a group it names may be missing from the answer, it calls `unreadable` with a label of the value, each time it is given the value; an object of a group's usage dictionary is not such an object, since usage never decides whether a group has an effect.
   */
  groupsOf(value: PdfDirectObject | undefined, unreadable: (label: string) => void = ignoreFailure): ReadonlyArray<string> {
    const configuration = this.defaultConfiguration();
    if (configuration?.readable !== true || value === undefined) {
      return NO_GROUPS;
    }
    const key = value.kind === 'reference' ? keyOf(value.objectNumber, value.generation) : undefined;
    const known = key === undefined ? (value.kind === 'dictionary' ? this.groupsByIdentity.get(value.entries) : undefined) : this.groupsByReference.get(key);
    if (known !== undefined) {
      if (key === undefined ? value.kind === 'dictionary' && this.unreadableByIdentity.has(value.entries) : this.unreadableByReference.has(key)) {
        unreadable(valueLabel(key));
      }
      return known;
    }
    const trace = new Trace();
    const groups = this.namedGroups(configuration, value, key, trace);
    if (hasNote(trace.bits, 'unreadable')) {
      if (key !== undefined) {
        this.reads.takeEntry(this.unreadableByReference, key);
        this.unreadableByReference.set(key, true);
      } else if (value.kind === 'dictionary') {
        this.reads.take(OC_ENTRY_BYTES);
        this.unreadableByIdentity.add(value.entries);
      }
      unreadable(valueLabel(key));
    }
    if (key !== undefined) {
      this.keepGroups(this.groupsByReference, key, groups);
    } else if (value.kind === 'dictionary') {
      this.takeGroups(groups);
      this.groupsByIdentity.set(value.entries, groups);
    }
    return groups;
  }

  // Takes what a kept list of groups holds, beside its entry in the map that keeps it.
  private takeGroups(groups: ReadonlyArray<string>): void {
    this.reads.take(OC_ENTRY_BYTES + (groups.length === 0 ? 0 : OC_GROUPS_BYTES + groups.length * OC_GROUP_KEY_BYTES));
  }

  private keepGroups(map: Map<string, ReadonlyArray<string>>, key: string, groups: ReadonlyArray<string>): void {
    this.takeGroups(groups);
    map.set(key, groups);
  }

  // The groups a value names, read as `read` reads its visibility, with what the reading met in `trace`: a free or stale reference and anything but a dictionary typed OCG or OCMD name none.
  private namedGroups(configuration: OptionalContentConfiguration, value: PdfDirectObject, key: string | undefined, trace: Trace): ReadonlyArray<string> {
    const failed = (): void => {
      trace.add('unreadable');
    };
    const object = this.reads.read(value, failed);
    const type = object?.kind === 'dictionary' ? nameOf(this.reads.read(object.entries.get(TYPE), failed)) : undefined;
    if (object?.kind !== 'dictionary') {
      return NO_GROUPS;
    }
    if (type === 'OCG') {
      return key !== undefined && this.group(configuration, key, object.entries, trace) !== 'none' ? [key] : NO_GROUPS;
    }
    return type === 'OCMD' ? this.membershipGroups(configuration, object.entries, trace) : NO_GROUPS;
  }

  // The groups a membership dictionary names, by the rule `membershipDictionary` decides its state with: the expression's when it is valid, otherwise those of OCGs. A valid expression read every object it names, so only reading it can meet one that cannot be read.
  private membershipGroups(configuration: OptionalContentConfiguration, entries: PdfDictionaryEntries, trace: Trace): ReadonlyArray<string> {
    const failed = (): void => {
      trace.add('unreadable');
    };
    const expression = entries.get(EXPRESSION);
    if (this.reads.read(expression, failed) !== undefined && expression !== undefined) {
      const read = this.expression(configuration, expression, 1);
      trace.merge(read.notes);
      if (read.value !== 'malformed') {
        return this.expressionGroupsOf(configuration, expression);
      }
    }
    const groups = this.reads.read(entries.get(OCGS), failed);
    let members: ReadonlyArray<PdfDirectObject> = [];
    if (groups?.kind === 'array') {
      this.reads.charge(groups.items.length);
      members = groups.items;
    } else if (groups !== undefined) {
      this.reads.charge(1);
      members = [entries.get(OCGS) ?? { kind: 'null' }];
    }
    const found = new Set<string>();
    for (const member of members) {
      this.addOperand(configuration, member, found, trace);
    }
    return found.size === 0 ? NO_GROUPS : [...found];
  }

  // Adds an operand of OCGs or of an expression to `found` when it is a group with an effect, with what reading it met in `trace`.
  private addOperand(configuration: OptionalContentConfiguration, operand: PdfDirectObject, found: Set<string>, trace: Trace): void {
    const state = this.operand(configuration, operand, trace);
    if ((state === 'on' || state === 'off') && operand.kind === 'reference') {
      found.add(keyOf(operand.objectNumber, operand.generation));
    }
  }

  // The groups a valid expression names. `expression` has read it whole, so it has no cycle and nests no deeper than MAX_EXPRESSION_DEPTH; an expression reached through a reference is collected once, so an expression that names another many times costs the entries of its own arrays and of the groups it takes from each.
  private expressionGroupsOf(configuration: OptionalContentConfiguration, value: PdfDirectObject): ReadonlyArray<string> {
    if (value.kind !== 'reference') {
      return this.expressionArrayGroups(configuration, value);
    }
    const key = keyOf(value.objectNumber, value.generation);
    const known = this.expressionGroups.get(key);
    if (known !== undefined) {
      return known;
    }
    const object = this.reads.read(value, ignoreFailure);
    const groups = object === undefined ? NO_GROUPS : this.expressionArrayGroups(configuration, object);
    this.keepGroups(this.expressionGroups, key, groups);
    return groups;
  }

  private expressionArrayGroups(configuration: OptionalContentConfiguration, value: PdfObject): ReadonlyArray<string> {
    if (value.kind !== 'array') {
      return NO_GROUPS;
    }
    this.reads.charge(value.items.length);
    const found = new Set<string>();
    for (const operand of value.items.slice(1)) {
      if (this.isExpression(operand)) {
        const groups = this.expressionGroupsOf(configuration, operand);
        this.reads.charge(groups.length);
        for (const group of groups) {
          found.add(group);
        }
      } else {
        this.addOperand(configuration, operand, found, new Trace());
      }
    }
    return found.size === 0 ? NO_GROUPS : [...found];
  }

  private defaultConfiguration(): OptionalContentConfiguration | undefined {
    if (this.configuration === null) {
      const warnings: Array<InspectWarning> = [];
      const catalog = this.reads.read(this.document.structure.trailer.get(ROOT), ({ message, reason }) => {
        warnings.push(inspectWarning('content-unreadable', `the document catalog cannot be read: ${message}`, reason));
      });
      let configuration: OptionalContentConfiguration | undefined;
      if (warnings.length > 0) {
        configuration = unreadableConfiguration(warnings);
      } else {
        const selection = typeof this.mode === 'object' ? this.mode : undefined;
        const read = catalog?.kind === 'dictionary' ? readConfiguration(this.reads, catalog.entries.get(OC_PROPERTIES), selection) : undefined;
        configuration = read !== undefined && catalog?.kind === 'dictionary' && repeatsKeys(catalog.entries) ? { ...read, repeated: true } : read;
      }
      // Taken before the configuration is kept, so that a refused take leaves it unkept and the next membership reads and takes it again.
      if (this.reads.held !== undefined && configuration !== undefined) {
        const { intents, warnings: kept } = configuration;
        const intentBytes = intents === 'all' ? 0 : [...intents].reduce((bytes, intent) => bytes + OC_ENTRY_BYTES + 2 * intent.length, 0);
        this.reads.take(OC_MEMBERSHIP_BYTES + intentBytes + warningsBytes(kept));
      }
      this.configuration = configuration;
    }
    return this.configuration;
  }

  private read(configuration: OptionalContentConfiguration, value: PdfDirectObject, key: string | undefined): Membership {
    const trace = new Trace();
    const failed = (): void => {
      trace.add('unreadable');
    };
    // 7.3.10 reads a reference to an object that does not exist as null, which has no effect; the group or membership dictionary it named is lost, so what it hid is not known.
    if (value.kind === 'reference' && this.document.objects.generationOf(value.objectNumber) !== value.generation) {
      return this.verdict(configuration, 'none', NOTE_BITS.missing, `object ${keyOf(value.objectNumber, value.generation)} R`);
    }
    const object = this.reads.read(value, failed);
    if (object?.kind === 'dictionary' && repeatsKeys(object.entries)) {
      trace.add('renderers-differ');
    }
    const type = object?.kind === 'dictionary' ? nameOf(this.reads.read(object.entries.get(TYPE), failed)) : undefined;
    if (object?.kind !== 'dictionary' || (type !== 'OCG' && type !== 'OCMD')) {
      return trace.bits === 0 ? NONE : this.verdict(configuration, 'none', trace.bits, key === undefined ? 'an optional content entry' : `object ${key} R`);
    }
    const label = `${type === 'OCG' ? 'the optional content group' : 'the membership dictionary'} ${key === undefined ? 'written in place' : `${key} R`}`;
    if (!configuration.readable) {
      return this.verdict(configuration, 'none', trace.bits, label);
    }
    const state = type === 'OCG' ? this.group(configuration, key, object.entries, trace) : this.membershipDictionary(configuration, object.entries, trace);
    return this.verdict(configuration, state, trace.bits, label);
  }

  private verdict(configuration: OptionalContentConfiguration, state: State, notes: number, label: string): Membership {
    const visibility = state === 'none' ? 'none' : state === 'on' ? 'visible' : 'hidden';
    const contested = hasNote(notes, 'renderers-differ') || configuration.repeated;
    // Without a warning of its own, a membership is the configuration's warnings and completeness with this visibility, so one object serves every value that gives it; one with warnings of its own keeps them, since a page reports each warning object once.
    if ((notes & WARNED_NOTES) === 0) {
      const index = (state === 'none' ? 0 : state === 'on' ? 2 : 4) + (contested ? 1 : 0);
      let shared = this.plain[index];
      if (shared === undefined) {
        this.reads.take(OC_MEMBERSHIP_BYTES);
        shared = { visibility, warnings: configuration.warnings, complete: configuration.complete, contested };
        this.plain[index] = shared;
      }
      return shared;
    }
    const details: ReadonlyArray<readonly [Note, string]> = [
      ['unlisted', `${label} reads an optional content group that OCProperties OCGs does not list, which has no effect`],
      [
        'print-changed',
        this.mode === 'print'
          ? `${label} reads an optional content group whose state printing could change otherwise than its own PrintState does, through a usage application dictionary with Event Print, or by a renderer that applies only a PrintState of OFF leaving off a group the default configuration turns off; the default configuration's state with the group's own PrintState applied is used`
          : `${label} reads an optional content group whose state printing could change, through its own PrintState or a usage application dictionary with Event Print; the default configuration's state is used`,
      ],
      ['missing', `${label}, named as optional content, does not exist, so it has no effect and what it hid is not known`],
      ['not-group', `${label} lists an OCGs entry that is not an optional content group, which is ignored`],
      ['malformed-expression', `${label} has a malformed visibility expression VE, so OCGs and P are used`],
      ['unknown-policy', `${label} has a visibility policy P other than AllOn, AnyOn, AnyOff and AllOff, which reads as AnyOn`],
    ];
    const own = details.flatMap(([note, detail]) => (hasNote(notes, note) ? [recovery(detail)] : []));
    if (hasNote(notes, 'unreadable') || hasNote(notes, 'usage-unreadable')) {
      own.push({ code: 'content-unreadable', detail: `${label} reads an object that cannot be read, which is ignored` });
    }
    if (this.reads.held !== undefined) {
      this.reads.take(OC_MEMBERSHIP_BYTES + configuration.warnings.length * OC_WARNING_SLOT_BYTES + warningsBytes(own));
    }
    const warnings = [...configuration.warnings, ...own];
    return {
      visibility,
      warnings,
      complete: configuration.complete && !hasNote(notes, 'unreadable') && !hasNote(notes, 'usage-unreadable') && !hasNote(notes, 'missing'),
      contested,
    };
  }

  // The state of a group dictionary: none for a group OCProperties OCGs does not list (a group must be indirect to be listed, Table 100) and for one whose intents the configuration does not use (8.11.2.3: "the group shall have no effect on visibility").
  private group(configuration: OptionalContentConfiguration, key: string | undefined, entries: PdfDictionaryEntries, trace: Trace): State {
    const known = this.knownGroup(key, trace);
    if (known !== undefined) {
      return known;
    }
    const own = new Trace();
    if (repeatsKeys(entries)) {
      own.add('renderers-differ');
    }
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
      }
      // 8.11.4.5 applies usage only through AS, for viewer and printing applications; a selection sets every listed group's state itself, so no usage is read for it and no note says printing could change it.
      if (state !== 'none' && typeof this.mode !== 'object') {
        const failed = (): void => {
          own.add('usage-unreadable');
        };
        const usage = this.reads.dictionary(entries.get(USAGE), failed);
        const named = key === undefined ? undefined : configuration.printCategories.get(key);
        const changes = (categories: ReadonlyArray<string>, from: 'on' | 'off'): boolean =>
          printChanges(this.reads, { usage, categories, state: from }, failed);
        if (this.mode === 'print') {
          // Table 102: PrintState is the state the group "shall be set to" when printed. It is applied in both directions without applying AS, as MuPDF 1.25.1 prints; 8.11.4.5 applies usage only through AS, whose Zoom, User and Language categories depend on surroundings a renderer does not have.
          const printed = recommendation(this.reads, usage, 'Print', failed);
          const applied = printed === 'on' || printed === 'off' ? printed : listed;
          state = applied;
          if (listed === 'off' && applied === 'on') {
            // Ghostscript 10.05.1 with -dPrinted and pdf.js apply a PrintState of OFF only, so they leave this group off, and what a membership dictionary hides through it, under AllOff for one, they draw.
            own.add('print-changed');
            own.add('renderers-differ');
          } else if (named !== undefined && changes(categoriesOf(named), applied)) {
            // 8.11.4.5 has a printing application apply the AS dictionaries with Event Print, which this reading does not.
            own.add('print-changed');
          }
        } else {
          // 8.11.4.5 has a printing application use D alone, but some renderers apply a group's own PrintState whenever they print, so that is judged apart from the AS dictionaries that name the group.
          if ((named !== undefined && changes(categoriesOf(named), listed)) || changes(PRINT_CATEGORY, listed)) {
            own.add('print-changed');
          }
        }
      }
    }
    if (key !== undefined) {
      this.reads.takeEntry(this.groups, key);
      this.groups.set(key, packGroup(state, own.bits));
    }
    trace.merge(own.bits);
    return state;
  }

  // An operand of OCGs or of a visibility expression: a group's state, `absent` for null or a free, stale or unreadable reference, or `other`.
  private operand(configuration: OptionalContentConfiguration, value: PdfDirectObject, trace: Trace): State | 'absent' | 'other' {
    const key = value.kind === 'reference' ? keyOf(value.objectNumber, value.generation) : undefined;
    const known = this.knownGroup(key, trace);
    if (known !== undefined) {
      return known;
    }
    const failed = (): void => {
      trace.add('unreadable');
    };
    const object = this.reads.read(value, failed);
    if (object === undefined) {
      return 'absent';
    }
    if (object.kind !== 'dictionary' || nameOf(this.reads.read(object.entries.get(TYPE), failed)) !== 'OCG') {
      return 'other';
    }
    return this.group(configuration, key, object.entries, trace);
  }

  // The state of a group read before, with what its reading met.
  private knownGroup(key: string | undefined, trace: Trace): State | undefined {
    const known = key === undefined ? undefined : this.groups.get(key);
    if (known === undefined) {
      return undefined;
    }
    trace.merge(known >> 2);
    return stateOf(known & 3);
  }

  // Table 99: a valid VE is used in preference to OCGs and P (NOTE 2); without one, P (default AnyOn) applies to the OCGs entries that have an effect, ignoring "Null values or references to deleted objects", and none having an effect leaves the dictionary without effect.
  private membershipDictionary(configuration: OptionalContentConfiguration, entries: PdfDictionaryEntries, trace: Trace): State {
    const failed = (): void => {
      trace.add('unreadable');
    };
    const expression = entries.get(EXPRESSION);
    if (this.reads.read(expression, failed) !== undefined && expression !== undefined) {
      trace.add('renderers-differ');
      const read = this.expression(configuration, expression, 1);
      trace.merge(read.notes);
      if (read.value !== 'malformed') {
        return read.value;
      }
      trace.add('malformed-expression');
    }
    const groups = this.reads.read(entries.get(OCGS), failed);
    let members: ReadonlyArray<PdfDirectObject> = [];
    if (groups?.kind === 'array') {
      this.reads.charge(groups.items.length);
      members = groups.items;
    } else if (groups !== undefined) {
      this.reads.charge(1);
      members = [entries.get(OCGS) ?? { kind: 'null' }];
      trace.add('renderers-differ');
    }
    const states: Array<'on' | 'off'> = [];
    for (const member of members) {
      const state = this.operand(configuration, member, trace);
      if (state === 'other') {
        trace.add('not-group');
      }
      if (state === 'on' || state === 'off') {
        states.push(state);
      } else {
        trace.add('renderers-differ');
      }
    }
    const policyValue = this.reads.read(entries.get(POLICY), failed);
    const named = nameOf(policyValue);
    const policy = named !== undefined && POLICIES.has(named) ? named : 'AnyOn';
    if (policyValue !== undefined && policy !== named) {
      trace.add('unknown-policy');
    }
    if (policyValue !== undefined && named !== 'AnyOn' && named !== 'AnyOff' && named !== 'AllOff') {
      trace.add('renderers-differ');
    }
    if (states.length === 0) {
      return 'none';
    }
    const on = states.filter(state => state === 'on').length;
    const visible = policy === 'AllOn' ? on === states.length : policy === 'AnyOn' ? on > 0 : policy === 'AnyOff' ? on < states.length : on === 0;
    return visible ? 'on' : 'off';
  }

  // A visibility expression at a depth (Table 99 and the list after it). An expression reached through a reference is read once and its height kept, so that the depth limit holds wherever it is met again; one that leads back to an expression entered above it is read again wherever it is met, since what it reaches depends on that.
  private expression(configuration: OptionalContentConfiguration, value: PdfDirectObject, depth: number): ExpressionRead {
    if (value.kind !== 'reference') {
      return this.expressionArray(configuration, value, depth);
    }
    const key = keyOf(value.objectNumber, value.generation);
    const entered = this.active.get(key);
    if (entered !== undefined) {
      return { ...MALFORMED, reached: entered };
    }
    const packed = this.expressions.get(key);
    if (packed !== undefined) {
      const known = unpackExpression(packed);
      if (depth + known.height - 1 > MAX_EXPRESSION_DEPTH) {
        throw expressionLimit();
      }
      return known;
    }
    const trace = new Trace();
    const object = this.reads.read(value, () => {
      trace.add('unreadable');
    });
    let read: ExpressionRead = { ...MALFORMED, notes: trace.bits };
    if (object !== undefined) {
      this.active.set(key, depth);
      try {
        read = this.expressionArray(configuration, object, depth);
      } finally {
        this.active.delete(key);
      }
    }
    if (read.reached < depth) {
      return read;
    }
    const stored = { ...read, reached: Infinity };
    this.reads.takeEntry(this.expressions, key);
    this.expressions.set(key, packExpression(stored));
    return stored;
  }

  // And and Or take one or more operands and Not exactly one, each a group or an expression. A group with no effect, unlisted or of an unused intent (8.11.2.3), is left out, and an expression left with no operand has no effect; any other operand, null among them, makes the expression malformed.
  private expressionArray(configuration: OptionalContentConfiguration, value: PdfObject, depth: number): ExpressionRead {
    if (value.kind !== 'array') {
      return MALFORMED;
    }
    if (depth > MAX_EXPRESSION_DEPTH) {
      throw expressionLimit();
    }
    this.reads.charge(value.items.length);
    const [operator, ...operands] = value.items;
    const name = operator?.kind === 'name' ? nameOf(operator) : undefined;
    let malformed = !(name === 'Not' ? operands.length === 1 : (name === 'And' || name === 'Or') && operands.length > 0);
    const trace = new Trace();
    const values: Array<'on' | 'off'> = [];
    let height = 1;
    let reached = Infinity;
    // Every operand is read, malformed or not, so that the height kept is the whole expression's.
    for (const operand of operands) {
      let state: State | 'absent' | 'other' | 'malformed';
      if (this.isExpression(operand)) {
        const read = this.expression(configuration, operand, depth + 1);
        trace.merge(read.notes);
        height = Math.max(height, read.height + 1);
        reached = Math.min(reached, read.reached);
        state = read.value;
      } else {
        state = this.operand(configuration, operand, trace);
      }
      if (state === 'absent' || state === 'other' || state === 'malformed') {
        malformed = true;
      } else if (state === 'on' || state === 'off') {
        values.push(state);
      }
    }
    if (malformed) {
      return { value: 'malformed', height, notes: trace.bits, reached };
    }
    if (values.length === 0) {
      return { value: 'none', height, notes: trace.bits, reached };
    }
    const on = values.includes('on');
    const result = name === 'And' ? !values.includes('off') : name === 'Or' ? on : !on;
    return { value: result ? 'on' : 'off', height, notes: trace.bits, reached };
  }

  // An array, or a reference to one, is an expression; a reference is resolved here only to tell the two apart.
  private isExpression(value: PdfDirectObject): boolean {
    if (value.kind === 'array') {
      return true;
    }
    return value.kind === 'reference' && this.reads.read(value, () => undefined)?.kind === 'array';
  }
}
