import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { comparison } from '../testing/byteComparison.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { matchToken, TokenBuffer, tokenize } from './lz77.ts';
import { DISTANCE_BASE, DISTANCE_EXTRA, LENGTH_BASE, LENGTH_EXTRA } from './tables.ts';
import { seededInput } from './testing/testData.ts';

type Token = number | readonly [length: number, distance: number];

// An extra value is written with only as many bits as its symbol takes (RFC 1951, 3.2.5), so a value that needs more is not representable.
const extraValue = (value: number, bits: number): number => (value < 2 ** bits ? value : Number.NaN);

// Reads a token back through the layout matchToken documents: bits 0-8 the literal/length symbol, 9-13 the distance symbol, 14-18 the length extra value and 19-31 the distance extra value, with the bases and extra-bit counts of RFC 1951, 3.2.5.
const decodeToken = (token: number): Token => {
  const symbol = token & 511;
  if (symbol < 256) {
    return symbol;
  }
  const distanceSymbol = (token >>> 9) & 31;
  return [
    (LENGTH_BASE[symbol - 257] ?? Number.NaN) + extraValue((token >>> 14) & 31, LENGTH_EXTRA[symbol - 257] ?? 0),
    (DISTANCE_BASE[distanceSymbol] ?? Number.NaN) + extraValue(token >>> 19, DISTANCE_EXTRA[distanceSymbol] ?? 0),
  ];
};

const tokens = (data: Uint8Array, level: number): Array<Token> => {
  const buffer = new TokenBuffer();
  tokenize(data, level, buffer);
  const { words, count } = buffer;
  return [...words.subarray(0, count)].map(decodeToken);
};

// Rebuilds the bytes a token list stands for, as an inflater would.
const replay = (list: ReadonlyArray<Token>): Uint8Array => {
  const bytes: Array<number> = [];
  for (const token of list) {
    if (typeof token === 'number') {
      bytes.push(token);
    } else {
      const [length, distance] = token;
      const start = bytes.length - distance;
      for (let index = 0; index < length; index++) {
        bytes.push(bytes[start + index] ?? Number.NaN);
      }
    }
  }
  return Uint8Array.from(bytes);
};

// 258 bytes below 128, a gap of bytes from 128 up, and the 258 bytes again, so that the only match reaching the repeat is the whole repeat.
const repeatedAfter = (distance: number): Uint8Array => {
  const repeated = seededBytes(258, 1).map(byte => byte & 127);
  const gap = seededBytes(distance - 258, 2).map(byte => byte | 128);
  return new Uint8Array([...repeated, ...gap, ...repeated]);
};

// The chain limit and lazy threshold of each level 0-9 that tokenize documents in lz77.ts.
const LEVELS = [
  [0, 0],
  [4, 0],
  [8, 0],
  [16, 1],
  [32, 1],
  [64, 1],
  [128, 2],
  [256, 2],
  [512, 2],
  [1024, 2],
] as const;

// The matcher tokenize implements, written without its shortcuts: every candidate on a hash chain is compared from its first byte, newest first, and the match the lazy check finds at the next byte is searched for again there.
const referenceTokens = (data: Uint8Array, level: number): Array<Token> => {
  const [chain, lazy] = LEVELS[level] ?? [0, 0];
  const hash = (position: number): number => ((data[position] ?? 0) * 251 + (data[position + 1] ?? 0) * 31 + (data[position + 2] ?? 0)) & 65_535;
  const chains = new Map<number, Array<number>>();
  const insert = (position: number): void => {
    if (position + 2 < data.length) {
      const key = hash(position);
      const positions = chains.get(key) ?? [];
      positions.push(position);
      chains.set(key, positions);
    }
  };
  const find = (position: number): readonly [length: number, distance: number] => {
    let best: readonly [number, number] = [2, 0];
    if (position + 2 >= data.length) {
      return [0, 0];
    }
    const limit = Math.min(258, data.length - position);
    const positions = chains.get(hash(position)) ?? [];
    for (const candidate of positions.slice(Math.max(0, positions.length - chain)).toReversed()) {
      if (position - candidate > 32_768) {
        break;
      }
      let length = 0;
      while (length < limit && data[candidate + length] === data[position + length]) {
        length++;
      }
      if (length > best[0]) {
        best = [length, position - candidate];
      }
      if (length === limit) {
        break;
      }
    }
    return best;
  };
  const list: Array<Token> = [];
  let position = 0;
  while (position < data.length) {
    const [length, distance] = find(position);
    insert(position);
    if (length >= 3 && !(lazy > 0 && find(position + 1)[0] > length + lazy)) {
      list.push([length, distance]);
      for (let index = 1; index < length; index++) {
        insert(position + index);
      }
      position += length;
    } else {
      list.push(data[position] ?? Number.NaN);
      position++;
    }
  }
  return list;
};

