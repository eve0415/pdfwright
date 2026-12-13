import type { BitReader } from './bitReader.ts';

import { ParseError } from '../error/parseError.ts';

import { HUFFMAN_LINK, HUFFMAN_ROOT_BITS, HUFFMAN_SYMBOL_BITS, reverseBits } from './tables.ts';

/** Whether a code fills its code space (RFC 1951, 3.2.2): `complete`, `one-bit` for a single code of one bit with the other one-bit code unused, `empty` for no codes, or `incomplete` for any other code that leaves codes unused. */
export type HuffmanShape = 'complete' | 'one-bit' | 'empty' | 'incomplete';

/**
 * The table entry for `bits`, the next bits of the input with the first bit read in bit 0: a code's `(length << HUFFMAN_SYMBOL_BITS) | symbol`, or 0 where no code matches.
 * A root entry for a prefix that only codes longer than `rootBits` share links to that prefix's subtable, indexed by the bits after the prefix; past the end of the input the caller passes zeros for the missing bits, and the subtable is read with them as the root is.
 */
export const huffmanEntry = (table: Uint32Array, rootBits: number, bits: number): number => {
  const entry = table[bits & ((1 << rootBits) - 1)] ?? 0;
  if ((entry & HUFFMAN_LINK) === 0) {
    return entry;
  }
  return table[(entry >>> 16) + ((bits >>> rootBits) & ((1 << (entry & 15)) - 1))] ?? 0;
};

// Scratch for one table build at a time, written before it is read: each code bit-reversed, by symbol, and under each root prefix the longest code, which a build resets to 0 when it ends, and the offset of the prefix's subtable.
const REVERSED = new Uint16Array(1 << HUFFMAN_SYMBOL_BITS);
const LONGEST = new Uint8Array(1 << HUFFMAN_ROOT_BITS);
const STARTS = new Uint32Array(1 << HUFFMAN_ROOT_BITS);

export class Huffman {
  /**
   * A root table of `1 << rootBits` entries followed by the subtables, as zlib's inftrees.c lays out its tables.
   * Canonical codes (RFC 1951, 3.2.2) fill the code space from its start in order of length, an incomplete code leaving only the end unused, so every prefix that codes longer than the root share is filled by them but the last, and the subtables, each sized by its prefix's longest code, hold at most 408 entries for a code of at most 288 symbols: 920 with the root, where a single table of `1 << maxBits` entries has 32,768.
   */
  readonly table: Uint32Array;
  private readonly rootBits: number;
  private readonly maxBits: number;
  readonly empty: boolean;
  readonly shape: HuffmanShape;

  constructor(codeLengths: ReadonlyArray<number>, offset: number) {
    // RFC 1951, 3.2.2 assigns canonical codes by length and symbol order.
    const counts = new Uint16Array(16);
    let maxBits = 0;
    for (const length of codeLengths) {
      if (length < 0 || length > 15) {
        throw new ParseError('invalid Huffman code length', offset, 'stream-data');
      }
      if (length > 0) {
        counts[length] = (counts[length] ?? 0) + 1;
        maxBits = Math.max(maxBits, length);
      }
    }
    let space = 1;
    for (let bits = 1; bits <= 15; bits++) {
      space = space * 2 - (counts[bits] ?? 0);
      if (space < 0) {
        throw new ParseError('oversubscribed Huffman tree', offset, 'stream-data');
      }
    }
    this.maxBits = maxBits;
    this.empty = maxBits === 0;
    this.shape = space === 0 ? 'complete' : this.empty ? 'empty' : maxBits === 1 && counts[1] === 1 ? 'one-bit' : 'incomplete';
    const rootBits = Math.min(maxBits, HUFFMAN_ROOT_BITS);
    this.rootBits = rootBits;
    const rootSize = 1 << rootBits;
    const nextCodes = new Uint16Array(16);
    let code = 0;
    for (let bits = 1; bits <= 15; bits++) {
      code = (code + (counts[bits - 1] ?? 0)) << 1;
      nextCodes[bits] = code;
    }
    // Each code, bit-reversed so that its first bit is bit 0 of a table index (RFC 1951, 3.1.1).
    const reversed = REVERSED;
    for (let symbol = 0; symbol < codeLengths.length; symbol++) {
      const length = codeLengths[symbol] ?? 0;
      if (length > 0) {
        reversed[symbol] = reverseBits(nextCodes[length] ?? 0, length);
        nextCodes[length] = (nextCodes[length] ?? 0) + 1;
      }
    }
    // The longest code under each root prefix that codes longer than the root share decides the size of that prefix's subtable.
    const longest = LONGEST;
    const starts = STARTS;
    const prefixes: Array<number> = [];
    if (maxBits > rootBits) {
      for (let symbol = 0; symbol < codeLengths.length; symbol++) {
        const length = codeLengths[symbol] ?? 0;
        if (length > rootBits) {
          const prefix = (reversed[symbol] ?? 0) & (rootSize - 1);
          const known = longest[prefix] ?? 0;
          if (known === 0) {
            prefixes.push(prefix);
          }
          if (length > known) {
            longest[prefix] = length;
          }
        }
      }
    }
    let size = rootSize;
    for (const prefix of prefixes) {
      starts[prefix] = size;
      size += 1 << ((longest[prefix] ?? 0) - rootBits);
    }
    const table = new Uint32Array(size);
    for (const prefix of prefixes) {
      table[prefix] = ((starts[prefix] ?? 0) << 16) | HUFFMAN_LINK | ((longest[prefix] ?? 0) - rootBits);
    }
    for (let symbol = 0; symbol < codeLengths.length; symbol++) {
      const length = codeLengths[symbol] ?? 0;
      if (length === 0) {
        continue;
      }
      const bits = reversed[symbol] ?? 0;
      const entry = (length << HUFFMAN_SYMBOL_BITS) | symbol;
      if (length <= rootBits) {
        for (let index = bits; index < rootSize; index += 1 << length) {
          table[index] = entry;
        }
      } else {
        const prefix = bits & (rootSize - 1);
        const start = starts[prefix] ?? 0;
        const end = start + (1 << ((longest[prefix] ?? 0) - rootBits));
        for (let index = start + (bits >>> rootBits); index < end; index += 1 << (length - rootBits)) {
          table[index] = entry;
        }
      }
    }
    for (const prefix of prefixes) {
      longest[prefix] = 0;
    }
    this.table = table;
  }

  read(reader: Pick<BitReader, 'readCode'>): number {
    return reader.readCode(this.table, this.rootBits, this.maxBits);
  }
}
