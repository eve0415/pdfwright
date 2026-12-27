import type { ByteSource } from '../parse/byteSource.ts';
import type { LexContext, LexLimits } from '../parse/lexer.ts';
import type { XrefSection } from './xrefSection.ts';

import { allocate } from '../error/allocation.ts';
import { currentMeter } from '../operation/operation.ts';
import { DEFAULT_LEX_LIMITS, Lexer, isTokenLimit } from '../parse/lexer.ts';
import { chargeLexer } from '../parse/parseObject.ts';

import { loadHolders } from './loadHeld.ts';
import { MAX_GENERATION } from './xrefSection.ts';

export const ABSENT = 0;
export const FREE = 1;
export const IN_FILE = 2;
export const COMPRESSED = 3;

export type IndexType = typeof ABSENT | typeof FREE | typeof IN_FILE | typeof COMPRESSED;

export interface IndexEntry {
  readonly type: IndexType;
  /** File offset for IN_FILE, object stream number for COMPRESSED. */
  readonly location: number;
  /** Generation for IN_FILE and FREE, index within the object stream for COMPRESSED; a FREE generation is at most 65,535 and a COMPRESSED index at most MAX_GENERATION. */
  readonly generation: number;
}

/** The type of an entry a section lists: free, in the file or in an object stream. */
export type EntryType = typeof FREE | typeof IN_FILE | typeof COMPRESSED;

const ABSENT_ENTRY: IndexEntry = { type: ABSENT, location: 0, generation: 0 };

const ENTRIES = 'the cross-reference entries';
const INDEX = 'the slots of the cross-reference index';

/** The bytes of the four columns XrefEntries keeps for each entry it has room for. */
export const ENTRY_COLUMN_BYTES = 17;

// ISO 32000-1:2008, 7.5.4: "The maximum generation number is 65,535", at which an entry "shall never be reused".
const MAX_FREE_GENERATION = 65_535;

// The third field `XrefEntries` holds for an entry: a free entry's generation is held as at most 65,535, and an index within an object stream above MAX_GENERATION as MAX_GENERATION, at which no object stream holds a member (an object stream's header integers are held in one array, so it has fewer than 2^31 members), so that reading the member still refuses it.
const heldThirdField = (type: EntryType, generation: number): number =>
  type === FREE ? Math.min(generation, MAX_FREE_GENERATION) : type === COMPRESSED ? Math.min(generation, MAX_GENERATION) : generation;

/** Copies `column` into the start of `empty`, a longer column of the same kind, and returns it. */
export const grown = <T extends Uint8Array | Uint32Array | Int32Array | Float64Array>(column: T, empty: T): T => {
  empty.set(column);
  return empty;
};

/**
 * Cross-reference entries in the order a section lists them, packed in columns of 17 bytes an entry rather than held as one object each: the object number, the type, the location and the generation.
 * For an in-file entry the location is the byte offset (ISO 32000-1:2008, 7.5.4); for an entry in an object stream it is the stream's number and the generation is the index within that stream (7.5.8.3).
 * The columns are all an entry holds: a free entry's generation is held as at most 65,535 and an object-stream index as at most MAX_GENERATION, and the caller refuses an in-file generation above MAX_GENERATION.
 */
export class XrefEntries {
  /** How many entries were added. */
  count = 0;
  /** The highest object number added, or -1. */
  highest = -1;
  private numbers: Uint32Array;
  private types: Uint8Array;
  private locations: Float64Array;
  private generations: Uint32Array;

  /** Columns for `capacity` entries, which grow when more are added. */
  constructor(capacity: number) {
    // A bounded load counts the columns before they are allocated, as each section's entries are packed (ISO 32000-1:2008, 7.5.4 and 7.5.8).
    loadHolders()?.entries.reserve(ENTRY_COLUMN_BYTES * capacity);
    this.numbers = allocate(Uint32Array, capacity, ENTRIES);
    this.types = allocate(Uint8Array, capacity, ENTRIES);
    this.locations = allocate(Float64Array, capacity, ENTRIES);
    this.generations = allocate(Uint32Array, capacity, ENTRIES);
  }

  add(objectNumber: number, type: EntryType, location: number, generation: number): void {
    if (this.count === this.numbers.length) {
      this.grow();
    }
    const row = this.count++;
    this.numbers[row] = objectNumber;
    this.types[row] = type;
    this.locations[row] = location;
    this.generations[row] = heldThirdField(type, generation);
    this.highest = Math.max(this.highest, objectNumber);
  }

