import { InvalidArgumentError, UnsupportedFeatureError } from '@pdfwright/core';
import * as fc from 'fast-check';
import { decompress } from 'fzstd';
import { describe, expect, it } from 'vitest';

import { comparison } from '../../../core/src/testing/byteComparison.ts';

import { encodeRawFrame, encodeZstandardFrame, normalizeZstandardFrame } from './frame.ts';

const samples = (length: number): Uint8Array => {
  const output = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    output[index] = (index * 37 + Math.floor(index / 127)) % 256;
  }
  return output;
};

/** Bytes below `alphabet` from a linear congruential generator, so small alphabets repeat and 256 does not. */
const seeded = (length: number, seed: number, alphabet: number): Uint8Array => {
  const output = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output[index] = (state >>> 24) % alphabet;
  }
  return output;
};

const MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;
const EMPTY_LAST_RAW_BLOCK = [1, 0, 0] as const;
const littleEndian = (value: bigint, size: number): Array<number> => Array.from({ length: size }, (_, index) => Number((value >> BigInt(index * 8)) & 255n));
const blockHeader = (frame: Uint8Array, position: number) => {
  // RFC 8878, 3.1.1.2: Last_Block is bit 0, Block_Type bits 1-2 and Block_Size the remaining 21 bits.
  const header = (frame[position] ?? 0) | ((frame[position + 1] ?? 0) << 8) | ((frame[position + 2] ?? 0) << 16);
  return { last: (header & 1) === 1, type: (header >> 1) & 3, size: header >>> 3 };
};

/** The Block_Type of each block, walked from the six-byte header the encoder writes. */
const blockTypes = (frame: Uint8Array): Array<number> => {
  const types: Array<number> = [];
  let position = 6;
  let last = false;
  while (!last) {
    const header = blockHeader(frame, position);
    types.push(header.type);
    position += 3 + header.size;
    last = header.last;
  }
  return types;
};

const sha256 = async (bytes: Uint8Array): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))).toHex();

const concatenated = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  parts.reduce((offset, part) => {
    output.set(part, offset);
    return offset + part.length;
  }, 0);
  return output;
};

/** Sixteen symbols, where about three bytes in ten copy one of the 40 bytes before them. */
const nearCopies = (length: number, seed: number): Uint8Array => {
  const output = seeded(length, seed, 16);
  const choices = seeded(length, seed + 1, 256);
  for (let index = 40; index < length; index++) {
    const choice = choices[index] ?? 0;
    if (choice < 77) {
      output[index] = output[index - 1 - (choice % 40)] ?? 0;
    }
  }
  return output;
};

/** Random runs of 17 to 70,000 bytes, and copies of them up to 140,000 bytes long. */
const longRuns = (): Uint8Array => {
  const random = seeded(70_000, 7, 256);
  return concatenated([random, random.subarray(0, 60_000), seeded(3000, 8, 256), random, random, seeded(17, 9, 256), random.subarray(5, 40_005)]);
};

/**
 * Zero filler with 48-byte tokens. Each token reappears whole 1,100,000 to 2,097,152 bytes later.
 * A copy of its first six bytes 5,000 bytes after it is the newest entry for its hash, so the search reaches the first copy only through a chain link.
 */
const farRepeats = (): Uint8Array => {
  const distances = [...Array.from({ length: 20 }, (_, index) => 1_100_000 + index * 52_000), 2_097_151, 2_097_152];
  const input = new Uint8Array(1000 + distances.length * 10_000 + 2_097_152 + 1000);
  for (const [index, distance] of distances.entries()) {
    const token = seeded(48, index + 1, 255).map(byte => byte + 1);
    const start = 1000 + index * 10_000;
    input.set(token, start);
    input.set(token.subarray(0, 6), start + 5000);
    input.set(token, start + distance);
  }
  return input;
};