// Up to maxLength bytes from an alphabet of mask + 1 values in which seeded choices copy earlier stretches, mostly of 3 to 32 bytes and sometimes of 250 to 269, so that matches of many lengths overlap, hash chains outrun the chain limit, and a longer match often starts one byte after a shorter one.
const repetitiveInput = (maxLength: number): fc.Arbitrary<Uint8Array> =>
  fc.tuple(fc.integer({ min: 0, max: maxLength }), fc.nat({ max: 0xff_ff_ff_ff }), fc.constantFrom(1, 3, 15, 255)).map(([length, seed, mask]) => {
    const data = seededBytes(length, seed).map(byte => byte & mask);
    const choices = seededBytes(2 * length, (seed ^ 0x5a_5a_5a_5a) >>> 0);
    let position = 1;
    while (position < length) {
      const kind = choices[2 * position] ?? 0;
      const amount = choices[2 * position + 1] ?? 0;
      if (kind < 128) {
        const distance = 1 + ((kind * 256 + amount) % Math.min(position, 2000));
        const run = kind < 16 ? 250 + (amount % 20) : 3 + (amount % 30);
        for (let index = 0; index < run && position < length; index++, position++) {
          data[position] = data[position - distance] ?? 0;
        }
      } else {
        position++;
      }
    }
    return data;
  });

const ascii = (text: string): Array<Token> => [...new TextEncoder().encode(text)];

const farMatches = (list: ReadonlyArray<Token>): Array<Token> => list.filter(token => typeof token !== 'number' && token[1] > 32_000);

