import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { SpanCursor } from '../object/spanCursor.ts';

import { BitReader, SpanBitReader } from './bitReader.ts';
import { Huffman } from './huffman.ts';

const readers = [
  { name: 'contiguous', create: (data: Uint8Array) => new BitReader(data) },
  {
    name: 'spans',
    create: (data: Uint8Array) => new SpanBitReader(new SpanCursor({ byteLength: data.length, spans: [data.subarray(0, 1), data.subarray(1)] })),
  },
];

describe.each(readers)('Huffman reading over $name bytes', ({ create }) => {
  it('reads a code using exactly the last available bit', () => {
    const reader = create(Uint8Array.of(0x53, 0x7f));
    reader.skipBits(15);
    expect(new Huffman([1, 2], 0).read(reader)).toBe(0);
    expect([reader.bitPosition, reader.availableBits]).toStrictEqual([16, 0]);
  });

  it('refuses a code that needs one more bit than is available', () => {
    const reader = create(Uint8Array.of(0x53, 0x80));
    reader.skipBits(15);
    const read = () => new Huffman([1, 2], 0).read(reader);
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ offset: 2 }));
    expect([reader.bitPosition, reader.availableBits]).toStrictEqual([15, 1]);
  });

  it.each([1, 2])('refuses an unused Huffman prefix with %i bits remaining', remaining => {
    const reader = create(Uint8Array.of(0x53, 0xc0));
    reader.skipBits(16 - remaining);
    const read = () => new Huffman([2], 0).read(reader);
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ offset: 2 }));
    expect([reader.bitPosition, reader.availableBits]).toStrictEqual([16 - remaining, remaining]);
  });

  it('allows skipping every remaining bit and refuses one more', () => {
    const reader = create(Uint8Array.of(0x53, 0xa7));
    reader.skipBits(16);
    expect([reader.bitPosition, reader.availableBits]).toStrictEqual([16, 0]);
    const skip = () => {
      reader.skipBits(1);
    };
    expect(skip).toThrow(ParseError);
    expect(skip).toThrow(expect.objectContaining({ offset: 2 }));
  });
});

// 2^29 bytes is 2^32 bits, the first position at which a 32-bit shift of a bit count wraps.
const BOUNDARY_BYTE = 2 ** 29;
const BOUNDARY_BIT = 2 ** 32;
// One GiB, so the boundary lies in the middle and the end is far past it.
const LENGTH = 2 ** 30;

// A Uint8Array of one GiB that stores only the listed bytes, so a read past 2^32 bits needs no half gigabyte of memory.
// Reading any other index throws, which proves the reader touches no byte it should not.
const sparseBytes = (bytes: ReadonlyMap<number, number>): Uint8Array =>
  new Proxy(new Uint8Array(0), {
    get(_target, property): number | undefined {
      if (property === 'length') {
        return LENGTH;
      }
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        const index = Number(property);
        if (index >= LENGTH) {
          return undefined;
        }
        const byte = bytes.get(index);
        if (byte === undefined) {
          throw new Error(`unexpected read of byte ${String(index)}`);
        }
        return byte;
      }
      throw new Error('unexpected property access');
    },
  });

// Bytes around the boundary and at the offsets a 32-bit shift wraps them to (0 to 3), which hold other values.
const around = (): Uint8Array =>
  sparseBytes(
    new Map([
      [0, 0xff],
      [1, 0xff],
      [2, 0xff],
      [3, 0xff],
      [BOUNDARY_BYTE - 2, 0x81],
      [BOUNDARY_BYTE - 1, 0xb4],
      [BOUNDARY_BYTE, 0x5a],
      [BOUNDARY_BYTE + 1, 0xc3],
      [BOUNDARY_BYTE + 2, 0x3d],
      [BOUNDARY_BYTE + 3, 0x6e],
      [LENGTH - 1, 0x9c],
    ]),
  );

