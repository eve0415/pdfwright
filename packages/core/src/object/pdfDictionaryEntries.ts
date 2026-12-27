import type { PdfDirectObject, ReadonlyPdfDictionary } from './pdfObject.ts';

import { copiedBytes } from '../error/allocation.ts';

import { LongNameKeys } from './longNameKeys.ts';
import { acceptsName, assertNameBytes } from './nameBytes.ts';

// The most bytes of a name ISO 32000-1:2008, Annex C, Table C.1 allows, which nearly every name keeps to.
const SHORT = 127;

// The text `latin1` gives, built a character at a time whatever its length: this runs for every name read or stored, and a name of 13 to 127 bytes takes about a third of the time so.
const byteKey = (bytes: Uint8Array): string => {
  let key = '';
  for (const byte of bytes) {
    key += String.fromCodePoint(byte);
  }
  return key;
};

// The key a name of these characters is stored under, or undefined when only a name not stored can have them.
const keyOf = (longNames: LongNameKeys | undefined, name: string): string | undefined => (name.length > SHORT ? longNames?.find(name) : name);

const storedIn = <Entry>(values: ReadonlyMap<string, Entry>, longNames: LongNameKeys | undefined, name: string): Entry | undefined => {
  const key = keyOf(longNames, name);
  return key === undefined ? undefined : values.get(key);
};

// Reads an instance's count of null entries; the class sets it in its static block, so the count stays out of its public type.
let nullCount: (entries: PdfDictionaryEntries) => number = () => 0;

// Whether an instance stores a null value under a name.
let nullAt: (entries: PdfDictionaryEntries, nameBytes: Uint8Array) => boolean = () => false;

// Reads an instance's count of stored keys, null entries included.
let storedCount: (entries: PdfDictionaryEntries) => number = () => 0;

// Reads the value an instance stores under the name whose bytes are the code units of a string, each from U+0000 to U+00FF.
let valueNamed: (entries: PdfDictionaryEntries, name: string) => PdfDirectObject | undefined = () => undefined;

// Calls `visit` with each name an instance stores with a value other than null, uncopied, and with the value, in the order entries() yields them.
let visitEntries: (entries: PdfDictionaryEntries, visit: (nameBytes: Uint8Array, value: PdfDirectObject) => void) => void = () => undefined;

// Calls `visit` with each name an instance stores and its value, null values included, uncopied.
let visitStored: (entries: PdfDictionaryEntries, visit: (nameBytes: Uint8Array, value: PdfDirectObject) => void) => void = () => undefined;

// Whether a value is an instance of the class, proxies excepted, found without running any code of the value's own.
let isEntries: (value: unknown) => value is PdfDictionaryEntries;

// The class's prototype and its own get and entries, as the class defined them, so that a change made later to the prototype is not mistaken for them.
let ownPrototype: object | undefined;
let ownGet: unknown;
let ownEntries: unknown;

// Whether an instance reads `name` as the class's own method `own`: the instance holds no property of that name and its prototype is the class's, which holds `own` there as a data property. Only property descriptors of the instance and of the class's prototype are read, both ordinary objects, so no getter, proxy trap or other code of a caller runs, and a subclass's prototype, which could be a proxy, is not read at all.
const readsOwn = (instance: PdfDictionaryEntries, name: 'get' | 'entries', own: unknown): boolean => {
  if (Object.hasOwn(instance, name) || Object.getPrototypeOf(instance) !== ownPrototype || ownPrototype === undefined) {
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(ownPrototype, name);
  return descriptor !== undefined && 'value' in descriptor && descriptor.value === own;
};

// Parsed dictionaries that repeated a key, of which the last value is kept, each with the names it repeated as LongNameKeys gives their keys, which is as byteKey spells a name of at most 16,383 bytes.
const repeated = new WeakMap<PdfDictionaryEntries, ReadonlySet<string>>();

// Set only while parsedDictionaryEntries runs: parsed keys are kept as read, and they are already private arrays the lexer made.
let parsedKeys = false;

// The copies `readName` made of names that `set` refuses from callers, so that a dictionary given one keeps it as read.
const readNames = new WeakSet<Uint8Array>();

/** A copy of the bytes of a name read from a file, which `set` keeps as read whatever its length or bytes. Internal: not exported from the package. */
export const readName = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const name = copiedBytes(bytes, 'the bytes of a name');
  if (!acceptsName(bytes)) {
    readNames.add(name);
  }
  return name;
};

