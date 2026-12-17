import type { ByteSource } from '../parse/byteSource.ts';
import type { LexContext, LexLimits } from '../parse/lexer.ts';
import type { XrefEntry, XrefSection } from './xrefSection.ts';

import { currentMeter } from '../document/operation.ts';
import { allocate } from '../error/allocation.ts';
import { DEFAULT_LEX_LIMITS, Lexer, isTokenLimit } from '../parse/lexer.ts';
import { chargeLexer } from '../parse/parseObject.ts';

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
  /** Generation for IN_FILE and FREE, index within the object stream for COMPRESSED. */
  readonly generation: number;
}

/** The type of an entry a section lists: free, in the file or in an object stream. */
export type EntryType = typeof FREE | typeof IN_FILE | typeof COMPRESSED;

const TYPES: Readonly<Record<XrefEntry['type'], EntryType>> = { free: FREE, file: IN_FILE, compressed: COMPRESSED };

const ABSENT_ENTRY: IndexEntry = { type: ABSENT, location: 0, generation: 0 };

// The layout the index takes: numbering that is dense enough is indexed directly by object number.
const isDense = (size: number, entries: number): boolean => size <= 4 * entries + 1024;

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
  /** Object-stream indexes above MAX_GENERATION by slot, which `generations` cannot hold; created only when one occurs. */
  private largeIndexes: Map<number, number> | undefined;
  /** 1 for each slot whose in-file entry has been checked against its object's header, once checks are deferred; undefined while every entry is taken as checked. */
  private checkedHeaders: Uint8Array | undefined;
  /** The slots `append` has filled. */
  private appended = 0;

  private constructor(size: number, numbers: Uint32Array | undefined, count: number) {
    this.size = size;
    this.numbers = numbers;
    this.types = new Uint8Array(count);
    this.locations = new Float64Array(count);
    this.generations = new Uint32Array(count);
  }

  /** Builds the index from entries in precedence order: the first entry for an object number wins. */
  static fromEntries(entries: ReadonlyArray<XrefEntry>, shift = 0): ObjectIndex {
    let highest = -1;
    for (const entry of entries) {
      highest = Math.max(highest, entry.objectNumber);
    }
    const size = highest + 1;
    if (isDense(size, entries.length)) {
      const index = new ObjectIndex(size, undefined, size);
      for (const entry of entries) {
        index.fill(entry.objectNumber, TYPES[entry.type], entry.location, entry.generation, shift);
      }
      return index;
    }
    const order = entries
      .map((entry, position) => ({ entry, position }))
      .toSorted((left, right) => left.entry.objectNumber - right.entry.objectNumber || left.position - right.position);
    const unique = order.filter((item, position) => position === 0 || order[position - 1]?.entry.objectNumber !== item.entry.objectNumber);
    const index = new ObjectIndex(
      size,
      Uint32Array.from(unique, item => item.entry.objectNumber),
      unique.length,
    );
    for (const [slot, item] of unique.entries()) {
      index.fill(slot, TYPES[item.entry.type], item.entry.location, item.entry.generation, shift);
    }
    return index;
  }

  /** Builds the index from cross-reference sections in search order. */
  static fromSections(sections: ReadonlyArray<XrefSection>, shift = 0): ObjectIndex {
    return ObjectIndex.fromEntries(
      sections.flatMap(section => section.entries),
      shift,
    );
  }

  /** An empty index for `count` entries whose object numbers are below `size`, which `append` fills in increasing order of object number. */
  static ascending(size: number, count: number): ObjectIndex {
    return isDense(size, count)
      ? new ObjectIndex(size, undefined, size)
      : new ObjectIndex(size, allocate(Uint32Array, count, 'the object numbers of the cross-reference index'), count);
  }

  /** Adds the entry of `objectNumber`, which is above that of every entry appended before it, to an index made by `ascending`. */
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

  private fill(slot: number, type: EntryType, location: number, generation: number, shift: number): void {
    if (this.types[slot] !== ABSENT) {
      return;
    }
    this.types[slot] = type;
    this.locations[slot] = type === IN_FILE ? location + shift : location;
    // ISO 32000-1:2008, 7.5.6: "the most recent copy of each object shall be the one accessed", so only the entry that wins is held; Table 18 bounds no index within an object stream, so one above MAX_GENERATION is kept exactly and reading the member refuses an index no member has.
    if (type === COMPRESSED && generation > MAX_GENERATION) {
      this.largeIndexes ??= new Map();
      this.largeIndexes.set(slot, generation);
    } else {
      this.generations[slot] = generation;
    }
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
      generation: this.largeIndexes?.get(slot) ?? this.generations[slot] ?? 0,
    };
  }

  /** Marks an in-use entry as free, as for an in-file entry whose offset is 0; a number without an entry stays absent. */
  free(objectNumber: number): void {
    const slot = this.slot(objectNumber);
    if (slot >= 0 && this.types[slot] !== ABSENT) {
      this.types[slot] = FREE;
    }
  }

  /** Leaves every in-file entry to be checked against its object's header when the object is read. */
  deferHeaderChecks(): void {
    this.checkedHeaders = new Uint8Array(this.types.length);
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
