import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfObject } from './pdfObject.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { DEFAULT_WALK_LIMITS, singleItemArrayRun } from './valueWalk.ts';

// 32-bit FNV-1a.
const OFFSET_BASIS = 0x81_1c_9d_c5;
const PRIME = 0x01_00_01_93;

const TAG = {
  null: 0,
  boolean: 1,
  integer: 2,
  real: 3,
  name: 4,
  invalid: 5,
  string: 6,
  reference: 7,
  array: 8,
  dictionary: 9,
  stream: 10,
} as const satisfies Record<PdfObject['kind'], number>;

const mixByte = (hash: number, byte: number): number => Math.imul(hash ^ byte, PRIME) >>> 0;

const mixWord = (hash: number, word: number): number =>
  mixByte(mixByte(mixByte(mixByte(hash, word & 0xff), (word >>> 8) & 0xff), (word >>> 16) & 0xff), (word >>> 24) & 0xff);

const doubles = new Float64Array(1);
const words = new Uint32Array(doubles.buffer);

// A number by the bits of its double, with -0 folded into 0, since the two compare equal.
const mixNumber = (hash: number, value: number): number => {
  doubles[0] = value === 0 ? 0 : value;
  return mixWord(mixWord(hash, words[0] ?? 0), words[1] ?? 0);
};

const mixBytes = (hash: number, bytes: Uint8Array): number => {
  let result = mixNumber(hash, bytes.length);
  for (let index = 0; index < bytes.length; index++) {
    result = mixByte(result, bytes[index] ?? 0);
  }
  return result;
};

type Container = Extract<PdfObject, { kind: 'array' | 'dictionary' | 'stream' }>;
type ContainerStorage = Extract<Container, { kind: 'array' }>['items'] | PdfDictionaryEntries;

type DigestFrame =
  | { kind: 'array'; storage: Extract<Container, { kind: 'array' }>['items']; items: ArrayIterator<PdfObject>; hash: number; unaryParents: number }
  | {
      kind: 'entries';
      storage: PdfDictionaryEntries;
      entries: ReturnType<PdfDictionaryEntries['entries']>;
      value: Container;
      keyHash: number;
      sum: number;
      unaryParents: number;
    };

const SINGLE_ITEM_ARRAY_HASH = mixNumber(mixByte(OFFSET_BASIS, TAG.array), 1);
const CYCLE_MESSAGE = 'the digested value contains itself';

const wrapArrayDigests = (hash: number, count: number): number => {
  let result = hash;
  for (let level = 0; level < count; level++) {
    result = mixWord(SINGLE_ITEM_ARRAY_HASH, result);
  }
  return result;
};