  // One column is copied at a time, so that the old columns are not all held beside the new ones; a bounded load counts the old and the new together until the copy ends.
  private grow(): void {
    const old = this.numbers.length;
    const capacity = Math.max(16, 2 * old);
    const holders = loadHolders();
    holders?.entries.reserve(ENTRY_COLUMN_BYTES * capacity);
    this.numbers = grown(this.numbers, allocate(Uint32Array, capacity, ENTRIES));
    this.types = grown(this.types, allocate(Uint8Array, capacity, ENTRIES));
    this.locations = grown(this.locations, allocate(Float64Array, capacity, ENTRIES));
    this.generations = grown(this.generations, allocate(Uint32Array, capacity, ENTRIES));
    holders?.entries.release(ENTRY_COLUMN_BYTES * old);
  }

  objectNumber(row: number): number {
    return this.numbers[row] ?? 0;
  }

  type(row: number): EntryType {
    const type = this.types[row];
    return type === IN_FILE || type === COMPRESSED ? type : FREE;
  }

  location(row: number): number {
    return this.locations[row] ?? 0;
  }

  generation(row: number): number {
    return this.generations[row] ?? 0;
  }
}

// The layout the index takes: numbering that is dense enough is indexed directly by object number.
const isDense = (size: number, entries: number): boolean => size <= 4 * entries + 1024;

// The bytes an object number takes in the lists a sparse index is built from and searched by.
const NUMBER_BYTES = 4;

// The bytes each slot of an index is counted at: 13 for its type, location and generation, 1 more once header checks are deferred, rounded up (docs/rendering.md, Limits), and its object number where numbering is sparse.
const slotBytes = (dense: boolean): number => (dense ? 16 : 16 + NUMBER_BYTES);

/**
 * The merged cross-reference information, one entry per object number, in typed arrays.
 * Numbering that is dense enough is indexed directly by object number; sparse numbering keeps sorted arrays searched by binary search, so one object numbered 50,000,000 does not allocate for every number below it.
 */
export class ObjectIndex {
  /** One above the highest object number with an entry. */
  readonly size: number;
  private readonly numbers: Uint32Array | undefined;
  private readonly types: Uint8Array;
  private readonly locations: Float64Array;
  private readonly generations: Uint32Array;
  /** 1 for each slot whose in-file entry has been checked against its object's header, once checks are deferred; undefined while every entry is taken as checked. */
  private checkedHeaders: Uint8Array | undefined;
  /** The slots `append` has filled. */
  private appended = 0;

  private constructor(size: number, numbers: Uint32Array | undefined, count: number) {
    this.size = size;
    this.numbers = numbers;
    this.types = allocate(Uint8Array, count, INDEX);
    this.locations = allocate(Float64Array, count, INDEX);
    this.generations = allocate(Uint32Array, count, INDEX);
  }

  /** Builds the index from tables of entries in precedence order: the first entry for an object number wins. */
  static fromTables(tables: ReadonlyArray<XrefEntries>, shift = 0): ObjectIndex {
    let highest = -1;
    let total = 0;
    for (const table of tables) {
      highest = Math.max(highest, table.highest);
      total += table.count;
    }
    const size = highest + 1;
    // A bounded load counts the index before it is allocated, at the figure every later call counts it at.
    const held = loadHolders()?.index;
    if (isDense(size, total)) {
      held?.reserve(slotBytes(true) * size);
      const index = new ObjectIndex(size, undefined, size);
      for (const table of tables) {
        for (let row = 0; row < table.count; row++) {
          index.fill(table.objectNumber(row), table.type(row), table.location(row), table.generation(row), shift);
        }
      }
      return index;
    }
    // The distinct object numbers, sorted, are the slots; each entry then fills its number's slot unless an earlier entry did.
    held?.reserve(NUMBER_BYTES * total);
    const all = allocate(Uint32Array, total, 'the object numbers of the cross-reference entries');
    let position = 0;
    for (const table of tables) {
      for (let row = 0; row < table.count; row++) {
        all[position++] = table.objectNumber(row);
      }
    }
    all.sort();
    let distinct = 0;
    for (const number of all) {
      if (distinct === 0 || all[distinct - 1] !== number) {
        all[distinct++] = number;
      }
    }
    held?.reserve(slotBytes(false) * distinct);
    const numbers = allocate(Uint32Array, distinct, 'the object numbers of the cross-reference index');
    numbers.set(all.subarray(0, distinct));
    const index = new ObjectIndex(size, numbers, distinct);
    for (const table of tables) {
      for (let row = 0; row < table.count; row++) {
        index.fill(index.slot(table.objectNumber(row)), table.type(row), table.location(row), table.generation(row), shift);
      }
    }
    held?.release(NUMBER_BYTES * total);
    return index;
  }

