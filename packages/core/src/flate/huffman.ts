import type { BitReader } from './bitReader.ts';

import { ParseError } from '../error/parseError.ts';

import { HUFFMAN_SYMBOL_BITS, reverseBits } from './tables.ts';

/** Whether a code fills its code space (RFC 1951, 3.2.2): `complete`, `one-bit` for a single code of one bit with the other one-bit code unused, `empty` for no codes, or `incomplete` for any other code that leaves codes unused. */
export type HuffmanShape = 'complete' | 'one-bit' | 'empty' | 'incomplete';

export class Huffman {
  private readonly table: Uint16Array;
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
    this.table = new Uint16Array(1 << maxBits);
    const nextCodes = new Uint16Array(16);
    let code = 0;
    for (let bits = 1; bits <= 15; bits++) {
      code = (code + (counts[bits - 1] ?? 0)) << 1;
      nextCodes[bits] = code;
    }
    for (let symbol = 0; symbol < codeLengths.length; symbol++) {
      const length = codeLengths[symbol] ?? 0;
      if (length === 0) {
        continue;
      }
      const reversed = reverseBits(nextCodes[length] ?? 0, length);
      nextCodes[length] = (nextCodes[length] ?? 0) + 1;
      const entry = (length << HUFFMAN_SYMBOL_BITS) | symbol;
      for (let index = reversed; index < this.table.length; index += 1 << length) {
        this.table[index] = entry;
      }
    }
  }

  read(reader: Pick<BitReader, 'readCode'>): number {
    return reader.readCode(this.table, this.maxBits);
  }
}
