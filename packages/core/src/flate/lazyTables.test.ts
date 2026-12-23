import * as fc from 'fast-check';
import { deflateRaw as deflateRawPako, Z_FIXED } from 'pako';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Huffman } from './huffman.ts';
import { DISTANCE_BASE, LENGTH_BASE } from './tables.ts';

// Every test imports the flate modules afresh, so that its first call is the first call of a module whose tables are not yet built.
beforeEach(() => {
  vi.resetModules();
});

// The index of the last base at or below value, which is the symbol RFC 1951, 3.2.5 gives it.
const symbolOf = (bases: ReadonlyArray<number>, value: number): number => bases.findLastIndex(base => base <= value);

// The token layout lz77.ts documents, built from the bases alone.
const referenceToken = (length: number, distance: number): number => {
  const lengthSymbol = symbolOf(LENGTH_BASE, length);
  const distanceSymbol = symbolOf(DISTANCE_BASE, distance);
  return (
    (257 + lengthSymbol) |
    (distanceSymbol << 9) |
    ((length - (LENGTH_BASE[lengthSymbol] ?? 0)) << 14) |
    ((distance - (DISTANCE_BASE[distanceSymbol] ?? 0)) << 19)
  );
};

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// RFC 1951, 3.2.6: literal/length codes 0-143 take 8 bits, 144-255 take 9, 256-279 take 7 and 280-287 take 8; the 32 distance codes take 5.
const fixedLiteralLengths = (): Array<number> => [
  ...Array.from({ length: 144 }, () => 8),
  ...Array.from({ length: 112 }, () => 9),
  ...Array.from({ length: 24 }, () => 7),
  ...Array.from({ length: 8 }, () => 8),
];

describe('code tables built on first use', () => {
  it('encodes a match on the first call of a fresh module', async () => {
    const { matchToken } = await import('./lz77.ts');
    // The first call must not see an unbuilt table: length 258 at distance 32,768 reads the last entry of both tables.
    expect(matchToken(258, 32_768)).toBe(referenceToken(258, 32_768));
  });

  it('encodes every length and distance as the bases give them on a fresh module', async () => {
    const { matchToken } = await import('./lz77.ts');
    await fc.assert(
      fc.property(fc.integer({ min: 3, max: 258 }), fc.integer({ min: 1, max: 32_768 }), (length, distance) => {
        expect(matchToken(length, distance)).toBe(referenceToken(length, distance));
      }),
    );
  });

  it('tokenizes a repeat on the first call of a fresh module', async () => {
    const { TokenBuffer, tokenize } = await import('./lz77.ts');
    // 256 distinct bytes give no match inside the first half, so the second half is one match of length 256 at distance 256.
    const half = Uint8Array.from({ length: 256 }, (_, index) => index);
    const data = new Uint8Array([...half, ...half]);
    const buffer = new TokenBuffer();
    tokenize(data, 6, buffer);
    const { words, count } = buffer;
    expect([...words.subarray(0, count)]).toStrictEqual([...half, referenceToken(256, 256)]);
  });

  it('writes the bytes deflate wrote before the tables were lazy, on a fresh module', async () => {
    const { deflateRaw } = await import('./deflate.ts');
    // Recorded from the build that made both tables at import. All three choose a fixed block, whose codebook is built on first use, and the last two code a match.
    expect([encode('abc'), encode('a'.repeat(48)), encode('hello hello hello hello')].map(input => [...deflateRaw(input)])).toStrictEqual([
      [75, 76, 74, 6, 0],
      [75, 36, 17, 0, 0],
      [203, 72, 205, 201, 201, 87, 192, 32, 1],
    ]);
  });
});

describe('fixed Huffman codes built on first use', () => {
  it('builds the codes RFC 1951, 3.2.6 gives, once', async () => {
    const { fixedTrees } = await import('./inflate.ts');
    const [literals, distances] = fixedTrees();
    expect(literals.table).toStrictEqual(new Huffman(fixedLiteralLengths(), 0).table);
    expect(distances.table).toStrictEqual(
      new Huffman(
        Array.from({ length: 32 }, () => 5),
        0,
      ).table,
    );
    expect(fixedTrees()).toBe(fixedTrees());
  });

  it('inflates a fixed block on the first call of a fresh module', async () => {
    const { inflateRaw } = await import('./inflate.ts');
    const input = encode('fixed fixed fixed block');
    const compressed = deflateRawPako(input, { strategy: Z_FIXED });
    expect(((compressed[0] ?? 0) >> 1) & 3).toBe(1);
    expect([...inflateRaw(compressed)]).toStrictEqual([...input]);
  });
});
