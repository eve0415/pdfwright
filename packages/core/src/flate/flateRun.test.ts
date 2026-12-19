import fc from 'fast-check';
import { inflate as inflatePako } from 'pako';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { md5 } from '../hash/md5.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { comparison } from '../testing/byteComparison.ts';

import { adler32 } from './adler32.ts';
import { createFlateRunEncoder, joinFlateRuns } from './flateRun.ts';
import { inflateZlib } from './inflate.ts';
import { concat, foxText, randomData } from './testData.ts';

const BLOCK = 256 * 1024;

const runOf = (data: Uint8Array, piece = data.length) => {
  const encoder = createFlateRunEncoder();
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
      expect(same(zlib([runOf(data, piece)]), whole)).toBe(true);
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
    const run = runOf(data, 1111);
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
  it('join to the bytes of the runs in order, with the checksum of those bytes', () => {
    const part = fc.oneof(
      fc.uint8Array({ maxLength: 300 }),
      fc.tuple(fc.integer({ min: 0, max: 255 }), fc.nat(9000)).map(([value, length]) => new Uint8Array(length).fill(value)),
    );
    fc.assert(
      fc.property(fc.array(part, { maxLength: 6 }), fc.integer({ min: 1, max: 500 }), (parts, piece) => {
        const stream = zlib(parts.map(data => runOf(data, piece)));
        const data = concat(parts);
        expect(same(inflateZlib(stream).data, data)).toBe(true);
        expect(new DataView(stream.buffer, stream.byteOffset + stream.length - 4).getUint32(0)).toBe(adler32(data));
      }),
    );
  });
});