/** Stores PDF dictionary entries keyed by raw name bytes; null entries read as absent under ISO 32000-1:2008, 7.3.7. The constructor defaults to no entries; `set` copies keys, rejects null bytes and names over 127 bytes with InvalidArgumentError without a reason, except a name that `entries()` of a dictionary read from a file yielded, which is kept as read, and preserves caller values. */
export class PdfDictionaryEntries {
  private readonly values = new Map<string, { key: Uint8Array; value: PdfDirectObject }>();
  // Stored entries whose value is null, kept up to date by every set and delete so that size needs no walk.
  #nulls = 0;
  // The keys of stored names longer than SHORT, made with the first of them. Not a # field, which get could not read through a proxy of an instance.
  private longNames: LongNameKeys | undefined;

  static {
    nullCount = entries => entries.#nulls;
    nullAt = (entries, nameBytes) => entries.#nulls > 0 && storedIn(entries.values, entries.longNames, byteKey(nameBytes))?.value.kind === 'null';
    storedCount = entries => entries.values.size;
    valueNamed = (entries, name) => {
      const value = storedIn(entries.values, entries.longNames, name)?.value;
      return value?.kind === 'null' ? undefined : value;
    };
    visitEntries = (entries, visit) => {
      for (const { key, value } of entries.values.values()) {
        if (value.kind !== 'null') {
          visit(key, value);
        }
      }
    };
    visitStored = (entries, visit) => {
      for (const { key, value } of entries.values.values()) {
        visit(key, value);
      }
    };
    isEntries = (value): value is PdfDictionaryEntries => typeof value === 'object' && value !== null && #nulls in value;
    ownPrototype = this.prototype;
    ownGet = Object.getOwnPropertyDescriptor(this.prototype, 'get')?.value;
    ownEntries = Object.getOwnPropertyDescriptor(this.prototype, 'entries')?.value;
  }

  constructor(entries: Iterable<readonly [Uint8Array, PdfDirectObject]> = []) {
    for (const [key, value] of entries) {
      this.set(key, value);
    }
  }

  get(nameBytes: Uint8Array): PdfDirectObject | undefined {
    const value = storedIn(this.values, this.longNames, byteKey(nameBytes))?.value;
    // ISO 32000-1:2008, 7.3.7 treats a null-valued dictionary entry as absent.
    return value?.kind === 'null' ? undefined : value;
  }

  set(nameBytes: Uint8Array, value: PdfDirectObject): this {
    if (!parsedKeys && !readNames.has(nameBytes)) {
      assertNameBytes(nameBytes);
    }
    const text = byteKey(nameBytes);
    const name = text.length > SHORT ? (this.longNames ??= new LongNameKeys()).keyOf(text) : text;
    this.forget(name);
    this.values.set(name, { key: parsedKeys ? nameBytes : Uint8Array.from(nameBytes), value });
    if (value.kind === 'null') {
      this.#nulls++;
    }
    return this;
  }

  delete(nameBytes: Uint8Array): boolean {
    const name = keyOf(this.longNames, byteKey(nameBytes));
    if (name === undefined) {
      return false;
    }
    this.forget(name);
    return this.values.delete(name);
  }

  // Uncounts the null value stored under `name`, before it is replaced or removed.
  private forget(name: string): void {
    if (this.values.get(name)?.value.kind === 'null') {
      this.#nulls--;
    }
  }

  has(nameBytes: Uint8Array): boolean {
    return this.get(nameBytes) !== undefined;
  }

  /** Iterates the entries with a fresh copy of each name; a parsed name is bounded only by the load's `maxTokenBytes`, so a copy that the engine refuses to allocate throws ResourceLimitError `allocation-failed`. */
  *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    for (const { key, value } of this.values.values()) {
      if (value.kind !== 'null') {
        yield [readName(key), value];
      }
    }
  }

  /** The number of entries whose value is not null, which `entries()` yields. */
  get size(): number {
    return this.values.size - this.#nulls;
  }
}

/** Whether an entry is stored under the name with a null value, which reads as absent. Internal: not exported from the package. */
export const storesNull = (entries: PdfDictionaryEntries, nameBytes: Uint8Array): boolean => nullAt(entries, nameBytes);

/** The number of entries stored with a null value, which read as absent and which `entries()` walks past without yielding; a dictionary that is not an instance of the class stores none that its `entries()` does not yield. Internal: not exported from the package. */
export const nullEntriesOf = (entries: ReadonlyPdfDictionary): number => (isEntries(entries) ? nullCount(entries) : 0);

