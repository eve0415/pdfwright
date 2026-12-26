// Hand-built deflate data whose blocks end at chosen bit offsets, for the tests of runs taken from zlib data.

import { BitWriter } from '../bitWriter.ts';
import { canonicalCodes } from '../huffmanEncoder.ts';
import { CODE_LENGTH_ORDER, FIXED_LITERAL_LENGTHS } from '../tables.ts';

/** A stored block of the given bytes, a block with the fixed codes of the given literals, or a block with dynamic codes of the given literal/length code lengths and literals; the end-of-block code is added. */
export type FixtureBlock =
  | { readonly kind: 'stored'; readonly bytes: ReadonlyArray<number> }
  | { readonly kind: 'fixed'; readonly literals: ReadonlyArray<number> }
  | { readonly kind: 'dynamic'; readonly lengths: ReadonlyArray<number>; readonly literals: ReadonlyArray<number> };

/** Deflate data and the bit positions, from its start, of its last block's header and end. */
export interface FixtureData {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly header: number;
  readonly end: number;
}

// The default code-length code: symbols 0-12 take four bits and 13-18 five, which fills the code space exactly.
const CODE_LENGTH_LENGTHS: ReadonlyArray<number> = Array.from({ length: 19 }, (_, symbol) => (symbol <= 12 ? 4 : 5));
const FIXED_CODES = canonicalCodes(FIXED_LITERAL_LENGTHS);
const END_OF_BLOCK = 256;

/**
 * The blocks in order (RFC 1951, 3.2.3 to 3.2.7), the last one final when `final` is true, with each unused bit, after a stored header and after the last block, set to `unused`.
 * Data inflaters never read those bits, so ones there tell a reader of the blocks that clears them from one that copies them.
 */
export const deflateBlocks = (blocks: ReadonlyArray<FixtureBlock>, final: boolean, unused: 0 | 1): FixtureData => {
  const writer = new BitWriter();
  let position = 0;
  const write = (value: number, count: number): void => {
    writer.writeBits(value, count);
    position += count;
  };
  const pad = (): void => {
    const count = (8 - (position % 8)) % 8;
    write(unused === 1 ? (1 << count) - 1 : 0, count);
  };
  let header = 0;
  blocks.forEach((block, index) => {
    header = position;
    write(final && index === blocks.length - 1 ? 1 : 0, 1);
    if (block.kind === 'stored') {
      write(0, 2);
      pad();
      write(block.bytes.length, 16);
      write(~block.bytes.length & 0xff_ff, 16);
      for (const byte of block.bytes) {
        write(byte, 8);
      }
      return;
    }
    let literalLengths: ReadonlyArray<number> = FIXED_LITERAL_LENGTHS;
    let codes: ReadonlyArray<number> = FIXED_CODES;
    if (block.kind === 'fixed') {
      write(1, 2);
    } else {
      write(2, 2);
      // RFC 1951, 3.2.7: HLIT, HDIST of one distance code of length 0, HCLEN of all 19, the code-length code lengths, then every length with it.
      literalLengths = block.lengths;
      codes = canonicalCodes(block.lengths);
      write(block.lengths.length - 257, 5);
      write(0, 5);
      write(19 - 4, 4);
      for (const symbol of CODE_LENGTH_ORDER) {
        write(CODE_LENGTH_LENGTHS[symbol] ?? 0, 3);
      }
      const codeLengthCodes = canonicalCodes(CODE_LENGTH_LENGTHS);
      for (const length of [...block.lengths, 0]) {
        write(codeLengthCodes[length] ?? 0, CODE_LENGTH_LENGTHS[length] ?? 0);
      }
    }
    for (const symbol of [...block.literals, END_OF_BLOCK]) {
      write(codes[symbol] ?? 0, literalLengths[symbol] ?? 0);
    }
  });
  const end = position;
  pad();
  return { bytes: writer.finish(), header, end };
};
