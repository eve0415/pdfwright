import type { FlateRunOptions } from './flateRun.ts';

import * as fc from 'fast-check';
import { unzlibSync as inflateFflate, zlibSync as deflateFflate } from 'fflate';
import { inflate as inflatePako } from 'pako';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { md5 } from '../hash/md5.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { comparison } from '../testing/byteComparison.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { adler32 } from './adler32.ts';
import { deflateRaw } from './deflate.ts';
import { createFlateRunEncoder, joinFlateRuns } from './flateRun.ts';
import { inflateZlib } from './inflate.ts';
import { concat, foxText, randomData, seededInput } from './testing/testData.ts';

const BLOCK = 256 * 1024;
const LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

const runOf = (data: Uint8Array, { piece = data.length, ...options }: FlateRunOptions & { piece?: number } = {}) => {
  const encoder = createFlateRunEncoder(options);
  for (let offset = 0; offset < data.length; offset += piece) {
    encoder.push(data.subarray(offset, offset + piece));
  }
  return encoder.finish();
};
const zlib = (runs: Parameters<typeof joinFlateRuns>[0]): Uint8Array => contiguousStreamBytes(joinFlateRuns(runs));
const same = (actual: Uint8Array, expected: Uint8Array): boolean => actual.length === expected.length && comparison(actual, expected)[1] === -1;
// Bytes with long repeats, a run of one value and a tail of noise, so a block holds matches and literals.
const mixed = (length: number): Uint8Array => {
  let state = 9;
  return Uint8Array.from({ length }, (_, index) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return index % 5000 < 4000 ? Math.floor(index / 700) & 255 : state >>> 24;
  });
};
// Three values in a random order give every position many candidate matches, so each level from 1 to 9 writes different bytes.
const threeValues = (length: number): Uint8Array => seededBytes(length, 7).map(byte => byte % 3);
// RFC 1951, 3.2.4: a stored block that is not final is a zero byte, LEN and its one's complement NLEN, both least-significant byte first, then LEN bytes of data.
const storedBlock = (payload: Uint8Array): Uint8Array =>
  concat([Uint8Array.of(0, payload.length & 255, payload.length >>> 8, ~payload.length & 255, (~payload.length >>> 8) & 255), payload]);
// RFC 1950, 2.2: the last four bytes of a zlib stream are its Adler-32, most significant byte first.
const checksumOf = (stream: Uint8Array): number => new DataView(stream.buffer, stream.byteOffset + stream.length - 4).getUint32(0);
const trailer = (data: Uint8Array): Uint8Array => {
  const bytes = Uint8Array.of(3, 0, 0, 0, 0, 0);
  new DataView(bytes.buffer).setUint32(2, adler32(data));
  return bytes;
};
// Options a JavaScript caller can pass although the type does not admit them.
const invalidOptions = (options: { level?: number | string; md5?: number | string }): FlateRunOptions => {
  // @ts-expect-error -- The type admits only the levels 0 to 9 and a boolean.
  const given: FlateRunOptions = options;
  return given;
};