  /** Builds the index from cross-reference sections in search order. */
  static fromSections(sections: ReadonlyArray<XrefSection>, shift = 0): ObjectIndex {
    return ObjectIndex.fromTables(
      sections.map(section => section.entries),
      shift,
    );
  }

  /** An empty index for `count` entries whose object numbers are below `size`, which `append` fills in increasing order of object number. */
  static ascending(size: number, count: number): ObjectIndex {
    const dense = isDense(size, count);
    loadHolders()?.index.reserve(slotBytes(dense) * (dense ? size : count));
    return dense
      ? new ObjectIndex(size, undefined, size)
      : new ObjectIndex(size, allocate(Uint32Array, count, 'the object numbers of the cross-reference index'), count);
  }

  /** Adds the entry of `objectNumber`, which is above that of every entry appended before it, to an index made by `ascending`; `generation` is at most MAX_GENERATION. */
  append(objectNumber: number, type: EntryType, location: number, generation: number): void {
    const { numbers } = this;
    const slot = numbers === undefined ? objectNumber : this.appended++;
    if (numbers !== undefined) {
      numbers[slot] = objectNumber;
    }
    this.fill(slot, type, location, generation, 0);
  }

  get dense(): boolean {
    return this.numbers === undefined;
  }

  /** The bytes a bounded load and every bounded call count the index at: 16 for each object number below `size` where numbering is dense, and 20 for each number with an entry where it is sparse. */
  get heldBytes(): number {
    return slotBytes(this.dense) * this.types.length;
  }

  private fill(slot: number, type: EntryType, location: number, generation: number, shift: number): void {
    if (this.types[slot] !== ABSENT) {
      return;
    }
    this.types[slot] = type;
    this.locations[slot] = type === IN_FILE ? location + shift : location;
    // ISO 32000-1:2008, 7.5.6: "the most recent copy of each object shall be the one accessed", so only the entry that wins is held.
    this.generations[slot] = generation;
  }