describe('raw Zstandard frames', () => {
  it('rejects a frame with any one magic byte changed', () => {
    // RFC 8878, 3.1.1: all four bytes identify an ordinary Zstandard frame.
    for (const [index, byte] of MAGIC.entries()) {
      const frame = Uint8Array.from([...MAGIC, 0, 0x58, ...EMPTY_LAST_RAW_BLOCK]);
      frame[index] = byte ^ 1;
      const normalize = () => normalizeZstandardFrame(frame);
      expect(normalize).toThrow(UnsupportedFeatureError);
      expect(normalize).toThrow(expect.objectContaining({ code: 'unsupported-feature' }));
    }
  });

  it('uses a raw block when compression ties its size and compresses when smaller', () => {
    // RFC 8878, 3.1.1.2: the raw block header gives its byte count and final-block bit.
    const tied = new Uint8Array(7).fill(65);
    expect(encodeZstandardFrame(tied)).toStrictEqual(Uint8Array.from([...MAGIC, 0, 0x58, 57, 0, 0, ...tied]));
    const smaller = new Uint8Array(8).fill(65);
    const frame = encodeZstandardFrame(smaller);
    expect(blockHeader(frame, 6)).toStrictEqual({ last: true, type: 2, size: 7 });
    expect(decompress(frame)).toStrictEqual(smaller);
  });

  it('writes the observed frame header and one empty final block', () => {
    expect(encodeRawFrame(new Uint8Array())).toStrictEqual(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0x58, 1, 0, 0]));
  });

  it('splits input at 128 KiB and marks only the final block', () => {
    const frame = encodeRawFrame(samples(131_073));
    expect(frame.slice(6, 9)).toStrictEqual(new Uint8Array([0, 0, 16]));
    expect(frame.slice(131_081, 131_084)).toStrictEqual(new Uint8Array([9, 0, 0]));
  });

  it('round-trips boundary and large inputs through an independent decoder', () => {
    for (const length of [0, 1, 127, 131_071, 131_072, 131_073, 270_000]) {
      const input = samples(length);
      expect(comparison(decompress(encodeRawFrame(input)), input)).toStrictEqual([input.byteLength, -1]);
    }
  });

  it('removes a single-segment content size and checksum', () => {
    const blocks = encodeRawFrame(new Uint8Array([1, 2, 3, 4, 5])).slice(6);
    const caller = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x24, 5, ...blocks, 7, 8, 9, 10]);
    const normalized = normalizeZstandardFrame(caller);
    expect(normalized.slice(0, 6)).toStrictEqual(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0x58]));
    expect(decompress(normalized)).toStrictEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });

  it('keeps a larger single-segment window when needed', () => {
    const input = samples(2_097_153);
    const blocks = encodeRawFrame(input).slice(6);
    const caller = new Uint8Array(9 + blocks.length);
    caller.set([0x28, 0xb5, 0x2f, 0xfd, 0xa0, 1, 0, 32, 0]);
    caller.set(blocks, 9);
    const normalized = normalizeZstandardFrame(caller);
    expect(normalized[5]).toBe(0x59);
    const decoded = decompress(normalized);
    expect(decoded).toHaveLength(input.length);
    expect(decoded[0]).toBe(input[0]);
    expect(decoded[2_097_152]).toBe(input[2_097_152]);
  });

  it('walks an RLE block by its one-byte body before removing a checksum', () => {
    const caller = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 4, 0x58, 0x43, 6, 0, 17, 0, 0, 0, 0]);
    const normalized = normalizeZstandardFrame(caller);
    expect(decompress(normalized)).toStrictEqual(new Uint8Array(200).fill(17));
  });

  it('rejects dictionary IDs, skippable frames and trailing bytes', () => {
    const skippable = new Uint8Array([0x50, 0x2a, 0x4d, 0x18]);
    const dictionary = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 0x58, 0]);
    const frame = encodeRawFrame(new Uint8Array([1]));
    const trailing = new Uint8Array([...frame, 0]);
    expect(() => normalizeZstandardFrame(skippable)).toThrow('ordinary Zstandard frame');
    expect(() => normalizeZstandardFrame(dictionary)).toThrow('dictionaries are unsupported');
    expect(() => normalizeZstandardFrame(trailing)).toThrow('trailing or missing bytes');
  });

  it('compresses repeated native text and preserves random bytes', () => {
    const repeated = new TextEncoder().encode('0 1 0 0 0 Xy\r'.repeat(5000));
    const compressed = encodeZstandardFrame(repeated);
    expect(compressed.length).toBeLessThan(repeated.length / 4);
    expect(comparison(decompress(compressed), repeated)).toStrictEqual([repeated.byteLength, -1]);
    expect(encodeZstandardFrame(repeated)).toStrictEqual(compressed);
    const random = samples(30_000);
    expect(decompress(encodeZstandardFrame(random))).toStrictEqual(random);
  });

  // RFC 8878, 3.1.1.1.1 and 3.1.1.2: header bits 3 and 4 are reserved, Block_Type 3 is reserved, and Block_Size never exceeds 128 KiB.
  it.each([
    { name: 'reserved bit 3', frame: [...MAGIC, 0x08, 0x58, ...EMPTY_LAST_RAW_BLOCK], message: /reserved header bits/u },
    { name: 'reserved bit 4', frame: [...MAGIC, 0x10, 0x58, ...EMPTY_LAST_RAW_BLOCK], message: /reserved header bits/u },
    { name: 'a three-byte input', frame: [0x28, 0xb5, 0x2f], message: /truncated Zstandard frame/u },
    { name: 'a missing window descriptor', frame: [...MAGIC, 0], message: /truncated Zstandard frame/u },
    { name: 'a block body past the end', frame: [...MAGIC, 0, 0x58, (5 << 3) | 1, 0, 0, 1, 2], message: /truncated Zstandard block/u },
    { name: 'a missing final block', frame: [...MAGIC, 0, 0x58, 1 << 3, 0, 0, 9], message: /truncated Zstandard frame/u },
    { name: 'block type 3', frame: [...MAGIC, 0, 0x58, (3 << 1) | 1, 0, 0], message: /invalid Zstandard block/u },
    { name: 'a 131,073-byte block', frame: [...MAGIC, 0, 0x58, ...littleEndian((131_073n << 3n) | 1n, 3)], message: /invalid Zstandard block/u },
    { name: 'a missing checksum', frame: [...MAGIC, 4, 0x58, (1 << 3) | 1, 0, 0, 9], message: /trailing or missing bytes/u },
    { name: 'a three-byte checksum', frame: [...MAGIC, 4, 0x58, (1 << 3) | 1, 0, 0, 9, 1, 2, 3], message: /trailing or missing bytes/u },
  ])('rejects $name with InvalidArgumentError', ({ frame, message }) => {
    const normalize = () => normalizeZstandardFrame(new Uint8Array(frame));
    expect(normalize).toThrow(InvalidArgumentError);
    expect(normalize).toThrow(message);
  });

  it('accepts a 131,072-byte block', () => {
    const frame = encodeRawFrame(samples(131_072));
    expect(comparison(normalizeZstandardFrame(frame), frame)).toStrictEqual([frame.byteLength, -1]);
  });

  // RFC 8878, 3.1.1.1.1: Frame_Content_Size_Flag selects a 0-, 2-, 4- or 8-byte field, and a single-segment frame with flag 0 has a 1-byte field.
  // RFC 8878, 3.1.1.1.4: the 2-byte form stores the size minus 256.
  it.each([
    { name: 'single-segment, 1-byte size', descriptor: 0x20, window: [], size: [200], length: 200 },
    { name: 'single-segment, 2-byte size', descriptor: 0x60, window: [], size: littleEndian(300n - 256n, 2), length: 300 },
    { name: 'single-segment, 4-byte size', descriptor: 0xa0, window: [], size: littleEndian(300n, 4), length: 300 },
    { name: 'single-segment, 8-byte size', descriptor: 0xe0, window: [], size: littleEndian(300n, 8), length: 300 },
    { name: 'windowed, no size', descriptor: 0x00, window: [0x40], size: [], length: 300 },
    { name: 'windowed, 2-byte size', descriptor: 0x40, window: [0x40], size: littleEndian(300n - 256n, 2), length: 300 },
    { name: 'windowed, 4-byte size', descriptor: 0x80, window: [0x40], size: littleEndian(300n, 4), length: 300 },
    { name: 'windowed, 8-byte size and checksum', descriptor: 0xc4, window: [0x40], size: littleEndian(300n, 8), length: 300 },
  ])('removes the $name header fields', ({ descriptor, window, size, length }) => {
    const input = samples(length);
    const blocks = encodeZstandardFrame(input).slice(6);
    const checksum = (descriptor & 4) === 0 ? [] : [1, 2, 3, 4];
    const normalized = normalizeZstandardFrame(new Uint8Array([...MAGIC, descriptor, ...window, ...size, ...blocks, ...checksum]));
    expect(normalized).toStrictEqual(new Uint8Array([...MAGIC, 0, 0x58, ...blocks]));
    expect(decompress(normalized)).toStrictEqual(input);
  });

  // RFC 8878, 3.1.1.1.2: Window_Size = 2 ** (10 + Exponent) * (1 + Mantissa / 8), and a single-segment window is the content size.
  it.each([
    { name: 'window 0x50', header: [0x00, 0x50], descriptor: 0x58 },
    { name: 'window 0x58', header: [0x00, 0x58], descriptor: 0x58 },
    { name: 'window 0x59', header: [0x00, 0x59], descriptor: 0x59 },
    { name: 'window 0x60', header: [0x00, 0x60], descriptor: 0x60 },
    { name: 'content size 2,097,152', header: [0xa0, ...littleEndian(2_097_152n, 4)], descriptor: 0x58 },
    { name: 'content size 2,097,153', header: [0xa0, ...littleEndian(2_097_153n, 4)], descriptor: 0x59 },
    { name: 'content size 2 ** 32', header: [0xe0, ...littleEndian(2n ** 32n, 8)], descriptor: 0xb0 },
    { name: 'content size 2 ** 32 + 1', header: [0xe0, ...littleEndian(2n ** 32n + 1n, 8)], descriptor: 0xb1 },
    { name: 'content size 15 * 2 ** 38', header: [0xe0, ...littleEndian(15n * 2n ** 38n, 8)], descriptor: 0xff },
  ])('writes window descriptor $descriptor for $name', ({ header, descriptor }) => {
    const normalized = normalizeZstandardFrame(new Uint8Array([...MAGIC, ...header, ...EMPTY_LAST_RAW_BLOCK]));
    expect(normalized).toStrictEqual(new Uint8Array([...MAGIC, 0, descriptor, ...EMPTY_LAST_RAW_BLOCK]));
  });

  it('rejects a single-segment content size beyond window descriptor 255', () => {
    const frame = new Uint8Array([...MAGIC, 0xe0, ...littleEndian(15n * 2n ** 38n + 1n, 8), ...EMPTY_LAST_RAW_BLOCK]);
    expect(() => normalizeZstandardFrame(frame)).toThrow(InvalidArgumentError);
    expect(() => normalizeZstandardFrame(frame)).toThrow(/beyond the RFC descriptor range/u);
  });

  it.each([131_072, 131_073, 262_145])('round-trips %d repetitive bytes through the compressed encoder, deterministically', length => {
    const input = seeded(length, 20_261_128, 4);
    const compressed = encodeZstandardFrame(input);
    expect(comparison(decompress(compressed), input)).toStrictEqual([input.byteLength, -1]);
    expect(comparison(encodeZstandardFrame(input), compressed)).toStrictEqual([compressed.byteLength, -1]);
  });

  it('writes a raw block for incompressible input and a compressed block for repetitive input', () => {
    const input = new Uint8Array(131_072 + 131_072);
    input.set(seeded(131_072, 987_654_321, 256));
    input.set(new TextEncoder().encode('0 1 0 0 0 Xy\r'.repeat(10_083)).subarray(0, 131_072), 131_072);
    const frame = encodeZstandardFrame(input);
    const first = blockHeader(frame, 6);
    const second = blockHeader(frame, 9 + first.size);
    // RFC 8878, 3.1.1.2.2: Block_Type 0 is Raw_Block and 2 is Compressed_Block.
    expect(first).toStrictEqual({ last: false, type: 0, size: 131_072 });
    expect(second).toMatchObject({ last: true, type: 2 });
    expect(second.size).toBeLessThan(131_072 / 4);
    expect(frame).toHaveLength(9 + first.size + 3 + second.size);
    expect(comparison(decompress(frame), input)).toStrictEqual([input.byteLength, -1]);
  });

  // Recorded at Illustrator OUTPUT_REVISION 1: a different frame for the same input changes written PDF bytes.
  it.each([
    {
      name: 'short matches over four symbols',
      input: () => seeded(262_145, 20_261_128, 4),
      types: [2, 2, 0],
      size: 127_542,
      hash: '60c86b913643147e47b878175a97b1b0ca808b69f5ff58d085e5ca0d2cf5acf2',
    },
    {
      name: 'copies 1 to 40 bytes back over sixteen symbols',
      input: () => nearCopies(300_000, 5),
      types: [2, 2, 2],
      size: 252_536,
      hash: 'a0c1809656f7a22ad21f9570bcf621680092d2cd25f74cf3f9151f9f13c46658',
    },
    {
      name: 'long literal runs and long matches',
      input: longRuns,
      types: [2, 2, 2],
      size: 73_072,
      hash: '66ed1a02b1d1d665041854025aa3aec8f8ffac4380eb476c17319a402c2888e5',
    },
    {
      name: 'repeats up to 2,097,152 bytes back',
      input: farRepeats,
      types: Array.from({ length: 18 }, () => 2),
      size: 1860,
      hash: 'ca1045c7303dd69c8e65b34136335c2d05a263752154839510adbfe60ab510e1',
    },
  ])('writes the recorded frame for $name', async ({ input, types, size, hash }) => {
    const content = input();
    const frame = encodeZstandardFrame(content);
    expect(comparison(decompress(frame), content)).toStrictEqual([content.byteLength, -1]);
    expect({ types: blockTypes(frame), size: frame.length, hash: await sha256(frame) }).toStrictEqual({ types, size, hash });
  });
});

