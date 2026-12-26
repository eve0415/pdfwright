import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { SpanCursor } from '../object/spanCursor.ts';

import { BitReader, SpanBitReader } from './bitReader.ts';
import { BitWriter } from './bitWriter.ts';
import { Huffman } from './huffman.ts';
import { canonicalCodes } from './huffmanEncoder.ts';

/** Code lengths with `counts[length]` codes of each length, given to the first symbols in order of length, and `symbols` lengths in all. */
const shape = (symbols: number, counts: Readonly<Record<number, number>>): Array<number> => {
  const lengths = Object.entries(counts).flatMap(([length, count]) => Array.from({ length: count }, () => Number(length)));
  return [...lengths, ...Array.from({ length: symbols - lengths.length }, () => 0)];
};

/** Writes each symbol's canonical code (RFC 1951, 3.2.2), first bit first (3.1.1), and reads the symbols back. */
const roundTrip = (lengths: ReadonlyArray<number>, symbols: ReadonlyArray<number>): Array<number> => {
  const codes = canonicalCodes(lengths);
  const writer = new BitWriter();
  for (const symbol of symbols) {
    writer.writeBits(codes[symbol] ?? 0, lengths[symbol] ?? 0);
  }
  const reader = new BitReader(writer.finish());
  const code = new Huffman(lengths, 0);
  return symbols.map(() => code.read(reader));
};

const used = (lengths: ReadonlyArray<number>): Array<number> => lengths.flatMap((length, symbol) => (length > 0 ? [symbol] : []));

describe('Huffman tables', () => {
  // Symbols 0 to 13 take 1 to 14 bits and symbol 14 and the end-of-block code 256 take 15, which fills the code space: the codes of 10 to 15 bits share the last 9-bit prefix.
  const complete = Array.from({ length: 257 }, (_, symbol) => (symbol < 15 ? Math.min(symbol + 1, 15) : symbol === 256 ? 15 : 0));

  it('keeps the root at 512 entries and gives the one prefix that 15-bit codes share a subtable of 64', () => {
    const code = new Huffman(complete, 0);
    expect([code.shape, code.table.length]).toStrictEqual(['complete', 576]);
    expect(roundTrip(complete, [256, 14, 0, 13, 9, 8, 256])).toStrictEqual([256, 14, 0, 13, 9, 8, 256]);
  });

  it('builds a single table of 1 << maxBits entries for a code of at most 9 bits', () => {
    const nine = shape(288, { 1: 1, 2: 1, 9: 128 });
    expect([new Huffman([1, 2], 0).table.length, new Huffman(nine, 0).table.length]).toStrictEqual([4, 512]);
    expect(roundTrip(nine, [0, 1, 2, 129, 1])).toStrictEqual([0, 1, 2, 129, 1]);
  });

  it('gives a single 15-bit code a root of 512 and a subtable of 64', () => {
    const lengths = shape(30, { 15: 1 });
    const code = new Huffman(lengths, 0);
    expect([code.shape, code.table.length]).toStrictEqual(['incomplete', 576]);
    expect(roundTrip(lengths, [0, 0])).toStrictEqual([0, 0]);
  });

  // The largest tables any literal/length code of 286 symbols and any distance code of 30 can build: codes of 10 to 13 bits that each end a prefix, so that its subtable is as wide as its longest code, then 14-bit and 15-bit codes. A subtable of 64 entries for every prefix, whatever its longest code, would give 1,472 and 960.
  it.each([
    ['literal/length', 286, { 10: 7, 11: 1, 12: 17, 13: 1, 14: 257, 15: 3 }, 918],
    ['distance', 30, { 10: 7, 11: 1, 12: 17, 13: 1, 14: 1, 15: 3 }, 662],
  ])('bounds the table of an incomplete %s code at its largest shape', (_, symbols, counts, entries) => {
    const lengths = shape(symbols, counts);
    const code = new Huffman(lengths, 0);
    expect([code.shape, code.table.length]).toStrictEqual(['incomplete', entries]);
    expect(roundTrip(lengths, used(lengths))).toStrictEqual(used(lengths));
  });
});

// A canonical decoder after zlib's puff.c, independent of the tables: it reads a code one bit at a time, first bit first, and compares it with the first code of each length (RFC 1951, 3.2.2).
// Past the end of the input it reads zeros, as the table readers do: a code it finds longer than the bits left is truncated, no code is invalid, and no bits at all are truncated.
interface Reading {
  readonly symbols: ReadonlyArray<number>;
  readonly error: { readonly message: string; readonly offset: number } | undefined;
  readonly position: number;
}