describe('flate runs', () => {
  // pako ports zlib, and checks the header, every block and the Adler-32 trailer.
  it.each([
    { name: 'nothing', parts: [] },
    { name: 'one empty run', parts: [new Uint8Array()] },
    { name: 'one byte', parts: [Uint8Array.of(255)] },
    { name: 'an empty run between two others', parts: [foxText(), new Uint8Array(), randomData()] },
    { name: 'one byte below a block', parts: [mixed(BLOCK - 1)] },
    { name: 'a whole block', parts: [mixed(BLOCK)] },
    { name: 'one byte past a block, then text', parts: [mixed(BLOCK + 1), foxText()] },
    // 65,521 is the Adler-32 modulus, where the second sum's carry wraps.
    { name: 'lengths around the checksum modulus', parts: [65_520, 65_521, 65_522].map(length => new Uint8Array(length).fill(255)) },
  ])('join to a zlib stream of $name', ({ parts }) => {
    const stream = zlib(parts.map(part => runOf(part)));
    const data = concat(parts);
    expect(same(inflatePako(stream), data)).toBe(true);
    const read = inflateZlib(stream);
    expect(read.warnings).toStrictEqual([]);
    expect(same(read.data, data)).toBe(true);
  });

  it('gives the same run however its bytes are divided', () => {
    const data = mixed(BLOCK * 2 + 77);
    const whole = zlib([runOf(data)]);
    for (const piece of [997, BLOCK - 1, BLOCK, BLOCK + 1]) {
      expect(same(zlib([runOf(data, { piece })]), whole)).toBe(true);
    }
  });

  it('shares its arrays between the streams that join it, and is the same run in each place', () => {
    const run = runOf(mixed(3000));
    const other = runOf(foxText());
    const first = joinFlateRuns([run, other, run]);
    const second = joinFlateRuns([run]);
    if (!('spans' in first) || !('spans' in second)) {
      throw new Error('a joined stream has its header, its runs and its trailer as spans');
    }
    expect(first.spans[1]).toBe(second.spans[1]);
    expect(same(inflateZlib(contiguousStreamBytes(first)).data, concat([mixed(3000), foxText(), mixed(3000)]))).toBe(true);
  });

  it('reports the length and digest of its bytes, and gives a new digest array on each call', () => {
    const data = mixed(70_000);
    const run = runOf(data, { piece: 1111 });
    expect(run.byteLength).toBe(70_000);
    run.md5().fill(0);
    expect(run.md5()).toStrictEqual(md5(data));
  });

  it('copies what it is given, so a reused array does not change the run', () => {
    const encoder = createFlateRunEncoder();
    const row = new Uint8Array(4);
    for (const value of [1, 2, 3]) {
      row.fill(value);
      encoder.push(row);
    }
    expect(inflateZlib(zlib([encoder.finish()])).data).toStrictEqual(Uint8Array.of(1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3));
  });

  it('writes the recorded bytes with no options', () => {
    const runs = [threeValues(BLOCK + 1), new Uint8Array(), foxText()].map(data => runOf(data));
    // Recorded when level 6 was the only one, so it must not move with the options.
    const recorded = [0x7e, 0x10, 0x92, 0xae, 0x1b, 0x28, 0xe9, 0xaf, 0x8c, 0x20, 0xa3, 0x06, 0xfc, 0x74, 0x71, 0xcd];
    expect(md5(zlib(runs))).toStrictEqual(Uint8Array.from(recorded));
  });

  it('compresses at the level it is given, as deflateRaw does, under one zlib header', () => {
    const data = threeValues(20_000);
    const streams = LEVELS.slice(1).map(level => zlib([runOf(data, { level })]));
    const expected = LEVELS.slice(1).map(level => {
      const blocks = deflateRaw(data, { level });
      // RFC 1951, 3.2.3: the first bit of a block marks the final one, which a run has none of.
      blocks[0] = (blocks[0] ?? 0) & 0xfe;
      // FLEVEL stays at the default algorithm (RFC 1950, 2.2).
      return concat([Uint8Array.of(0x78, 0x9c), blocks]);
    });
    expect(new Set(expected.map(bytes => md5(bytes).join(' '))).size).toBe(9);
    for (const [index, stream] of streams.entries()) {
      const prefix = expected[index] ?? new Uint8Array();
      expect(same(stream.subarray(0, prefix.length), prefix)).toBe(true);
      expect(same(inflatePako(stream), data)).toBe(true);
    }
  });

  // A stored block holds at most 65,535 bytes. Past 256 KiB, the block of the other levels, an encoder that kept to it would cut a stored block short.
  it.each([0, 1, 65_535, 65_536, 262_140, 262_141, 262_145])('stores %i bytes at level 0 in whole blocks and nothing between them', length => {
    const data = seededBytes(length, 3);
    const blocks: Array<Uint8Array> = [];
    for (let offset = 0; offset < length; offset += 65_535) {
      blocks.push(storedBlock(data.subarray(offset, offset + 65_535)));
    }
    const expected = concat([Uint8Array.of(0x78, 0x9c), ...blocks, trailer(data)]);
    for (const piece of [Math.max(length, 1), 65_536]) {
      expect(same(zlib([runOf(data, { level: 0, piece })]), expected)).toBe(true);
    }
  });

  it('joins runs of different levels in any order, and one more than once', () => {
    const parts = LEVELS.map(level => seededBytes(3000 + level * 77, level).map(byte => byte & 7));
    const runs = LEVELS.map((level, index) => runOf(parts[index] ?? new Uint8Array(), { level, md5: level % 2 === 0 }));
    for (const order of [LEVELS, LEVELS.toReversed(), [6, 0, 0, 9, 1, 0, 6]]) {
      const stream = zlib(order.flatMap(level => runs[level] ?? []));
      const data = concat(order.flatMap(level => parts[level] ?? []));
      expect(same(inflatePako(stream), data)).toBe(true);
      expect(same(inflateFflate(stream), data)).toBe(true);
      expect(inflateZlib(stream).warnings).toStrictEqual([]);
    }
  });

  it('gives no digest when told not to, and changes nothing else', () => {
    const data = mixed(70_000);
    const skipped = runOf(data, { md5: false });
    expect(() => skipped.md5()).toThrow(InvalidArgumentError);
    expect(skipped.byteLength).toBe(70_000);
    expect(same(zlib([skipped]), zlib([runOf(data)]))).toBe(true);
    expect(runOf(data, { level: 0, md5: true }).md5()).toStrictEqual(md5(data));
  });

  // The Adler-32 (RFC 1950, 2.2 and 9) of the ASCII bytes of "Wikipedia" is 0x11e60398, which zlib's adler32 returns too.
  it.each<{ name: string; options: FlateRunOptions & { piece?: number } }>([
    { name: 'pushed whole', options: {} },
    { name: 'pushed four bytes at a time', options: { piece: 4 } },
    { name: 'without a digest', options: { md5: false } },
    { name: 'at level 0', options: { level: 0 } },
  ])('report the Adler-32 of their bytes, $name', ({ options }) => {
    expect(runOf(new TextEncoder().encode('Wikipedia'), options).adler32).toBe(0x11_e6_03_98);
    expect(runOf(new Uint8Array(), options).adler32).toBe(1);
  });

  // Past one encoder block and past 5,552 bytes, after which zlib reduces the sums, with a checksum whose top bit is set.
  it('report the Adler-32 that zlib writes for the same bytes, unsigned', () => {
    const data = seededBytes(BLOCK + 5553, 1);
    const run = runOf(data, { piece: 5552 });
    expect(run.adler32).toBe(checksumOf(deflateFflate(data)));
    expect(run.adler32).toBeGreaterThanOrEqual(0x80_00_00_00);
  });

  it('tell whether they hold a digest', () => {
    expect([runOf(foxText()), runOf(foxText(), { md5: true }), runOf(foxText(), { md5: false, level: 0 })].map(run => run.digest)).toStrictEqual([
      'md5',
      'md5',
      'none',
    ]);
  });

  it.each([{ level: -1 }, { level: 10 }, { level: 1.5 }, { level: '6' }, { md5: 0 }, { md5: 'none' }])('refuses the options %o before any data', options => {
    expect(() => createFlateRunEncoder(invalidOptions(options))).toThrow(InvalidArgumentError);
  });

  it('refuses a push or a second finish after finish, data that is not bytes, and a run it did not make', () => {
    const encoder = createFlateRunEncoder();
    const pushNumbers = (): void => {
      // @ts-expect-error -- The type takes a Uint8Array.
      encoder.push([1, 2]);
    };
    expect(pushNumbers).toThrow(expect.objectContaining({ code: 'invalid-argument', reason: 'invalid-stream-data' }));
    const run = encoder.finish();
    expect(() => {
      encoder.push(new Uint8Array(1));
    }).toThrow(InvalidArgumentError);
    expect(() => encoder.finish()).toThrow(InvalidArgumentError);
    expect(() => joinFlateRuns([{ ...run }])).toThrow(InvalidArgumentError);
  });
});