/** The bytes of the names `entries()` yields, together, read without a copy from an instance of the class. Internal: not exported from the package. */
export const nameBytesOf = (entries: ReadonlyPdfDictionary): number => {
  let bytes = 0;
  if (isEntries(entries)) {
    visitEntries(entries, name => {
      bytes += name.length;
    });
    return bytes;
  }
  for (const [name] of entries.entries()) {
    bytes += name.length;
  }
  return bytes;
};

/** Calls `visit` with each name and value an instance of the class stores, null values included, in the order `entries()` yields the others; the names are its stored bytes rather than copies, which `visit` must not change. Internal: not exported from the package. */
export const forEachStoredEntry = (entries: PdfDictionaryEntries, visit: (nameBytes: Uint8Array, value: PdfDirectObject) => void): void => {
  visitStored(entries, visit);
};

/** Builds entries from keys a parser read, without the validation and copying that keys from callers get; a later key replaces an earlier equal one. */
export const parsedDictionaryEntries = (entries: ReadonlyArray<readonly [Uint8Array, PdfDirectObject]>): PdfDictionaryEntries => {
  parsedKeys = true;
  try {
    const parsed = new PdfDictionaryEntries(entries);
    if (storedCount(parsed) < entries.length) {
      const seen = new Set<string>();
      const names = new Set<string>();
      const longNames = new LongNameKeys();
      for (const [key] of entries) {
        const name = longNames.keyOf(byteKey(key));
        if (seen.has(name)) {
          names.add(name);
        }
        seen.add(name);
      }
      repeated.set(parsed, names);
    }
    return parsed;
  } finally {
    parsedKeys = false;
  }
};

/** Builds the entries of a copy from the pairs `source.entries()` yielded. The names an instance of the class yields are kept as given, as the class's own `entries()` yields fresh copies of names `set` already checked; the names of any other dictionary are checked and copied as `set` checks and copies them (ISO 32000-1:2008, 7.3.5). Internal: not exported from the package. */
export const copiedDictionaryEntries = (source: ReadonlyPdfDictionary, entries: ReadonlyArray<readonly [Uint8Array, PdfDirectObject]>): PdfDictionaryEntries =>
  isEntries(source) ? parsedDictionaryEntries(entries) : new PdfDictionaryEntries(entries);

/** Whether a parsed dictionary wrote a key more than once; 7.3.7 says no two entries "should have the same key", and the last value is kept. Internal: not exported from the package. */
export const repeatsKeys = (entries: PdfDictionaryEntries): boolean => repeated.has(entries);

/** Whether a parsed dictionary wrote the name of ASCII characters, given as the string those characters spell, more than once. Internal: not exported from the package. */
export const repeatsKey = (entries: PdfDictionaryEntries, asciiName: string): boolean => repeated.get(entries)?.has(asciiName) === true;

/** Copies the entries and the names they repeated, sharing their values with the original owned dictionary. */
export const cloneDictionaryShallow = (entries: PdfDictionaryEntries): PdfDictionaryEntries => {
  const copy = parsedDictionaryEntries([...entries.entries()]);
  const names = repeated.get(entries);
  if (names !== undefined) {
    repeated.set(copy, names);
  }
  return copy;
};

/** The value `entries.get(name)` gives for a name of ASCII characters, given as the string those characters spell. An instance of the class that reads `get` as the class's own method is read without encoding the name; anything else, a subclass, an instance with a `get` of its own, a proxy or an object that only looks like one among them, is read by `entries.get(name)` itself, with the name freshly encoded. Which of the two applies is decided from property descriptors alone, so `get` is read once, by that call, or not at all. Internal: not exported from the package. */
export const entryNamed = (entries: PdfDictionaryEntries, asciiName: string): PdfDirectObject | undefined =>
  isEntries(entries) && readsOwn(entries, 'get', ownGet) ? valueNamed(entries, asciiName) : entries.get(new TextEncoder().encode(asciiName));

/** Calls `visit` with each entry `entries.entries()` yields, in the same order. An instance of the class that reads `entries` as the class's own method gives each name as its stored bytes rather than a copy, which `visit` must not change; anything else is iterated through `entries.entries()` itself. Which of the two applies is decided as `entryNamed` decides it. Internal: not exported from the package. */
export const forEachEntry = (entries: PdfDictionaryEntries, visit: (nameBytes: Uint8Array, value: PdfDirectObject) => void): void => {
  if (isEntries(entries) && readsOwn(entries, 'entries', ownEntries)) {
    visitEntries(entries, visit);
    return;
  }
  for (const [name, value] of entries.entries()) {
    visit(name, value);
  }
};