const referenceRead = (lengths: ReadonlyArray<number>, bytes: Uint8Array, count: number): Reading => {
  const counts = Array.from({ length: 16 }, () => 0);
  for (const length of lengths) {
    counts[length] = (counts[length] ?? 0) + 1;
  }
  const maxBits = lengths.reduce((most, length) => Math.max(most, length), 0);
  const sorted = lengths.flatMap((length, symbol) => (length > 0 ? [{ length, symbol }] : [])).toSorted((a, b) => a.length - b.length || a.symbol - b.symbol);
  const bitAt = (position: number): number => ((bytes[Math.floor(position / 8)] ?? 0) >>> (position % 8)) & 1;
  const symbols: Array<number> = [];
  let position = 0;
  while (symbols.length < count) {
    const available = Math.min(maxBits, bytes.length * 8 - position);
    const failure = (message: string): Reading => ({ symbols, error: { message, offset: Math.ceil(position / 8) }, position });
    if (available === 0) {
      return failure('truncated Huffman code');
    }
    let code = 0;
    let first = 0;
    let index = 0;
    let found: { length: number; symbol: number } | undefined;
    for (let length = 1; length <= maxBits && found === undefined; length++) {
      code += length <= available ? bitAt(position + length - 1) : 0;
      const here = counts[length] ?? 0;
      if (code - first < here) {
        found = sorted[index + code - first];
      }
      index += here;
      first = (first + here) << 1;
      code <<= 1;
    }
    if (found === undefined) {
      return failure('invalid Huffman code');
    }
    if (found.length > available) {
      return failure('truncated Huffman code');
    }
    symbols.push(found.symbol);
    position += found.length;
  }
  return { symbols, error: undefined, position };
};

const tableRead = (code: Huffman, reader: BitReader | SpanBitReader, count: number): Reading => {
  const symbols: Array<number> = [];
  try {
    while (symbols.length < count) {
      symbols.push(code.read(reader));
    }
  } catch (error: unknown) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    return { symbols, error: { message: error.message, offset: error.offset }, position: reader.bitPosition };
  }
  return { symbols, error: undefined, position: reader.bitPosition };
};

// Lengths drawn one at a time, each dropped to 0 where it would oversubscribe the code space, half of them 10 to 15 bits, which reach the subtables; with `fill`, the space left goes to unused symbols, shortest code first, up to 288 symbols, which makes most such codes complete.
const codeLengths = fc
  .tuple(fc.array(fc.oneof(fc.integer({ min: 0, max: 15 }), fc.integer({ min: 10, max: 15 })), { minLength: 1, maxLength: 288 }), fc.boolean())
  .map(([drawn, fill]) => {
    let space = 32_768;
    const take = (length: number): number => {
      const width = length === 0 ? 0 : 2 ** (15 - length);
      if (width > space) {
        return 0;
      }
      space -= width;
      return length;
    };
    const lengths = drawn.map(take);
    if (fill) {
      for (let symbol = 0; symbol < 288 && space > 0; symbol++) {
        if ((lengths[symbol] ?? 0) === 0) {
          let length = 1;
          while (2 ** (15 - length) > space) {
            length++;
          }
          lengths[symbol] = take(length);
        }
      }
    }
    return lengths;
  });

// Input that holds codes for drawn symbols, so that reads reach every part of the table, then random bytes, cut at a drawn length so that a read can run out of bits.
const codedInput = (lengths: ReadonlyArray<number>) => {
  const symbols = used(lengths);
  return fc
    .tuple(fc.array(fc.constantFrom(...(symbols.length === 0 ? [0] : symbols)), { maxLength: 40 }), fc.uint8Array({ maxLength: 8 }), fc.nat())
    .map(([chosen, tail, cut]) => {
      const codes = canonicalCodes(lengths);
      const writer = new BitWriter();
      for (const symbol of chosen) {
        writer.writeBits(codes[symbol] ?? 0, lengths[symbol] ?? 0);
      }
      const coded = writer.finish();
      const bytes = new Uint8Array(coded.length + tail.length);
      bytes.set(coded);
      bytes.set(tail, coded.length);
      return bytes.subarray(0, cut % (bytes.length + 1));
    });
};

describe('properties', () => {
  it('reads the symbols, the error and its offset that a bit-at-a-time canonical decoder reads, over one array and over two spans', async () => {
    await fc.assert(
      fc.property(
        codeLengths.chain(lengths => fc.tuple(fc.constant(lengths), codedInput(lengths), fc.nat())),
        ([lengths, bytes, cut]) => {
          const at = cut % (bytes.length + 1);
          const spans = new SpanBitReader(new SpanCursor({ byteLength: bytes.length, spans: [bytes.subarray(0, at), bytes.subarray(at)] }));
          const expected = referenceRead(lengths, bytes, 64);
          expect([tableRead(new Huffman(lengths, 0), new BitReader(bytes), 64), tableRead(new Huffman(lengths, 0), spans, 64)]).toStrictEqual([
            expected,
            expected,
          ]);
        },
      ),
    );
  });
});
