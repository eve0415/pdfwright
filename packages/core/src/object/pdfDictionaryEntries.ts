import type { PdfDirectObject } from './pdfObject.ts';

import { assertNameBytes } from './nameBytes.ts';

const byteKey = (bytes: Uint8Array): string => {
  let key = '';
  for (const byte of bytes) {
    key += String.fromCodePoint(byte);
  }
  return key;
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

// Parsed dictionaries that repeated a key, of which the last value is kept.
const repeated = new WeakSet<PdfDictionaryEntries>();

// Set only while parsedDictionaryEntries runs: parsed keys are kept as read, and they are already private interned arrays.
let parsedKeys = false;

/** Stores PDF dictionary entries keyed by raw name bytes; null entries read as absent under ISO 32000-1:2008, 7.3.7. The constructor defaults to no entries; `set` copies keys, rejects null bytes and names over 127 bytes with InvalidArgumentError without a reason, and preserves caller values. */
export class PdfDictionaryEntries {
  private readonly values = new Map<string, { key: Uint8Array; value: PdfDirectObject }>();
  // Stored entries whose value is null, kept up to date by every set and delete so that size needs no walk.
  #nulls = 0;

  static {
    nullCount = entries => entries.#nulls;
    nullAt = (entries, nameBytes) => entries.#nulls > 0 && entries.values.get(byteKey(nameBytes))?.value.kind === 'null';
    storedCount = entries => entries.values.size;
    valueNamed = (entries, name) => {
      const value = entries.values.get(name)?.value;
      return value?.kind === 'null' ? undefined : value;
    };
    visitEntries = (entries, visit) => {
      for (const { key, value } of entries.values.values()) {
        if (value.kind !== 'null') {
          visit(key, value);
        }
      }
    };
  }

  constructor(entries: Iterable<readonly [Uint8Array, PdfDirectObject]> = []) {
    for (const [key, value] of entries) {
      this.set(key, value);
    }
  }

  get(nameBytes: Uint8Array): PdfDirectObject | undefined {
    const value = this.values.get(byteKey(nameBytes))?.value;
    // ISO 32000-1:2008, 7.3.7 treats a null-valued dictionary entry as absent.
    return value?.kind === 'null' ? undefined : value;
  }

  set(nameBytes: Uint8Array, value: PdfDirectObject): this {
    if (!parsedKeys) {
      assertNameBytes(nameBytes);
    }
    const name = byteKey(nameBytes);
    this.forget(name);
    this.values.set(name, { key: parsedKeys ? nameBytes : Uint8Array.from(nameBytes), value });
    if (value.kind === 'null') {
      this.#nulls++;
    }
    return this;
  }

  delete(nameBytes: Uint8Array): boolean {
    const name = byteKey(nameBytes);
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

  /** Iterates the entries with a fresh copy of each name. */
  *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    for (const { key, value } of this.values.values()) {
      if (value.kind !== 'null') {
        yield [Uint8Array.from(key), value];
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

/** The number of entries stored with a null value, which read as absent and which `entries()` walks past without yielding. Internal: not exported from the package. */
export const nullEntriesOf = (entries: PdfDictionaryEntries): number => nullCount(entries);

/** Builds entries from keys a parser read, without the validation and copying that keys from callers get; a later key replaces an earlier equal one. */
export const parsedDictionaryEntries = (entries: ReadonlyArray<readonly [Uint8Array, PdfDirectObject]>): PdfDictionaryEntries => {
  parsedKeys = true;
  try {
    const parsed = new PdfDictionaryEntries(entries);
    if (storedCount(parsed) < entries.length) {
      repeated.add(parsed);
    }
    return parsed;
  } finally {
    parsedKeys = false;
  }
};

/** Whether a parsed dictionary wrote a key more than once; 7.3.7 says no two entries "should have the same key", and the last value is kept. Internal: not exported from the package. */
export const repeatsKeys = (entries: PdfDictionaryEntries): boolean => repeated.has(entries);

/** Copies the entries and repeated-key flag, sharing their values with the original owned dictionary. */
export const cloneDictionaryShallow = (entries: PdfDictionaryEntries): PdfDictionaryEntries => {
  const copy = parsedDictionaryEntries([...entries.entries()]);
  if (repeatsKeys(entries)) {
    repeated.add(copy);
  }
  return copy;
};

/** The value `get` reads under a name of ASCII characters, given as the string those characters spell rather than as its bytes, so that the name needs no encoding. Internal: not exported from the package. */
export const entryNamed = (entries: PdfDictionaryEntries, asciiName: string): PdfDirectObject | undefined => valueNamed(entries, asciiName);

/** Calls `visit` with each entry `entries()` yields, in the same order, the name given as the stored bytes rather than a copy, which `visit` must not change. Internal: not exported from the package. */
export const forEachEntry = (entries: PdfDictionaryEntries, visit: (nameBytes: Uint8Array, value: PdfDirectObject) => void): void => {
  visitEntries(entries, visit);
};
