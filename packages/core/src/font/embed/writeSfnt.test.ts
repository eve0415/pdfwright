import type { SfntTable } from './writeSfnt.ts';

import { describe, expect, it } from 'vitest';

import { writeSfnt } from './writeSfnt.ts';

const table = (tag: string, bytes: ReadonlyArray<number>): SfntTable => ({
  tag,
  length: bytes.length,
  write: target => {
    target.set(bytes);
  },
});

const u32 = (bytes: Uint8Array, offset: number): number => new DataView(bytes.buffer, bytes.byteOffset).getUint32(offset);

const sum = (bytes: Uint8Array): number => {
  let total = 0;
  for (let offset = 0; offset < bytes.length; offset += 4) {
    total = (total + u32(Uint8Array.from([...bytes.subarray(offset, offset + 4), 0, 0, 0]), 0)) % 2 ** 32;
  }
  return total;
};

// A head table of 54 bytes whose checkSumAdjustment (at 8) holds a stale value, and whose other bytes are distinct.
const head = Array.from({ length: 54 }, (_, index) => (index >= 8 && index < 12 ? 0xee : index + 1));

describe('writeSfnt', () => {
  it('writes the table directory in tag order with padded, checksummed tables and the head checkSumAdjustment', () => {
    const font = writeSfnt([table('maxp', [1, 2, 3, 4, 5, 6]), table('head', head), table('OS/2', [9, 8, 7]), table('cvt ', [0, 1])]);
    // sfntVersion 1.0, four tables, searchRange 64, entrySelector 2, rangeShift 0.
    expect([...font.subarray(0, 12)]).toStrictEqual([0, 1, 0, 0, 0, 4, 0, 64, 0, 2, 0, 0]);
    const records = Array.from({ length: 4 }, (_, index) => {
      const at = 12 + 16 * index;
      return { tag: String.fromCodePoint(...font.subarray(at, at + 4)), checksum: u32(font, at + 4), offset: u32(font, at + 8), length: u32(font, at + 12) };
    });
    // Uppercase tags sort before lowercase ones, as the specification's byte order has it.
    expect(records.map(record => [record.tag, record.offset, record.length])).toStrictEqual([
      ['OS/2', 76, 3],
      ['cvt ', 80, 2],
      ['head', 84, 54],
      ['maxp', 140, 6],
    ]);
    expect(font).toHaveLength(148);
    expect([...font.subarray(76, 84)]).toStrictEqual([9, 8, 7, 0, 0, 1, 0, 0]);
    const headData = font.subarray(84, 138);
    const zeroed = Uint8Array.from(headData);
    zeroed.set([0, 0, 0, 0], 8);
    for (const record of records) {
      const data = record.tag === 'head' ? zeroed : font.subarray(record.offset, record.offset + record.length);
      expect([record.tag, record.checksum]).toStrictEqual([record.tag, sum(data)]);
    }
    // The checksum of the whole font, with checkSumAdjustment in place, is 0xB1B0AFBA.
    expect(sum(font)).toBe(0xb1_b0_af_ba);
    expect([...headData.subarray(0, 8), ...headData.subarray(12)]).toStrictEqual([...head.slice(0, 8), ...head.slice(12)]);
  });

  it('writes searchRange, entrySelector and rangeShift for a table count that is not a power of two', () => {
    const font = writeSfnt([table('head', head), table('aaaa', [1]), table('bbbb', [2]), table('cccc', [3]), table('dddd', [4]), table('eeee', [5])]);
    // Six tables: the largest power of two not above six is 4, so searchRange 64, entrySelector 2, rangeShift 32.
    expect([...font.subarray(4, 12)]).toStrictEqual([0, 6, 0, 64, 0, 2, 0, 32]);
  });
});