describe('BitReader past 2^32 bits', () => {
  it('reads the bytes at the true offset on both sides of the boundary', () => {
    const reader = new BitReader(around());
    reader.skipBits(BOUNDARY_BIT - 16);
    expect(reader.bitPosition).toBe(BOUNDARY_BIT - 16);
    expect(reader.readBits(16)).toBe(0xb4_81);
    expect(reader.bitPosition).toBe(BOUNDARY_BIT);
    expect(reader.readBits(8)).toBe(0x5a);
    expect(reader.readBits(8)).toBe(0xc3);
    expect(reader.bitPosition).toBe(BOUNDARY_BIT + 16);
  });

  it('reads a value that straddles the boundary', () => {
    const reader = new BitReader(around());
    reader.skipBits(BOUNDARY_BIT - 4);
    // The high nibble of 0xb4 then the low nibble of 0x5a.
    expect(reader.readBits(8)).toBe(0xab);
    expect(reader.bitPosition).toBe(BOUNDARY_BIT + 4);
    // The high nibble of 0x5a then the whole of 0xc3.
    expect(reader.readBits(12)).toBe(0xc_35);
  });

  it('peeks three bytes at a bit offset past the boundary without moving', () => {
    const reader = new BitReader(around());
    reader.skipBits(BOUNDARY_BIT + 3);
    // 0x3dc35a shifted right by three bits, cut to sixteen.
    expect(reader.peekBits(16)).toBe(0xb8_6b);
    expect(reader.peekBits(16)).toBe(0xb8_6b);
    expect(reader.bitPosition).toBe(BOUNDARY_BIT + 3);
  });

  it('aligns to the next byte on both sides of the boundary', () => {
    const reader = new BitReader(around());
    reader.skipBits(BOUNDARY_BIT - 3);
    reader.alignByte();
    expect(reader.bitPosition).toBe(BOUNDARY_BIT);
    expect(reader.readBits(8)).toBe(0x5a);
    reader.skipBits(5);
    reader.alignByte();
    expect(reader.bitPosition).toBe(BOUNDARY_BIT + 16);
    expect(reader.readBits(8)).toBe(0x3d);
    reader.alignByte();
    expect(reader.bitPosition).toBe(BOUNDARY_BIT + 24);
  });

  it('counts the bits left from the true length', () => {
    const reader = new BitReader(around());
    expect(reader.availableBits).toBe(LENGTH * 8);
    reader.skipBits(BOUNDARY_BIT + 5);
    expect(reader.availableBits).toBe(LENGTH * 8 - BOUNDARY_BIT - 5);
  });

  it('skips more than 32 bits in one step and reads the last byte', () => {
    const reader = new BitReader(around());
    reader.skipBits(LENGTH * 8 - 8);
    expect(reader.bitPosition).toBe(LENGTH * 8 - 8);
    expect(reader.readBits(8)).toBe(0x9c);
    expect(reader.availableBits).toBe(0);
  });

  it('reports a truncated stream at the byte offset past the boundary', () => {
    const reader = new BitReader(around());
    reader.skipBits(LENGTH * 8 - 3);
    expect(() => {
      reader.readBits(4);
    }).toThrow(ParseError);
    expect(() => {
      reader.readBits(4);
    }).toThrow(expect.objectContaining({ offset: LENGTH }));
    expect(() => {
      reader.skipBits(4);
    }).toThrow(ParseError);
    expect(() => {
      reader.skipBits(4);
    }).toThrow(expect.objectContaining({ offset: LENGTH }));
    expect(reader.bitPosition).toBe(LENGTH * 8 - 3);
    expect(reader.readBits(3)).toBe(0b100);
  });
});

describe('BitReader on a small array', () => {
  it('reads bits least significant first across bytes', () => {
    const reader = new BitReader(new Uint8Array([0b1011_0100, 0b0110_1001, 0b1100_0011]));
    expect(reader.readBits(3)).toBe(0b100);
    expect(reader.readBits(7)).toBe(0b11_0110);
    expect(reader.bitPosition).toBe(10);
    reader.alignByte();
    expect(reader.bitPosition).toBe(16);
    expect(reader.readBits(8)).toBe(0b1100_0011);
    expect(reader.availableBits).toBe(0);
  });

  it('peeks zeros past the end and refuses to read them', () => {
    const reader = new BitReader(new Uint8Array([0xff]));
    reader.skipBits(4);
    expect(reader.peekBits(8)).toBe(0x0f);
    expect(() => reader.readBits(8)).toThrow(ParseError);
    expect(() => reader.readBits(8)).toThrow(expect.objectContaining({ offset: 1 }));
  });
});

it.each([3, 4, 5])('reads across a span cut at byte %i near a bit buffer refill', cut => {
  const padded = Uint8Array.of(0, 0x37, 0xc4, 0x5b, 0x8a, 0x19, 0xe3, 0x45, 0x72, 0);
  const bytes = padded.subarray(1, 9);
  const cursor = new SpanCursor({ byteLength: bytes.length, spans: [bytes.subarray(0, cut), bytes.subarray(cut)] });
  const reader = new SpanBitReader(cursor);
  expect([reader.readBits(16), cursor.position]).toStrictEqual([0xc4_37, cut]);
  expect([reader.readBits(16), reader.bitPosition, cursor.position]).toStrictEqual([0x8a_5b, 32, cut]);
  expect([reader.peekBits(16), reader.bitPosition]).toStrictEqual([0xe3_19, 32]);
  expect([reader.readBits(16), reader.readBits(16), reader.availableBits]).toStrictEqual([0xe3_19, 0x72_45, 0]);
});
