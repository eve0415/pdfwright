import { InvalidArgumentError } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createBackwardBitWriter } from './backwardBitWriter.ts';

const written = (groups: ReadonlyArray<readonly [value: number, bits: number]>): Uint8Array => {
  const writer = createBackwardBitWriter();
  for (const [value, bits] of groups) {
    writer.write(value, bits);
  }
  return writer.finish();
};

/** Writes one bit at a time, least significant bit of each byte first, then the end-mark bit. */
const reference = (groups: ReadonlyArray<readonly [value: number, bits: number]>): Uint8Array => {
  const bits = groups.flatMap(([value, width]) => Array.from({ length: width }, (_, index) => Math.floor(value / 2 ** index) % 2));
  bits.push(1);
  const output = new Uint8Array(Math.ceil(bits.length / 8));
  for (const [index, bit] of bits.entries()) {
    output[Math.floor(index / 8)] = (output[Math.floor(index / 8)] ?? 0) + bit * 2 ** (index % 8);
  }
  return output;
};

/** Groups of ones totalling `total` bits, 24 at a time. */
const ones = (total: number): Array<readonly [number, number]> =>
  Array.from({ length: Math.ceil(total / 24) }, (_, index) => {
    const bits = Math.min(24, total - index * 24);
    return [2 ** bits - 1, bits] as const;
  });

describe('backward bit writer', () => {
  // RFC 8878, 3.1.1.3.2.1.2 and 4.1: bit groups fill each byte from its least significant bit, and a final 1 bit marks where the stream ends.
  it.each([
    { name: 'nothing', groups: [], bytes: [0b1] },
    { name: 'a zero-width group', groups: [[0, 0]], bytes: [0b1] },
    {
      name: 'three bits then one',
      groups: [
        [5, 3],
        [1, 1],
      ],
      bytes: [0b1_1101],
    },
    { name: 'seven bits', groups: [[0, 7]], bytes: [0b1000_0000] },
    { name: 'exactly eight bits', groups: [[0xab, 8]], bytes: [0xab, 0b1] },
    {
      name: 'a group across a byte boundary',
      groups: [
        [5, 3],
        [1023, 10],
      ],
      bytes: [0b1111_1101, 0b11_1111],
    },
    { name: 'the widest group', groups: [[2 ** 24 - 1, 24]], bytes: [0xff, 0xff, 0xff, 0b1] },
  ] as const)('writes $name', ({ groups, bytes }) => {
    expect(written(groups)).toStrictEqual(new Uint8Array(bytes));
  });

  it.each([
    { value: 8, bits: 3 },
    { value: -1, bits: 2 },
    { value: 1.5, bits: 2 },
    { value: 0, bits: 25 },
    { value: 0, bits: -1 },
    { value: 0, bits: 1.5 },
  ])('refuses value $value in $bits bits', ({ value, bits }) => {
    const writer = createBackwardBitWriter();
    expect(() => {
      writer.write(value, bits);
    }).toThrow(InvalidArgumentError);
    expect(() => {
      writer.write(value, bits);
    }).toThrow(/invalid Zstandard bit group/u);
    expect(writer.finish()).toStrictEqual(new Uint8Array([0b1]));
  });

  // 2,048 bits fill 256 bytes exactly, so the end-mark bit starts byte 257, and the 2,056th bit completes byte 257.
  it.each([
    { total: 2047, bytes: [...Array.from({ length: 255 }, () => 0xff), 0xff] },
    { total: 2048, bytes: [...Array.from({ length: 256 }, () => 0xff), 0b1] },
    { total: 2049, bytes: [...Array.from({ length: 256 }, () => 0xff), 0b11] },
    { total: 2055, bytes: [...Array.from({ length: 256 }, () => 0xff), 0xff] },
    { total: 2056, bytes: [...Array.from({ length: 257 }, () => 0xff), 0b1] },
  ])('writes $total one bits into $bytes.length bytes', ({ total, bytes }) => {
    expect(written(ones(total))).toStrictEqual(new Uint8Array(bytes));
  });
});

describe('properties', () => {
  const group = fc.integer({ min: 0, max: 24 }).chain(bits => fc.tuple(fc.integer({ min: 0, max: 2 ** bits - 1 }), fc.constant(bits)));

  it('writes what a bit-at-a-time writer writes', async () => {
    await fc.assert(
      fc.property(fc.array(group, { maxLength: 400, size: 'max' }), groups => {
        expect(written(groups)).toStrictEqual(reference(groups));
      }),
    );
  });
});