  private slot(objectNumber: number): number {
    const { numbers } = this;
    if (numbers === undefined) {
      return objectNumber >= 0 && objectNumber < this.size ? objectNumber : -1;
    }
    let low = 0;
    let high = numbers.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const value = numbers[middle] ?? 0;
      if (value === objectNumber) {
        return middle;
      }
      if (value < objectNumber) {
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return -1;
  }

  get(objectNumber: number): IndexEntry {
    const slot = this.slot(objectNumber);
    if (slot < 0) {
      return ABSENT_ENTRY;
    }
    const type = this.types[slot] ?? ABSENT;
    if (type === ABSENT) {
      return ABSENT_ENTRY;
    }
    return {
      type: type === FREE || type === IN_FILE || type === COMPRESSED ? type : ABSENT,
      location: this.locations[slot] ?? 0,
      generation: this.generations[slot] ?? 0,
    };
  }

  /** Marks an in-use entry as free, as for an in-file entry whose offset is 0, its generation held as a free entry's is; a number without an entry stays absent. */
  free(objectNumber: number): void {
    const slot = this.slot(objectNumber);
    if (slot >= 0 && this.types[slot] !== ABSENT) {
      this.types[slot] = FREE;
      this.generations[slot] = heldThirdField(FREE, this.generations[slot] ?? 0);
    }
  }

  /** Leaves every in-file entry to be checked against its object's header when the object is read. */
  deferHeaderChecks(): void {
    this.checkedHeaders = allocate(Uint8Array, this.types.length, 'the header checks of the cross-reference index');
  }

  /** Whether any entry was ever left to be checked when its object is read. */
  get headerChecksDeferred(): boolean {
    return this.checkedHeaders !== undefined;
  }

  /** Whether the in-file entry of `objectNumber` needs no check against its object's header: it was checked, or checks are not deferred. */
  headerChecked(objectNumber: number): boolean {
    if (this.checkedHeaders === undefined) {
      return true;
    }
    const slot = this.slot(objectNumber);
    return slot < 0 || this.checkedHeaders[slot] === 1;
  }

  markHeaderChecked(objectNumber: number): void {
    const slot = this.slot(objectNumber);
    if (this.checkedHeaders !== undefined && slot >= 0) {
      this.checkedHeaders[slot] = 1;
    }
  }

  /** Object numbers with an in-use entry, ascending. */
  *inUse(): Generator<number> {
    for (let slot = 0; slot < this.types.length; slot++) {
      const type = this.types[slot];
      if (type === IN_FILE || type === COMPRESSED) {
        yield this.numbers === undefined ? slot : (this.numbers[slot] ?? 0);
      }
    }
  }

  /** Object numbers with an explicit free entry, ascending. */
  *freeEntries(): Generator<number> {
    for (let slot = 0; slot < this.types.length; slot++) {
      if (this.types[slot] === FREE) {
        yield this.numbers === undefined ? slot : (this.numbers[slot] ?? 0);
      }
    }
  }
}

export interface HeaderMismatch {
  readonly objectNumber: number;
  readonly offset: number;
}

// A context per use, so that interned names do not outlive it.
const quiet = ({ maxTokenBytes, maxObjectBytes }: LexLimits): LexContext => ({
  maxTokenBytes,
  maxObjectBytes,
  warn: (): void => {
    // Only the header's presence is checked here; parsing the object later reports what it finds.
  },
  names: new Map(),
});

/** Whether the bytes at `offset` begin with the header "n g obj" of the expected object, white space allowed before it (ISO 32000-1:2008, 7.3.10); the three tokens read are charged to the running operation. */
export const headerMatches = (source: ByteSource, offset: number, expected: { objectNumber: number; generation: number }, limits: LexLimits): boolean => {
  const meter = currentMeter();
  try {
    return source.parseAt(offset, quiet(limits), meter, (window, local, context, parseMeter) => {
      const lexer = new Lexer(window, local, context);
      try {
        const number = lexer.next();
        const generation = lexer.next();
        const keyword = lexer.next();
        return (
          number.kind === 'integer' &&
          number.value === expected.objectNumber &&
          generation.kind === 'integer' &&
          generation.value === expected.generation &&
          keyword.kind === 'keyword' &&
          keyword.keyword === 'obj'
        );
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    });
  } catch (error: unknown) {
    if (isTokenLimit(error)) {
      return false;
    }
    throw error;
  }
};

export interface HeaderValidation {
  /** Offsets of the cross-reference streams by object number: an entry that points at its own stream is not checked, since nothing locates a cross-reference stream through the index. */
  readonly skip: ReadonlyMap<number, number>;
  readonly offsetZero: (objectNumber: number) => void;
  /** 'on-read' reads only the headers of the entries for cross-reference streams' numbers, and leaves every other entry within the source to be checked when its object is read; default 'all'. */
  readonly headers?: 'all' | 'on-read';
}

/**
 * Checks that every in-file entry points at its object's "n g obj" header, allowing white space before it.
 * In-use entries with offset 0 are freed and reported through `offsetZero`; the first other mismatch is returned.
 * ISO 32000-1:2008, 7.5.4: an in-use entry gives "the number of bytes from the beginning of the file to the beginning of the object".
 */
export const validateHeaders = (
  source: ByteSource,
  index: ObjectIndex,
  validation: HeaderValidation,
  limits: LexLimits = DEFAULT_LEX_LIMITS,
): HeaderMismatch | undefined => {
  const { offsetZero } = validation;
  const deferred = validation.headers === 'on-read';
  if (deferred) {
    index.deferHeaderChecks();
  }
  for (const objectNumber of index.inUse()) {
    const entry = index.get(objectNumber);
    if (entry.type !== IN_FILE) {
      continue;
    }
    if (validation.skip.get(objectNumber) === entry.location) {
      index.markHeaderChecked(objectNumber);
      continue;
    }
    // An offset within the source is read only with its object; one of 0 or past the end needs no read to be refused.
    if (deferred && !validation.skip.has(objectNumber) && entry.location > 0 && entry.location < source.length) {
      continue;
    }
    const header =
      entry.location > 0 && entry.location < source.length && headerMatches(source, entry.location, { objectNumber, generation: entry.generation }, limits);
    // An entry for a cross-reference stream's own number that points elsewhere described only that stream, which nothing locates through the index, so it is dropped.
    if (!header && validation.skip.has(objectNumber)) {
      index.free(objectNumber);
      continue;
    }
    if (entry.location === 0) {
      index.free(objectNumber);
      offsetZero(objectNumber);
      continue;
    }
    if (!header) {
      return { objectNumber, offset: entry.location };
    }
    index.markHeaderChecked(objectNumber);
  }
  return undefined;
};