class Digest {
  of(value: PdfObject, depth = 0): number {
    const hash = mixByte(OFFSET_BASIS, TAG[value.kind]);
    switch (value.kind) {
      case 'null':
        return hash;
      case 'boolean':
        return mixByte(hash, value.value ? 1 : 0);
      case 'integer':
        return mixNumber(hash, value.value);
      case 'real':
        // An exact length counts as the double nearest to it, as equality compares it.
        return mixNumber(hash, typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator));
      case 'name':
      case 'invalid':
        return mixBytes(hash, value.bytes);
      case 'string':
        return mixBytes(mixByte(hash, value.encoding === 'hex' ? 1 : 0), value.bytes);
      case 'reference':
        return mixNumber(mixNumber(hash, value.objectNumber), value.generation);
      case 'array': {
        if (depth >= DEFAULT_WALK_LIMITS.recursionDepth) {
          return this.deep(value);
        }
        let result = mixNumber(hash, value.items.length);
        for (const item of value.items) {
          result = mixWord(result, this.of(item, depth + 1));
        }
        return result;
      }
      case 'dictionary':
        return depth >= DEFAULT_WALK_LIMITS.recursionDepth ? this.deep(value) : this.entries(hash, value.entries, depth);
      case 'stream':
        // The data counts by its length only, so that a digest never walks stream data; copies of a stream are in the file, where their data can be compared.
        return depth >= DEFAULT_WALK_LIMITS.recursionDepth ? this.deep(value) : mixNumber(this.entries(hash, value.dictionary, depth), value.data.byteLength);
    }
  }

  // The entries as a set: each entry's key and value digest are hashed together, and the entries are summed, so that their order cannot change the digest.
  private entries(hash: number, entries: PdfDictionaryEntries, depth: number): number {
    let sum = 0;
    for (const [key, value] of entries.entries()) {
      sum = (sum + mixWord(mixBytes(OFFSET_BASIS, key), this.of(value, depth + 1))) >>> 0;
    }
    return mixWord(mixNumber(hash, entries.size), sum);
  }

  private deep(root: Container): number {
    const active = new Set<ContainerStorage>();
    const frames: Array<DigestFrame> = [];
    let value: PdfObject = root;
    for (;;) {
      let unaryParents = 0;
      let result: number;
      if (value.kind === 'array' && value.items.length === 1) {
        [value, unaryParents] = singleItemArrayRun(value, CYCLE_MESSAGE);
      }
      if (value.kind === 'array' || value.kind === 'dictionary' || value.kind === 'stream') {
        const storage = value.kind === 'array' ? value.items : value.kind === 'dictionary' ? value.entries : value.dictionary;
        const inside = active.size;
        active.add(storage);
        if (active.size === inside) {
          throw new InvalidArgumentError(CYCLE_MESSAGE, 'cyclic-object');
        }
        if (value.kind === 'array') {
          const items = value.items.values();
          const first = items.next();
          const hash = mixNumber(mixByte(OFFSET_BASIS, TAG.array), value.items.length);
          if (first.done !== true) {
            frames.push({ kind: 'array', storage: value.items, items, hash, unaryParents });
            value = first.value;
            continue;
          }
          result = hash;
        } else {
          const dictionary: PdfDictionaryEntries = value.kind === 'dictionary' ? value.entries : value.dictionary;
          const entries = dictionary.entries();
          const first = entries.next();
          if (first.done !== true) {
            const [key, item] = first.value;
            frames.push({ kind: 'entries', storage: dictionary, entries, value, keyHash: mixBytes(OFFSET_BASIS, key), sum: 0, unaryParents });
            value = item;
            continue;
          }
          const hash = mixWord(mixNumber(mixByte(OFFSET_BASIS, TAG[value.kind]), dictionary.size), 0);
          result = value.kind === 'stream' ? mixNumber(hash, value.data.byteLength) : hash;
        }
        active.delete(storage);
      } else {
        result = this.of(value);
      }
      result = wrapArrayDigests(result, unaryParents);
      for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
        if (frame.kind === 'array') {
          frame.hash = mixWord(frame.hash, result);
          const next = frame.items.next();
          if (next.done !== true) {
            value = next.value;
            break;
          }
          result = frame.hash;
        } else {
          frame.sum = (frame.sum + mixWord(frame.keyHash, result)) >>> 0;
          const next = frame.entries.next();
          if (next.done !== true) {
            const [key, item] = next.value;
            frame.keyHash = mixBytes(OFFSET_BASIS, key);
            value = item;
            break;
          }
          const hash = mixWord(mixNumber(mixByte(OFFSET_BASIS, TAG[frame.value.kind]), frame.storage.size), frame.sum);
          result = frame.value.kind === 'stream' ? mixNumber(hash, frame.value.data.byteLength) : hash;
        }
        active.delete(frame.storage);
        frames.pop();
        result = wrapArrayDigests(result, frame.unaryParents);
      }
      if (frames.length === 0) {
        return result;
      }
    }
  }
}

/**
 * A 32-bit FNV-1a digest of a value, such that values `deepEqual` finds equal in `strict` mode have equal digests: dictionaries digest as their sets of entries other than null ones, a real as its double with -0 folded into 0, an invalid token without its reason, and a stream as its dictionary and the length of its data.
 * Throws InvalidArgumentError with reason cyclic-object if a container contains itself.
 * Values with equal digests can differ, so equal digests never prove equality.
 * A digest walks each value once and at most the bytes of each key, name, invalid token and string, which a parse of the value already charged at 128 per value plus each byte it lexed, so it charges nothing itself.
 */
export const valueDigest = (value: PdfObject): number => new Digest().of(value);