describe('properties', () => {
  // Lengths stay inside one block, whose boundaries the tests above cover, and small alphabets make the match finder emit sequences.
  const content = fc
    .tuple(fc.integer({ min: 0, max: 1024 }), fc.integer(), fc.constantFrom(2, 4, 16, 256))
    .map(([size, seed, alphabet]) => seeded(size, seed, alphabet));

  it('decodes what both encoders write, deterministically', async () => {
    await fc.assert(
      fc.property(content, input => {
        const compressed = encodeZstandardFrame(input);
        expect(comparison(decompress(compressed), input)).toStrictEqual([input.byteLength, -1]);
        expect(comparison(encodeZstandardFrame(input), compressed)).toStrictEqual([compressed.byteLength, -1]);
        expect(comparison(decompress(encodeRawFrame(input)), input)).toStrictEqual([input.byteLength, -1]);
      }),
    );
  });

  // RFC 8878, 3.1.1.1.1: every combination of single-segment, content-size and checksum fields that can describe the content.
  const callerFrame = fc
    .record({
      input: fc.tuple(fc.integer({ min: 0, max: 1024 }), fc.integer(), fc.constantFrom(4, 256)).map(([size, seed, alphabet]) => seeded(size, seed, alphabet)),
      singleSegment: fc.boolean(),
      sizeFlag: fc.integer({ min: 0, max: 3 }),
      checksum: fc.boolean(),
      window: fc.integer({ min: 0, max: 0x70 }),
      compressed: fc.boolean(),
    })
    .filter(({ input, singleSegment, sizeFlag }) => {
      if (sizeFlag === 0) {
        return !singleSegment || input.length < 256;
      }
      if (sizeFlag === 1) {
        return input.length >= 256 && input.length < 65_792;
      }
      return true;
    });

  it('normalizes a caller frame to the fixed header without changing its content', async () => {
    await fc.assert(
      fc.property(callerFrame, ({ input, singleSegment, sizeFlag, checksum, window, compressed }) => {
        const blocks = (compressed ? encodeZstandardFrame(input) : encodeRawFrame(input)).slice(6);
        const fieldSize = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 2 ** sizeFlag;
        const storedSize = BigInt(input.length) - (fieldSize === 2 ? 256n : 0n);
        const descriptor = (sizeFlag << 6) | (singleSegment ? 0x20 : 0) | (checksum ? 4 : 0);
        const frame = new Uint8Array([
          ...MAGIC,
          descriptor,
          ...(singleSegment ? [] : [window]),
          ...littleEndian(storedSize, fieldSize),
          ...blocks,
          ...(checksum ? [5, 6, 7, 8] : []),
        ]);
        const normalized = normalizeZstandardFrame(frame);
        const expected = new Uint8Array([...MAGIC, 0, singleSegment ? 0x58 : Math.max(0x58, window), ...blocks]);
        expect(comparison(normalized, expected)).toStrictEqual([expected.byteLength, -1]);
        expect(comparison(decompress(normalized), input)).toStrictEqual([input.byteLength, -1]);
        expect(comparison(normalizeZstandardFrame(normalized), normalized)).toStrictEqual([normalized.byteLength, -1]);
      }),
    );
  });
});