describe('LZ77 tokens', () => {
  // RFC 1951, 3.2: "distances are limited to 32K bytes".
  it('uses a match exactly 32,768 bytes back', () => {
    const data = repeatedAfter(32_768);
    const list = tokens(data, 9);
    expect(comparison(replay(list), data)).toStrictEqual([data.byteLength, -1]);
    expect(farMatches(list)).toStrictEqual([[258, 32_768]]);
  });

  it('does not use a repeat 32,769 bytes back', () => {
    const data = repeatedAfter(32_769);
    const list = tokens(data, 9);
    expect(comparison(replay(list), data)).toStrictEqual([data.byteLength, -1]);
    expect(farMatches(list)).toStrictEqual([]);
  });

  it('keeps the same matches as full chains when the 32 KiB window wraps twice', () => {
    const data = seededBytes(65_900, 52).map(byte => byte & 31);
    data.copyWithin(65_536, 32_768, 33_026);
    expect(tokens(data, 6)).toStrictEqual(referenceTokens(data, 6));
  });

  it('keeps the newest keys at the end of overlapping matches and across their boundary', () => {
    const data = new TextEncoder().encode('abcde'.repeat(125) + 'FdeFabcde'.repeat(7));
    for (const level of [1, 3, 6]) {
      expect(tokens(data, level)).toStrictEqual(referenceTokens(data, level));
    }
  });

  it('switches level one to four-byte matches after 8192 tokens and retains every skipped literal', () => {
    // Alternating low and high bytes make each adjacent triple unique. The suffix has a repeat of three bytes, then a run of four.
    const prefix = Uint8Array.from({ length: 8192 }, (_, i) => (i % 2 === 0 ? (i >>> 1) & 127 : 128 + (i >>> 8)));
    const suffix = [31, 32, 33, 34, 31, 32, 33, 35, 51, 52, 53, 54];
    const bytes = new Uint8Array([...prefix, ...suffix, 51, 52, 53, 54, ...seededBytes(300, 13)]);
    const list = tokens(bytes, 1);
    expect(list.slice(0, prefix.length + suffix.length + 1)).toStrictEqual([...prefix, ...suffix, [4, 4]]);
    expect(comparison(replay(list), bytes)).toStrictEqual([bytes.length, -1]);
  });

  // RFC 1951, 3.2.5: match lengths run from 3 to 258.
  it('covers a run of one byte with matches of at most 258 bytes, ending with what remains', () => {
    expect(tokens(new Uint8Array(600).fill(7), 1)).toStrictEqual([7, [258, 1], [258, 1], [83, 1]]);
  });

  // In each text the second "abc" matches 3 bytes and the byte after it starts a longer match, of 4, 5 or 6 bytes; levels 3-5 write that literal and match when it is longer by more than 1, levels 6-9 by more than 2, and levels 1-2 never do.
  it.each([
    ['abcXbcdeYabcde', 1, [...ascii('abcXbcdeY'), [3, 9], ...ascii('de')]],
    ['abcXbcdeYabcde', 3, [...ascii('abcXbcdeY'), [3, 9], ...ascii('de')]],
    ['abcXbcdefYabcdef', 3, [...ascii('abcXbcdefYa'), [5, 7]]],
    ['abcXbcdefYabcdef', 6, [...ascii('abcXbcdefY'), [3, 10], [3, 7]]],
    ['abcXbcdefgYabcdefg', 6, [...ascii('abcXbcdefgYa'), [6, 8]]],
    ['abcXbcdefgYabcdefg', 9, [...ascii('abcXbcdefgYa'), [6, 8]]],
  ])('writes %s at level %i as the tokens the lazy check chooses', (text, level, expected) => {
    expect(tokens(new TextEncoder().encode(text), level)).toStrictEqual(expected);
  });

  // RFC 1951, 3.2.5: length 257 is symbol 284 with extra value 30 and length 258 is symbol 285 with no extra bits; distance 32,768 is symbol 29 with extra value 8,191.
  it.each([
    [258, 32_768, 285, 29, 0, 8191],
    [257, 1, 284, 0, 30, 0],
    [3, 4, 257, 3, 0, 0],
    [11, 5, 265, 4, 0, 0],
  ])(
    'encodes length %i at distance %i as symbol %i, distance symbol %i and extra values %i and %i',
    (length, distance, symbol, distanceSymbol, lengthExtra, distanceExtra) => {
      expect(matchToken(length, distance)).toBe(symbol | (distanceSymbol << 9) | (lengthExtra << 14) | (distanceExtra << 19));
    },
  );
});

describe('properties', () => {
  it('decodes every length with the distances at the edges of each distance code back to itself', () => {
    const distances = [1, 4, 5, 256, 257, 384, 385, 24_577, 32_768];
    const pairs = Array.from({ length: 256 }, (_, index) => index + 3).flatMap(length => distances.map(distance => [length, distance] as const));
    expect(pairs.map(([length, distance]) => decodeToken(matchToken(length, distance)))).toStrictEqual(pairs);
  });

  it('decodes any length and distance RFC 1951 allows back to itself', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 3, max: 258 }), fc.integer({ min: 1, max: 32_768 }), (length, distance) => {
        expect(decodeToken(matchToken(length, distance))).toStrictEqual([length, distance]);
      }),
    );
  });

  it('writes the tokens of a matcher that compares every candidate in full at every level', async () => {
    await fc.assert(
      fc.property(repetitiveInput(4096), data => {
        expect(LEVELS.map((_, level) => tokens(data, level))).toStrictEqual(LEVELS.map((_, level) => referenceTokens(data, level)));
      }),
    );
  });

  it('writes tokens that replay to the input at every level', async () => {
    const input = fc.oneof(seededInput(2048), seededInput(4096, 3));
    await fc.assert(
      fc.property(input, fc.integer({ min: 0, max: 9 }), (data, level) => {
        expect(comparison(replay(tokens(data, level)), data)).toStrictEqual([data.byteLength, -1]);
      }),
    );
  });
});