describe('properties', () => {
  it('inflate to the joined bytes at any mix of levels, with and without a digest, in any order', async () => {
    const part = fc.record({ data: seededInput(3000, 7), level: fc.constantFrom(...LEVELS), md5: fc.boolean() });
    await fc.assert(
      fc.property(fc.array(part, { minLength: 1, maxLength: 5 }), fc.array(fc.nat(4), { maxLength: 8 }), (parts, picks) => {
        const runs = parts.map(({ data, ...options }) => runOf(data, options));
        const order = picks.map(pick => pick % parts.length);
        const stream = zlib(order.flatMap(index => runs[index] ?? []));
        expect(same(inflatePako(stream), concat(order.flatMap(index => parts[index]?.data ?? [])))).toBe(true);
      }),
    );
  });

  it('join to the bytes of the runs in order, with the checksum of those bytes', async () => {
    const part = fc.oneof(
      fc.uint8Array({ maxLength: 300 }),
      fc.tuple(fc.integer({ min: 0, max: 255 }), fc.nat(9000)).map(([value, length]) => new Uint8Array(length).fill(value)),
    );
    await fc.assert(
      fc.property(fc.array(part, { maxLength: 6 }), fc.integer({ min: 1, max: 500 }), (parts, piece) => {
        const stream = zlib(parts.map(data => runOf(data, { piece })));
        const data = concat(parts);
        expect(same(inflateZlib(stream).data, data)).toBe(true);
        expect(checksumOf(stream)).toBe(adler32(data));
      }),
    );
  });

  it('report the checksum their joined stream ends with', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 20_000 }), fc.integer({ min: 1, max: 6000 }), fc.boolean(), (data, piece, digest) => {
        const run = runOf(data, { piece, md5: digest });
        expect(run.adler32).toBe(checksumOf(zlib([run])));
      }),
    );
  });
});
