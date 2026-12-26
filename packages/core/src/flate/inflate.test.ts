import type { StreamBytes } from '../object/publicObject.ts';
import type { FlateWarning } from './inflate.ts';
import type { Run } from './testing/dynamicBlockFixture.ts';

import * as fc from 'fast-check';
import { zlibSync as compressFflate, unzlibSync as inflateFflate } from 'fflate';
import { deflate, inflate as inflatePako, Z_DEFAULT_STRATEGY, Z_FILTERED, Z_FIXED, Z_HUFFMAN_ONLY, Z_RLE } from 'pako';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { comparison } from '../testing/byteComparison.ts';
import { atCuts, atEveryCut, cutPositions, outcome as decodeOutcome } from '../testing/streamCuts.ts';

import { BitWriter } from './bitWriter.ts';
import { deflateZlib } from './deflate.ts';
import { decodeChunks, InflateOutput, inflateChunks, inflateRaw, inflateStreamChunks, inflateStreamInto, inflateZlib, inflateZlibInto } from './inflate.ts';
import { dynamicBlock, lengths, zlib } from './testing/dynamicBlockFixture.ts';
import { concat, foxText, largeData, randomData, seededInput } from './testing/testData.ts';

const dataSet = (): Array<Uint8Array> => [new Uint8Array(), new Uint8Array([123]), foxText(), randomData()];

it('refuses borrowed compressed input detached after a chunk is yielded', () => {
  const payload = Uint8Array.of(17, 29, 43);
  const compressed = deflateZlib(payload).slice();
  const chunks = inflateChunks(compressed, { copyInput: false });
  expect(chunks.next()).toStrictEqual({ done: false, value: payload });
  compressed.buffer.transfer();
  let failure: unknown;
  try {
    chunks.next();
  } catch (error: unknown) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(InvalidArgumentError);
  expect(failure).toMatchObject({ reason: 'detached-input' });
});

it('copies from a distance of 32768 bytes and refuses 32769', () => {
  const bytes = Uint8Array.from({ length: 32_769 }, (_, index) => (index * 37 + 11) % 256);
  const output = new InflateOutput(bytes.length + 3, undefined);
  output.append(bytes);
  output.copy(32_768, 3, 7);
  const expected = Uint8Array.of(...bytes, 48, 85, 122);
  expect(output.toUint8Array()).toStrictEqual(expected);
  const over = () => {
    output.copy(32_769, 1, 7);
  };
  expect(over).toThrow(ParseError);
  expect(over).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 7 }));
  expect(output.toUint8Array()).toStrictEqual(expected);
});

// RFC 1951, 3.1.1: Huffman codes are packed starting with their most-significant bit.
const writeCode = (writer: BitWriter, code: number, length: number): void => {
  for (let bit = length - 1; bit >= 0; bit--) {
    writer.writeBits((code >>> bit) & 1, 1);
  }
};

type Write = (writer: BitWriter) => void;

// RFC 1951, 3.2.6: the fixed literal/length codes are 00110000 plus the symbol for 0-143, 110010000 plus symbol - 144 for 144-255, seven bits of symbol - 256 for 256-279 and 11000000 plus symbol - 280 for 280-287.
const fixedSymbol =
  (symbol: number): Write =>
  writer => {
    if (symbol < 144) {
      writeCode(writer, 0b0011_0000 + symbol, 8);
    } else if (symbol < 256) {
      writeCode(writer, 0b1_1001_0000 + symbol - 144, 9);
    } else if (symbol < 280) {
      writeCode(writer, symbol - 256, 7);
    } else {
      writeCode(writer, 0b1100_0000 + symbol - 280, 8);
    }
  };

// RFC 1951, 3.2.6: fixed distance codes are the five-bit symbol.
const fixedDistance =
  (symbol: number): Write =>
  writer => {
    writeCode(writer, symbol, 5);
  };

/** One final fixed-code block (BFINAL 1, BTYPE 01) holding the given codes. */
const fixedBlock = (...codes: Array<Write>): Uint8Array => {
  const writer = new BitWriter();
  writer.writeBits(1, 1);
  writer.writeBits(1, 2);
  for (const code of codes) {
    code(writer);
  }
  return writer.finish();
};

const chunked = (data: Uint8Array): Uint8Array => concat([...inflateChunks(data)]);

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

// Literals that no two neighbours share, so that a byte written twice, dropped or written out of place changes the output.
const literals = (count: number): Uint8Array => Uint8Array.from({ length: count }, (_, index) => (index * 37 + 11) % 256);
const literalStream = (bytes: Uint8Array): Uint8Array => {
  const writer = new BitWriter();
  writer.writeBits(1, 1);
  writer.writeBits(1, 2);
  for (const byte of [...bytes, 256]) {
    fixedSymbol(byte)(writer);
  }
  return zlib(writer.finish(), bytes);
};

describe('inflate output', () => {
  it.each([
    ['abc', 3, 3, 'abcabc'],
    ['abcd', 4, 3, 'abcdabc'],
    ['abc', 2, 3, 'abcbcb'],
    ['abc', 1, 4, 'abccccc'],
    // Past 32 bytes a copy is written in bulk: one copy without overlap, a fill for distance 1, and runs that double for distances 2 and 3.
    ['abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN', 40, 33, `abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNabcdefghijklmnopqrstuvwxyzABCDEFG`],
    ['abc', 1, 40, `abc${'c'.repeat(40)}`],
    ['abc', 2, 33, `abc${'bc'.repeat(16)}b`],
    ['abcd', 3, 100, `abcd${'bcd'.repeat(33)}b`],
  ])('copies a back-reference into %s at distance %i for %i bytes as %s', (start, distance, length, expected) => {
    const output = new InflateOutput(1000, undefined);
    output.append(new TextEncoder().encode(start));
    output.copy(distance, length, 0);
    expect(latin1(output.toUint8Array())).toBe(expected);
  });

  // A back-reference that takes the output to 2^50 bytes, a power of two the buffer doubles to from 256, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
  it('throws ResourceLimitError allocation-failed with the bytes of the buffer it could not grow to', () => {
    const output = new InflateOutput(2 ** 52, undefined);
    output.push(0x61);
    const copy = () => {
      output.copy(1, 2 ** 50 - 1, 0);
    };
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
    expect(output.length).toBe(1);
  });

  it('keeps the prefix and the exact error offset when a match reaches before the start of the output', () => {
    // Three literals and a three-byte match at distance three, followed by a match at distance seven with plenty of input left.
    const raw = fixedBlock(fixedSymbol(17), fixedSymbol(43), fixedSymbol(97), fixedSymbol(257), fixedDistance(2), fixedSymbol(257), fixedDistance(5));
    const input = zlib(concat([raw, new Uint8Array(12)]));
    const output = new InflateOutput(100, undefined);
    expect(decodeOutcome(() => inflateZlibInto(input, output))).toStrictEqual({ type: ParseError, reason: 'stream-data', offset: 7 });
    expect(output.toUint8Array()).toStrictEqual(Uint8Array.of(17, 43, 97, 17, 43, 97));
  });

  it('runs the stop checks once the literals written reach each further 65,536 bytes, before the byte that reaches it is written', () => {
    const bytes = literals(200_000);
    const seen: Array<number> = [];
    let output: InflateOutput | undefined;
    const meter = processedBytesBudget(1_000_000, [], 'maxProcessedBytes', [() => seen.push(output?.length ?? -1)]);
    output = new InflateOutput(bytes.length, meter);
    expect(inflateZlibInto(literalStream(bytes), output).data).toStrictEqual(bytes);
    expect(seen).toStrictEqual([65_535, 131_071, 196_607]);
  });

  it('writes a metered back-reference that crosses the 65,536-byte stop point while the buffer holds exactly that many bytes', () => {
    const output = new InflateOutput(1_000_000, processedBytesBudget(1_000_000));
    const literalBytes = Array.from({ length: 65_530 }, (_, index) => index % 251);
    for (const byte of literalBytes) {
      output.push(byte);
    }
    output.copy(3, 10, 0);
    const written = output.toUint8Array();
    expect([written.length, output.length, [...written.subarray(65_520)]]).toStrictEqual([
      65_540,
      65_540,
      [...literalBytes.slice(65_520), ...Array.from({ length: 10 }, (_, index) => literalBytes[65_527 + (index % 3)])],
    ]);
  });

  it.each([0, 1, 255, 256, 257, 299, 300])('writes the literals that fit a meter with %i bytes left and refuses the next', remaining => {
    const bytes = literals(300);
    const meter = processedBytesBudget(remaining);
    const output = new InflateOutput(bytes.length, meter);
    const result = decodeOutcome(() => inflateZlibInto(literalStream(bytes), output).data);
    expect([result, output.toUint8Array(), meter.used]).toStrictEqual(
      remaining < bytes.length
        ? [{ type: ResourceLimitError, reason: 'max-processed-bytes' }, bytes.slice(0, remaining), remaining + 1]
        : [{ value: bytes }, bytes, 0],
    );
  });

  it.each([0, 1, 255, 256, 257, 299, 300])('writes the literals that fit an output limit of %i bytes and refuses the next', limit => {
    const bytes = literals(300);
    const output = new InflateOutput(limit, undefined);
    const result = decodeOutcome(() => inflateZlibInto(literalStream(bytes), output).data);
    expect([result, output.toUint8Array()]).toStrictEqual([
      limit < bytes.length ? { type: ResourceLimitError, reason: 'max-output-bytes' } : { value: bytes },
      bytes.slice(0, limit),
    ]);
  });

  it('refuses the literal past the room a settle leaves after other work charges the meter', () => {
    const bytes = literals(300);
    const meter = processedBytesBudget(500);
    const output = new InflateOutput(1000, meter);
    for (const byte of bytes.subarray(0, 100)) {
      output.push(byte);
    }
    meter.charge(300);
    output.settle();
    const result = decodeOutcome(() => {
      for (const byte of bytes.subarray(100)) {
        output.push(byte);
      }
    });
    expect([result, output.toUint8Array(), output.uncharged, meter.used]).toStrictEqual([
      { type: ResourceLimitError, reason: 'max-processed-bytes' },
      bytes.slice(0, 200),
      0,
      501,
    ]);
  });

  describe('properties', () => {
    type Step =
      | { readonly kind: 'push'; readonly byte: number }
      | { readonly kind: 'append'; readonly bytes: Uint8Array }
      | {
          readonly kind: 'copy';
          readonly reach: number;
          readonly length: { readonly from: 'distance'; readonly delta: number } | { readonly from: 'free'; readonly count: number };
        };

    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.integer({ min: 0, max: 255 }).map(byte => ({ kind: 'push', byte }) as const),
      fc.uint8Array({ maxLength: 600, size: 'medium' }).map(bytes => ({ kind: 'append', bytes }) as const),
      // The distance is drawn onto the last 300 bytes written, and the length either around the distance, where a copy starts or stops overlapping, or freely.
      fc
        .record({
          reach: fc.nat(),
          length: fc.oneof(
            fc.integer({ min: -1, max: 1 }).map(delta => ({ from: 'distance', delta }) as const),
            fc.integer({ min: 1, max: 258 }).map(count => ({ from: 'free', count }) as const),
          ),
        })
        .map(({ reach, length }) => ({ kind: 'copy', reach, length }) as const),
    );

    it('holds the same bytes as a plain array model after every literal, stored run and back-reference', async () => {
      await fc.assert(
        fc.property(fc.array(step, { maxLength: 60, size: 'medium' }), steps => {
          const output = new InflateOutput(Number.MAX_SAFE_INTEGER, undefined);
          const model: Array<number> = [];
          const states: Array<{ readonly written: Uint8Array; readonly expected: Uint8Array }> = [];
          for (const next of steps) {
            if (next.kind === 'push') {
              output.push(next.byte);
              model.push(next.byte);
            } else if (next.kind === 'append') {
              output.append(next.bytes);
              model.push(...next.bytes);
            } else if (model.length > 0) {
              // A back-reference may only reach bytes already written.
              const distance = 1 + (next.reach % Math.min(model.length, 300));
              const length = next.length.from === 'distance' ? Math.max(1, distance + next.length.delta) : next.length.count;
              output.copy(distance, length, 0);
              const source = model.length - distance;
              for (let index = 0; index < length; index++) {
                model.push(model[source + index] ?? 0);
              }
            }
            states.push({ written: output.toUint8Array(), expected: Uint8Array.from(model) });
          }
          expect(states.map(state => state.written)).toStrictEqual(states.map(state => state.expected));
        }),
      );
    });
  });
});

// The calls that decode raw deflate data (when given) and its zlib form through each decoder.
const decoders = (raw: Uint8Array | undefined, wrapped: Uint8Array): Array<() => void> => [
  ...(raw === undefined
    ? []
    : [
        (): void => {
          inflateRaw(raw);
        },
      ]),
  (): void => {
    inflateZlib(wrapped);
  },
  (): void => {
    chunked(wrapped);
  },
];

type Outcome<T> = { readonly value: T } | { readonly error: string };

// What a decode returned, or the name of the error it threw, so that two decoders can be compared on both.
const outcome = <T>(decode: () => T): Outcome<T> => {
  try {
    return { value: decode() };
  } catch (error) {
    return { error: error instanceof Error ? error.name : 'not an Error' };
  }
};

const literalOnly = lengths(257, { 65: 1, 256: 1 });

// Code-length runs for literalOnly, with code lengths at symbols 65 and 256 and zeros elsewhere: 65 zeros, a 1, 190 zeros and a 1.
const literalOnlyRuns: ReadonlyArray<Run> = [
  [18, 54],
  [1, 0],
  [18, 127],
  [18, 41],
  [1, 0],
];

// Raw deflate data that both decoders must refuse, with what the refusal names, and below them the nearest data they must accept.
const malformedRaw: ReadonlyArray<readonly [string, Uint8Array, RegExp]> = [
  ['the reserved block type 11', Uint8Array.of(0x07), /reserved deflate block type/u],
  ['a stored block whose NLEN is not the complement of LEN', Uint8Array.of(0x01, 0x03, 0x00, 0xfd, 0xff, 1, 2, 3), /invalid stored block length/u],
  ['a stored block holding 3 of its 10 bytes', Uint8Array.of(0x01, 0x0a, 0x00, 0xf5, 0xff, 1, 2, 3), /truncated deflate stream/u],
  ['a match before any output', fixedBlock(fixedSymbol(257), fixedDistance(0), fixedSymbol(256)), /invalid backward distance/u],
  [
    'a distance one past the output so far',
    fixedBlock(fixedSymbol(65), fixedSymbol(66), fixedSymbol(257), fixedDistance(2), fixedSymbol(256)),
    /invalid backward distance/u,
  ],
  ['the fixed length symbol 286', fixedBlock(fixedSymbol(65), fixedSymbol(286), fixedSymbol(256)), /invalid length code/u],
  ['the fixed length symbol 287', fixedBlock(fixedSymbol(65), fixedSymbol(287), fixedSymbol(256)), /invalid length code/u],
  ['the fixed distance symbol 30', fixedBlock(fixedSymbol(65), fixedSymbol(257), fixedDistance(30), fixedSymbol(256)), /invalid distance code/u],
  ['the fixed distance symbol 31', fixedBlock(fixedSymbol(65), fixedSymbol(257), fixedDistance(31), fixedSymbol(256)), /invalid distance code/u],
  ['a dynamic block with no end-of-block code', dynamicBlock(lengths(257, { 65: 1, 66: 1 }), [0], [65, 66]), /end-of-block/u],
  [
    'a repeat code 16 as the first code length',
    dynamicBlock(literalOnly, [0], [65, 256], {
      runs: [
        [16, 0],
        [18, 51],
        [1, 0],
        [18, 127],
        [18, 41],
        [1, 0],
        [0, 0],
      ],
    }),
    /previous code length/u,
  ],
  ['a repeat past HLIT + HDIST', dynamicBlock(literalOnly, [0, 0, 0], [65, 256], { runs: [...literalOnlyRuns, [17, 1]] }), /too many code lengths/u],
  ['an oversubscribed literal/length tree', dynamicBlock(lengths(257, { 65: 1, 66: 1, 256: 1 }), [0], [65, 256]), /oversubscribed/u],
  ['an incomplete tree read at an unassigned code', dynamicBlock(lengths(257, { 65: 2, 256: 2 }), [0], [65], { tail: [0b11, 2] }), /invalid Huffman code/u],
  ['HLIT 287', dynamicBlock(lengths(287, { 65: 1, 256: 1 }), [0], [65, 256]), /literal\/length codes/u],
  ['HDIST 31', dynamicBlock(literalOnly, lengths(31, { 0: 1 }), [65, 256]), /distance codes/u],
  ['a length symbol with an empty distance tree', dynamicBlock(lengths(258, { 65: 2, 256: 2, 257: 1 }), [0], [65, 257, 256]), /empty distance tree/u],
];

const acceptedRaw: ReadonlyArray<readonly [string, Uint8Array, Uint8Array]> = [
  [
    'a stored block holding all 10 of its bytes',
    Uint8Array.of(0x01, 0x0a, 0x00, 0xf5, 0xff, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
    Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
  ],
  ['a stored block whose NLEN is the complement of LEN', Uint8Array.of(0x01, 0x03, 0x00, 0xfc, 0xff, 1, 2, 3), Uint8Array.of(1, 2, 3)],
  [
    'a distance equal to the output so far',
    fixedBlock(fixedSymbol(65), fixedSymbol(66), fixedSymbol(257), fixedDistance(1), fixedSymbol(256)),
    new TextEncoder().encode('ABABA'),
  ],
  ['an overlapping match of distance 1', fixedBlock(fixedSymbol(65), fixedSymbol(257), fixedDistance(0), fixedSymbol(256)), new TextEncoder().encode('AAAA')],
  ['the last fixed length symbol 285', fixedBlock(fixedSymbol(65), fixedSymbol(285), fixedDistance(0), fixedSymbol(256)), new Uint8Array(259).fill(65)],
  [
    'the last fixed distance symbol 29',
    fixedBlock(
      ...Array.from({ length: 24_577 }, () => fixedSymbol(66)),
      fixedSymbol(257),
      fixedDistance(29),
      (writer: BitWriter): void => {
        writer.writeBits(0, 13);
      },
      fixedSymbol(256),
    ),
    new Uint8Array(24_580).fill(66),
  ],
  [
    'three zero code lengths in place of the leading repeat code',
    dynamicBlock(literalOnly, [0], [65, 256], {
      runs: [
        [0, 0],
        [0, 0],
        [0, 0],
        [18, 51],
        [1, 0],
        [18, 127],
        [18, 41],
        [1, 0],
        [0, 0],
      ],
    }),
    Uint8Array.of(65),
  ],
  ['a repeat that ends exactly at HLIT + HDIST', dynamicBlock(literalOnly, [0, 0, 0], [65, 256], { runs: [...literalOnlyRuns, [17, 0]] }), Uint8Array.of(65)],
  ['a complete tree with one one-bit code', dynamicBlock(lengths(257, { 65: 1, 66: 2, 256: 2 }), [0], [65, 66, 256]), Uint8Array.of(65, 66)],
  ['an incomplete tree read at assigned codes only', dynamicBlock(lengths(257, { 65: 2, 256: 2 }), [0], [65, 256]), Uint8Array.of(65)],
  ['HLIT 286', dynamicBlock(lengths(286, { 65: 1, 256: 1 }), [0], [65, 256]), Uint8Array.of(65)],
  ['HDIST 30', dynamicBlock(literalOnly, lengths(30, { 0: 1 }), [65, 256]), Uint8Array.of(65)],
  ['literals with an empty distance tree', dynamicBlock(literalOnly, [0], [65, 65, 256]), Uint8Array.of(65, 65)],
];

// RFC 1950, 2.2: CM must be 8, CINFO at most 7 and CMF * 256 + FLG a multiple of 31; FDICT asks for a preset dictionary.
const body = deflateZlib(Uint8Array.of(1, 2, 3)).subarray(2);
const malformedHeaders: ReadonlyArray<
  readonly [string, Uint8Array, typeof ParseError | typeof UnsupportedFeatureError, Partial<Pick<ParseError, 'offset' | 'reason'>>]
> = [
  ['no bytes', new Uint8Array(), ParseError, { reason: 'stream-data', offset: 0 }],
  ['one header byte', Uint8Array.of(0x78), ParseError, { reason: 'stream-data', offset: 1 }],
  ['CM 9', concat([Uint8Array.of(0x79, 0x18), body]), ParseError, { reason: 'stream-data', offset: 0 }],
  ['CINFO 8', concat([Uint8Array.of(0x88, 0x1c), body]), ParseError, { reason: 'stream-data', offset: 0 }],
  ['a header that is not a multiple of 31', concat([Uint8Array.of(0x78, 0x00), body]), ParseError, { reason: 'stream-data', offset: 0 }],
  ['a preset dictionary', concat([Uint8Array.of(0x78, 0x20), body]), UnsupportedFeatureError, {}],
];

describe('zlib inflation', () => {
  it('decodes fflate and pako streams at levels 0, 1, 6 and 9', () => {
    for (const data of dataSet()) {
      for (const level of [0, 1, 6, 9] as const) {
        const fflateResult = inflateZlib(compressFflate(data, { level }));
        expect(fflateResult.warnings).toStrictEqual([]);
        expect(comparison(fflateResult.data, data)).toStrictEqual([data.length, -1]);
        expect(comparison(inflateZlib(deflate(data, { level })).data, data)).toStrictEqual([data.length, -1]);
      }
    }
  });

  it('decodes ten MiB of highly compressible data', () => {
    const data = largeData();
    for (const level of [0, 1, 6, 9] as const) {
      const fflateResult = inflateZlib(compressFflate(data, { level }));
      expect(fflateResult.warnings).toStrictEqual([]);
      expect(comparison(fflateResult.data, data)).toStrictEqual([data.length, -1]);
      expect(comparison(inflateZlib(deflate(data, { level })).data, data)).toStrictEqual([data.length, -1]);
    }
  });

  it('tells onOutput the bytes inflated before each further 65,536 and after 256 blocks, and passes on what it throws', () => {
    const bytes = literals(200_000);
    const seen: Array<number> = [];
    const onOutput = (inflatedBytes: number): void => {
      seen.push(inflatedBytes);
    };
    expect(inflateZlib(literalStream(bytes), { onOutput }).data).toStrictEqual(bytes);
    // RFC 1951, 3.2.4: 300 empty stored blocks, the last of them final, then the Adler-32 checksum of no bytes, 1.
    const blocks = Array.from({ length: 300 }, (_, index) => [index === 299 ? 1 : 0, 0, 0, 0xff, 0xff]).flat();
    expect(inflateZlib(Uint8Array.of(0x78, 0x01, ...blocks, 0, 0, 0, 1), { onOutput })).toStrictEqual({ data: new Uint8Array(), warnings: [] });
    expect(seen).toStrictEqual([65_535, 131_071, 196_607, 0]);
    const stop = new Error('stop');
    expect(() =>
      inflateZlib(literalStream(bytes), {
        onOutput: inflatedBytes => {
          if (inflatedBytes > 100_000) {
            throw stop;
          }
        },
      }),
    ).toThrow(stop);
  });

  it('reserves each buffer before it allocates it, releases it once copied, and leaves the returned array reserved', () => {
    const bytes = literals(1000);
    const calls: Array<number> = [];
    let held = 0;
    const memory = (limit: number) => ({
      reserve: (count: number): void => {
        if (held + count > limit) {
          throw new ResourceLimitError('max-held-bytes', 'full');
        }
        held += count;
        calls.push(count);
      },
      release: (count: number): void => {
        held -= count;
        calls.push(-count);
      },
    });
    expect(inflateZlib(literalStream(bytes), { memory: memory(2024) }).data).toStrictEqual(bytes);
    // Doubled from 256 to 1024 bytes, each with the buffer before it, then the 1000 bytes returned beside the last of them.
    expect(calls).toStrictEqual([256, 512, -256, 1024, -512, 1000, -1024]);
    expect(held).toBe(1000);
    held = 0;
    expect(() => inflateZlib(literalStream(bytes), { memory: memory(2023) })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(held).toBe(0);
  });

  it('decodes raw deflate and warns about bytes after the checksum', () => {
    const data = new TextEncoder().encode('hello hello hello');
    const compressed = compressFflate(data);
    expect(inflateRaw(compressed.subarray(2, -4))).toStrictEqual(data);
    const newline = new Uint8Array([...compressed, 10]);
    expect(inflateZlib(newline).warnings.map(warning => warning.code)).toStrictEqual(['trailing-data']);
    const garbage = new Uint8Array([...compressed, 1, 2, 3]);
    expect(inflateZlib(garbage).warnings.map(warning => warning.code)).toStrictEqual(['trailing-data']);
  });

  it('ignores bytes after the final block of raw deflate data, which has no trailer to warn about', () => {
    const data = new TextEncoder().encode('hello hello hello');
    const raw = compressFflate(data).subarray(2, -4);
    expect(inflateRaw(concat([raw, Uint8Array.of(1, 2, 3)]))).toStrictEqual(data);
  });

  it('returns decoded data when the Adler trailer is truncated or wrong', () => {
    const data = new TextEncoder().encode('payload');
    const compressed = compressFflate(data);
    for (const cut of [-4, -3, -1]) {
      const result = inflateZlib(compressed.subarray(0, cut));
      expect(result.warnings.map(warning => warning.code)).toStrictEqual(['truncated-trailer']);
      expect(result.data).toStrictEqual(data);
    }
    const corrupted = Uint8Array.from(compressed);
    corrupted.fill(0, -1);
    expect(inflateZlib(corrupted).warnings.map(warning => warning.code)).toStrictEqual(['checksum-mismatch']);
  });

  it('stops at the output limit for literal, copied and stored bytes', () => {
    const zeros = new Uint8Array(1024 * 1024);
    for (const level of [0, 6] as const) {
      const compressed = compressFflate(zeros, { level });
      expect(() => inflateZlib(compressed, { maxOutputBytes: 1000 })).toThrow(ResourceLimitError);
      expect(() => inflateZlib(compressed, { maxOutputBytes: 1000 })).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
      expect(() => inflateRaw(compressed.subarray(2, -4), { maxOutputBytes: zeros.length - 1 })).toThrow(ResourceLimitError);
      expect(() => inflateRaw(compressed.subarray(2, -4), { maxOutputBytes: zeros.length - 1 })).toThrow(
        expect.objectContaining({ reason: 'max-output-bytes' }),
      );
      expect(inflateZlib(compressed, { maxOutputBytes: zeros.length }).data).toHaveLength(zeros.length);
    }
    expect(() => inflateZlib(compressFflate(new Uint8Array([1])), { maxOutputBytes: 0 })).toThrow(ResourceLimitError);
    expect(() => inflateZlib(compressFflate(new Uint8Array([1])), { maxOutputBytes: 0 })).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    for (const maxOutputBytes of [-1, 1.5, Number.NaN]) {
      expect(() => inflateRaw(new Uint8Array([3, 0]), { maxOutputBytes })).toThrow(InvalidArgumentError);
    }
  });

  it('rejects more literal/length or distance codes than zlib accepts', () => {
    const thirtyDistances = dynamicBlock(literalOnly, lengths(30, { 0: 1 }), [65, 256]);
    expect(inflateRaw(thirtyDistances)).toStrictEqual(new Uint8Array([65]));
    for (const literalCount of [287, 288]) {
      const block = dynamicBlock(lengths(literalCount, { 65: 1, 256: 1 }), [0], [65, 256]);
      expect(() => inflateRaw(block)).toThrow(/literal\/length codes/u);
    }
    for (const distanceCount of [31, 32]) {
      const block = dynamicBlock(literalOnly, lengths(distanceCount, { 0: 1 }), [65, 256]);
      expect(() => inflateRaw(block)).toThrow(/distance codes/u);
    }
  });

  it('decodes literals with an empty distance tree and names its misuse', () => {
    const literals = dynamicBlock(literalOnly, [0], [65, 65, 256]);
    expect(inflateRaw(literals)).toStrictEqual(new Uint8Array([65, 65]));
    const lengthSymbol = dynamicBlock(lengths(258, { 65: 2, 256: 2, 257: 1 }), [0], [65, 257, 256]);
    expect(() => inflateRaw(lengthSymbol)).toThrow(ParseError);
    // Without the empty-tree check the distance read fails as a truncated Huffman code, so the message is what tells the two apart.
    expect(() => inflateRaw(lengthSymbol)).toThrow(/empty distance tree/u);
  });

  it('rejects truncated blocks and preset dictionaries', () => {
    const compressed = compressFflate(new TextEncoder().encode('incomplete block '.repeat(100)));
    expect(() => inflateZlib(compressed.subarray(0, 5))).toThrow(ParseError);
    const dictionaryHeader = new Uint8Array([0x78, 0x20]);
    expect(() => inflateZlib(dictionaryHeader)).toThrow(UnsupportedFeatureError);
  });
});

describe('malformed deflate data', () => {
  it('reports the byte containing an invalid length code after two literals', () => {
    // RFC 1951, 3.2.6: code 285 is the last length code; the three-bit header and three eight-bit codes put code 286's end in byte four.
    const expected = new TextEncoder().encode('AB'.repeat(130));
    const accepted = fixedBlock(fixedSymbol(65), fixedSymbol(66), fixedSymbol(285), fixedDistance(1), fixedSymbol(256));
    expect(chunked(zlib(accepted, expected))).toStrictEqual(expected);
    const refused = fixedBlock(fixedSymbol(65), fixedSymbol(66), fixedSymbol(286), fixedSymbol(256));
    for (const decode of decoders(refused, zlib(refused))) {
      expect(decode).toThrow(ParseError);
      expect(decode).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 4 }));
    }
  });

  it.each(malformedRaw)('inflateRaw, inflateZlib and inflateChunks refuse %s', (_, raw, message) => {
    const wrapped = zlib(raw);
    for (const decode of decoders(raw, wrapped)) {
      expect(decode).toThrow(ParseError);
      expect(decode).toThrow(message);
      expect(decode).toThrow(expect.objectContaining({ reason: 'stream-data' }));
    }
  });

  it.each(acceptedRaw)('inflateRaw, inflateZlib and inflateChunks decode %s', (_, raw, expected) => {
    const wrapped = zlib(raw, expected);
    const warnings: Array<FlateWarning> = [];
    const chunks = concat([
      ...inflateChunks(wrapped, {
        onWarning: warning => {
          warnings.push(warning);
        },
      }),
    ]);
    const rawData = inflateRaw(raw);
    const { data, ...fields } = inflateZlib(wrapped);
    for (const actual of [rawData, data, chunks]) {
      expect(comparison(actual, expected)).toStrictEqual([expected.byteLength, -1]);
    }
    expect(fields).toStrictEqual({ warnings: [] });
    expect(warnings).toStrictEqual([]);
  });

  it.each(malformedHeaders)('inflateZlib and inflateChunks refuse a zlib header with %s', (_, data, errorClass, fields) => {
    for (const decode of decoders(undefined, data)) {
      expect(decode).toThrow(errorClass);
      expect(decode).toThrow(expect.objectContaining(fields));
    }
  });

  it('accepts the zlib header with CINFO 7 and each valid FCHECK', () => {
    for (const flag of [0x01, 0x5e, 0x9c, 0xda]) {
      const data = concat([Uint8Array.of(0x78, flag), body]);
      expect([inflateZlib(data).data, chunked(data)]).toStrictEqual([Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3)]);
    }
  });
});

// A literal 42, then length symbol 257 (length 3) at distance symbol 0 (distance 1), so the block decodes to four bytes of 42.
const MATCH_LITERALS = lengths(258, { 42: 1, 256: 2, 257: 2 });
const MATCH = [42, [257, 0], 256] as const;
const FORTY_TWO = Uint8Array.of(42);
const FOUR_FORTY_TWOS = Uint8Array.of(42, 42, 42, 42);

// Blocks whose trees zlib's inflate refuses as incomplete, each of which the oversubscription check alone decodes, with what the refusal names.
const zlibRefusedTrees: ReadonlyArray<readonly [string, Uint8Array, Uint8Array, RegExp]> = [
  [
    'a code-length code of two two-bit codes',
    dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0], [42, 256], { codeLengthLengths: lengths(19, { 0: 2, 1: 2 }) }),
    FORTY_TWO,
    /incomplete code-length/u,
  ],
  [
    'a code-length code of codes 0, 10 and 110',
    dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0], [42, 256], { codeLengthLengths: lengths(19, { 0: 1, 1: 2, 2: 3 }) }),
    FORTY_TWO,
    /incomplete code-length/u,
  ],
  ['a literal/length code of two two-bit codes', dynamicBlock(lengths(257, { 42: 2, 256: 2 }), [0], [42, 256]), FORTY_TWO, /incomplete literal\/length/u],
  ['a literal/length code of one two-bit code', dynamicBlock(lengths(257, { 256: 2 }), [0], [256]), new Uint8Array(), /incomplete literal\/length/u],
  ['a distance code of one two-bit code', dynamicBlock(MATCH_LITERALS, [2], MATCH), FOUR_FORTY_TWOS, /incomplete distance/u],
  ['a distance code of two two-bit codes', dynamicBlock(MATCH_LITERALS, [2, 2], MATCH), FOUR_FORTY_TWOS, /incomplete distance/u],
  ['a distance code of codes 0, 10 and 110', dynamicBlock(MATCH_LITERALS, [1, 2, 3], MATCH), FOUR_FORTY_TWOS, /incomplete distance/u],
];

// The nearest blocks zlib's inflate accepts: complete codes, a single one-bit literal/length or distance code, and a distance code with no codes.
const zlibAcceptedTrees: ReadonlyArray<readonly [string, Uint8Array, Uint8Array]> = [
  [
    'a complete code-length code of two one-bit codes',
    dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0], [42, 256], { codeLengthLengths: lengths(19, { 0: 1, 1: 1 }) }),
    FORTY_TWO,
  ],
  ['a complete literal/length code of two one-bit codes', dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0], [42, 256]), FORTY_TWO],
  ['a literal/length code of one one-bit code for the end of block', dynamicBlock(lengths(257, { 256: 1 }), [0], [256]), new Uint8Array()],
  ['a distance code with no codes', dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0, 0, 0], [42, 256]), FORTY_TWO],
  ['a distance code of one one-bit code that a match uses', dynamicBlock(MATCH_LITERALS, [1], MATCH), FOUR_FORTY_TWOS],
  [
    'a distance code of one one-bit code at distance symbol 3',
    dynamicBlock(MATCH_LITERALS, [0, 0, 0, 1], [42, 42, 42, 42, [257, 3], 256]),
    Uint8Array.of(42, 42, 42, 42, 42, 42, 42),
  ],
  ['a complete distance code of two one-bit codes', dynamicBlock(MATCH_LITERALS, [1, 1], MATCH), FOUR_FORTY_TWOS],
];

describe('the zlib tree check', () => {
  it.each(zlibRefusedTrees)('refuses %s, which the oversubscription check decodes', (_, raw, expected, message) => {
    const data = zlib(raw, expected);
    expect(inflateZlibInto(data, new InflateOutput(16, undefined))).toStrictEqual({ data: expected, warnings: [], end: data.length });
    const strict = (): void => {
      inflateZlibInto(data, new InflateOutput(16, undefined), 'zlib');
    };
    expect(strict).toThrow(ParseError);
    expect(strict).toThrow(message);
    expect(strict).toThrow(expect.objectContaining({ reason: 'stream-data' }));
  });

  it.each(zlibAcceptedTrees)('decodes %s', (_, raw, expected) => {
    const data = zlib(raw, expected);
    expect(inflateZlibInto(data, new InflateOutput(16, undefined), 'zlib')).toStrictEqual({ data: expected, warnings: [], end: data.length });
  });

  it.each(zlibRefusedTrees)('refuses %s in chunks, which the oversubscription check decodes in chunks', (_, raw, expected, message) => {
    const data = zlib(raw, expected);
    expect(drainChunks(decodeChunks(data, 16, 'oversubscribed')).bytes).toStrictEqual(expected);
    const strict = (): void => {
      drainChunks(decodeChunks(data, 16, 'zlib'));
    };
    expect(strict).toThrow(ParseError);
    expect(strict).toThrow(message);
    expect(strict).toThrow(expect.objectContaining({ reason: 'stream-data' }));
  });
});

const drainChunks = <Result>(chunks: Generator<Uint8Array, Result>): { readonly bytes: Uint8Array; readonly result: Result } => {
  const parts: Array<Uint8Array> = [];
  for (;;) {
    const step = chunks.next();
    if (step.done === true) {
      return { bytes: concat(parts), result: step.value };
    }
    parts.push(step.value);
  }
};

describe('the final block the chunked decoder reports', () => {
  // A non-final stored block of one byte, then a final block whose header lies at bit 48 of the deflate data (RFC 1951, 3.2.4: 3 header bits and alignment, LEN, NLEN and the byte).
  const storedFirst = Uint8Array.of(0b000, 1, 0, 0xfe, 0xff, 7);

  it.each([
    ['a stored block', Uint8Array.of(0b001, 2, 0, 0xfd, 0xff, 8, 9), Uint8Array.of(7, 8, 9), { header: 48, type: 0, end: 104 }],
    // RFC 1951, 3.2.6: 3 header bits, 8 for literal 0 and 7 for the end of block.
    ['a fixed block', fixedBlock(fixedSymbol(0), fixedSymbol(256)), Uint8Array.of(7, 0), { header: 48, type: 1, end: 66 }],
    // RFC 1951, 3.2.7: 17 bits of counts, 19 three-bit code-length code lengths, 258 four-bit code lengths and two one-bit symbols.
    ['a dynamic block', dynamicBlock(lengths(257, { 42: 1, 256: 1 }), [0], [42, 256]), Uint8Array.of(7, 42), { header: 48, type: 2, end: 1156 }],
  ] as const)('reports %s by the bit of its header and the bit past its end', (_, final, expected, block) => {
    const data = zlib(concat([storedFirst, final]), expected);
    for (const check of ['oversubscribed', 'zlib'] as const) {
      const warnings: Array<FlateWarning> = [];
      expect(drainChunks(decodeChunks(data, 16, check, warnings))).toStrictEqual({ bytes: expected, result: block });
      expect(warnings).toStrictEqual([]);
    }
  });

  it('reports the only block of a stream at bit 0', () => {
    const data = zlib(fixedBlock(fixedSymbol(0), fixedSymbol(0), fixedSymbol(256)), Uint8Array.of(0, 0));
    expect(drainChunks(decodeChunks(data, 16, 'zlib')).result).toStrictEqual({ header: 0, type: 1, end: 26 });
  });

  // Two stored blocks of 48 bits each put the final fixed block's header at bit 96, past the header of the second block at bit 48.
  it('reports the last of three blocks', () => {
    const data = zlib(concat([storedFirst, storedFirst, fixedBlock(fixedSymbol(0), fixedSymbol(256))]), Uint8Array.of(7, 7, 0));
    expect(drainChunks(decodeChunks(data, 16, 'zlib')).result).toStrictEqual({ header: 96, type: 1, end: 114 });
  });
});

describe('zlib trailer warnings', () => {
  const payload = new TextEncoder().encode('stream payload');
  const compressed = deflateZlib(payload);
  const trailer = compressed.length - 4;
  const corrupted = Uint8Array.from(compressed);
  corrupted[trailer + 3] = (corrupted[trailer + 3] ?? 0) ^ 1;

  // RFC 1950, 2.2: the Adler-32 trailer starts where the deflate data ends; a warning about it names that offset, and a warning about bytes after it names the first such byte.
  it.each([
    ['a trailer cut to two bytes', compressed.subarray(0, -2), [{ code: 'truncated-trailer', offset: trailer }]],
    ['a trailer with no bytes', compressed.subarray(0, -4), [{ code: 'truncated-trailer', offset: trailer }]],
    ['a wrong checksum', corrupted, [{ code: 'checksum-mismatch', offset: trailer }]],
    ['a byte after the trailer', concat([compressed, Uint8Array.of(0)]), [{ code: 'trailing-data', offset: trailer + 4 }]],
    [
      'a wrong checksum and a byte after it',
      concat([corrupted, Uint8Array.of(0)]),
      [
        { code: 'checksum-mismatch', offset: trailer },
        { code: 'trailing-data', offset: trailer + 4 },
      ],
    ],
  ] as const)('inflateZlib and inflateChunks report %s at its offset', (_, data, expected) => {
    const warnings: Array<FlateWarning> = [];
    const chunks = concat([
      ...inflateChunks(data, {
        onWarning: warning => {
          warnings.push(warning);
        },
      }),
    ]);
    expect([inflateZlib(data), chunks, warnings]).toStrictEqual([{ data: payload, warnings: expected }, payload, expected]);
  });
});

describe('chunked zlib inflate', () => {
  it('caps chunked output at 256 MiB by default, accepting the limit and refusing one more byte', () => {
    const limit = 256 * 1024 * 1024;
    const full = new Uint8Array(65_535).fill(65);
    // RFC 1951, 3.2.4: repeated stored-block spans share their payload without joining the encoded or decoded stream.
    const stored = (length: number): StreamBytes => {
      const spans = [Uint8Array.of(0x78, 0x01)];
      let a = 1;
      let b = 0;
      for (let offset = 0; offset < length; offset += full.length) {
        const count = Math.min(full.length, length - offset);
        const byte = count === full.length ? 65 : 66;
        spans.push(
          Uint8Array.of(offset + count === length ? 1 : 0, count & 255, count >>> 8, ~count & 255, (~count >>> 8) & 255),
          count === full.length ? full : new Uint8Array(count).fill(byte),
        );
        // RFC 1950, 2.2: the Adler sums for count equal bytes, with the incoming first sum added once per byte.
        b = (b + count * a + (byte * count * (count + 1)) / 2) % 65_521;
        a = (a + byte * count) % 65_521;
      }
      spans.push(Uint8Array.of(b >>> 8, b & 255, a >>> 8, a & 255));
      return { spans, byteLength: spans.reduce((sum, span) => sum + span.length, 0) };
    };
    const warnings: Array<FlateWarning> = [];
    const tailStart = Math.floor(limit / full.length) * full.length;
    let length = 0;
    let mismatch = -1;
    for (const chunk of inflateStreamChunks(stored(limit), { onWarning: warning => warnings.push(warning) })) {
      const different = chunk.findIndex((byte, index) => byte !== (length + index < tailStart ? 65 : 66));
      if (mismatch < 0 && different >= 0) {
        mismatch = length + different;
      }
      length += chunk.length;
    }
    expect([length, mismatch, warnings]).toStrictEqual([limit, -1, []]);
    let error: unknown;
    try {
      inflateStreamChunks(stored(limit + 1)).next();
    } catch (error_: unknown) {
      error = error_;
    }
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toMatchObject({ reason: 'max-output-bytes' });
  }, 60_000);

  it('reports trailer warnings while returning decoded chunks', () => {
    const input = new TextEncoder().encode('stream payload');
    const compressed = deflateZlib(input);
    const corrupted = Uint8Array.from(compressed);
    corrupted[corrupted.length - 1] = 0;
    for (const { data, code } of [
      { data: compressed.subarray(0, -2), code: 'truncated-trailer' },
      { data: corrupted, code: 'checksum-mismatch' },
      { data: Uint8Array.from([...compressed, 0]), code: 'trailing-data' },
    ]) {
      const warnings: Array<FlateWarning> = [];
      const chunks = [
        ...inflateChunks(data, {
          onWarning: warning => {
            warnings.push(warning);
          },
        }),
      ];
      expect(concat(chunks)).toStrictEqual(input);
      expect(warnings.map(warning => warning.code)).toStrictEqual([code]);
    }
  });

  it('delivers trailer warnings before it yields the first chunk', () => {
    const data = concat([deflateZlib(new TextEncoder().encode('stream payload')), Uint8Array.of(0)]);
    const warnings: Array<string> = [];
    const chunks = inflateChunks(data, {
      onWarning: warning => {
        warnings.push(warning.code);
      },
    });
    expect(chunks.next().done).toBe(false);
    expect(warnings).toStrictEqual(['trailing-data']);
  });

  it('rejects malformed later blocks before yielding earlier decoded bytes', () => {
    const bytes = new Uint8Array(2 + 5 + 65_535 + 6 + 1 + 4);
    bytes.set([0x78, 0x01, 0, 255, 255, 0, 0]);
    bytes.fill(65, 7, 7 + 65_535);
    bytes.set([0, 1, 0, 254, 255, 65, 7], 7 + 65_535);
    const stream = inflateChunks(bytes);
    expect(() => stream.next()).toThrow(ParseError);
  });

  it('yields bounded decoded chunks across long distance references', () => {
    const input = Uint8Array.from({ length: 1_100_000 }, (_, index) => (index * 31 + (index >>> 8)) & 255);
    const compressed = deflateZlib(input);
    const warnings: Array<FlateWarning> = [];
    const chunks = [
      ...inflateChunks(compressed, {
        onWarning: warning => {
          warnings.push(warning);
        },
      }),
    ];
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThanOrEqual(65_536);
    expect(comparison(concat(chunks), input)).toStrictEqual([input.byteLength, -1]);
    expect(warnings).toStrictEqual([]);
    expect(() => [...inflateChunks(compressed, { maxOutputBytes: 1000 })]).toThrow(ResourceLimitError);
    expect(() => [...inflateChunks(compressed, { maxOutputBytes: 1000 })]).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
  }, 60_000);

  it('checks the Adler-32 trailer across chunks of compressed and stored blocks', () => {
    const input = Uint8Array.from({ length: 200_000 }, (_, index) => (index * 31 + (index >>> 8)) & 255);
    for (const level of [0, 6] as const) {
      const compressed = deflateZlib(input, { level });
      const corrupted = Uint8Array.from(compressed);
      corrupted[corrupted.length - 1] = (corrupted.at(-1) ?? 0) ^ 1;
      const codes = [compressed, corrupted].map(data => {
        const warnings: Array<string> = [];
        const decoded = concat([
          ...inflateChunks(data, {
            onWarning: warning => {
              warnings.push(warning.code);
            },
          }),
        ]);
        expect(comparison(decoded, input)).toStrictEqual([input.length, -1]);
        return warnings;
      });
      expect(codes).toStrictEqual([[], ['checksum-mismatch']]);
    }
  });

  it('accepts maxOutputBytes equal to the decoded length and refuses one byte less', () => {
    const input = Uint8Array.from({ length: 70_000 }, (_, index) => index & 255);
    const compressed = deflateZlib(input);
    expect(comparison(concat([...inflateChunks(compressed, { maxOutputBytes: 70_000 })]), input)).toStrictEqual([input.byteLength, -1]);
    expect(() => [...inflateChunks(compressed, { maxOutputBytes: 69_999 })]).toThrow(ResourceLimitError);
    expect(() => [...inflateChunks(compressed, { maxOutputBytes: 69_999 })]).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
  });

  it.each([-1, 1.5, Number.NaN])('refuses maxOutputBytes %d when called, before iteration starts', maxOutputBytes => {
    expect(() => inflateChunks(deflateZlib(Uint8Array.of(1)), { maxOutputBytes })).toThrow(InvalidArgumentError);
  });

  it('decodes from its own copy of the input taken when called', () => {
    const payload = new TextEncoder().encode('payload');
    const compressed = deflateZlib(payload);
    const chunks = inflateChunks(compressed);
    compressed.fill(0);
    expect(concat([...chunks])).toStrictEqual(payload);
  });

  it('decodes from its own copy of the input by default once iteration has started', () => {
    const input = Uint8Array.from({ length: 200_000 }, (_, index) => (index * 7) & 255);
    const compressed = deflateZlib(input, { level: 0 });
    const chunks = inflateChunks(compressed);
    const first = chunks.next();
    compressed.fill(0);
    const rest = [...chunks];
    expect(first.done).toBe(false);
    expect(comparison(concat([first.value ?? new Uint8Array(), ...rest]), input)).toStrictEqual([input.length, -1]);
  });
});

describe('properties', () => {
  // Bytes drawn from four values repeat often enough to produce matches and dynamic Huffman blocks; unrestricted bytes mostly do not.
  const input = fc.oneof(seededInput(2048), seededInput(4096, 3));
  const level = fc.constantFrom(0, 1, 6, 9);
  const damage = fc.oneof(
    fc.constant({ kind: 'none' } as const),
    fc.record({ kind: fc.constant('cut' as const), bytes: fc.integer({ min: 1, max: 12 }) }),
    fc.record({ kind: fc.constant('flip' as const), back: fc.integer({ min: 1, max: 4 }) }),
    fc.record({ kind: fc.constant('append' as const), bytes: fc.uint8Array({ minLength: 1, maxLength: 4, size: 'max' }) }),
  );

  type Damage =
    | { readonly kind: 'none' }
    | { readonly kind: 'cut'; readonly bytes: number }
    | { readonly kind: 'flip'; readonly back: number }
    | { readonly kind: 'append'; readonly bytes: Uint8Array };

  const damaged = (data: Uint8Array, change: Damage): Uint8Array => {
    if (change.kind === 'cut') {
      return data.subarray(0, Math.max(0, data.length - change.bytes));
    }
    if (change.kind === 'flip') {
      const copy = Uint8Array.from(data);
      copy[copy.length - change.back] = (copy[copy.length - change.back] ?? 0) ^ 0x10;
      return copy;
    }
    if (change.kind === 'append') {
      return concat([data, change.bytes]);
    }
    return data;
  };

  it('yields chunks that join to what inflateZlib returns, with the same warnings or the same error', async () => {
    await fc.assert(
      fc.property(input, level, damage, (data, chosen, change) => {
        const stream = damaged(deflateZlib(data, { level: chosen }), change);
        const whole = outcome(() => inflateZlib(stream));
        const pieces = outcome(() => {
          const warnings: Array<FlateWarning> = [];
          const joined = concat([
            ...inflateChunks(stream, {
              onWarning: warning => {
                warnings.push(warning);
              },
            }),
          ]);
          return { data: joined, warnings };
        });
        const actual =
          'value' in pieces && 'value' in whole ? { ...pieces, value: { ...pieces.value, data: comparison(pieces.value.data, whole.value.data) } } : pieces;
        const expected = 'value' in whole ? { ...whole, value: { ...whole.value, data: [whole.value.data.byteLength, -1] } } : whole;
        expect(actual).toStrictEqual(expected);
      }),
    );
  });

  it('inflates what pako and fflate write to the bytes they inflate it to, whole and in chunks', async () => {
    // A pattern of up to eight bytes repeated over up to 140,000 gives overlapping copies at short distances, the longest matches and copies across the 64 KiB chunks.
    const repeated = fc
      .tuple(fc.uint8Array({ minLength: 1, maxLength: 8 }), fc.integer({ min: 0, max: 140_000 }))
      .map(([pattern, length]) => Uint8Array.from({ length }, (_, index) => pattern[index % pattern.length] ?? 0));
    const level = fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
    const compress = fc.oneof(
      fc.tuple(level, fc.constantFrom(Z_DEFAULT_STRATEGY, Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED)).map(
        ([chosen, strategy]) =>
          (data: Uint8Array) =>
            deflate(data, { level: chosen, strategy }),
      ),
      level.map(chosen => (data: Uint8Array) => compressFflate(data, { level: chosen })),
    );
    await fc.assert(
      fc.property(fc.oneof(seededInput(4096), seededInput(4096, 3), repeated), compress, (data, write) => {
        const stream = write(data);
        const byPako = inflatePako(stream);
        const byFflate = inflateFflate(stream);
        expect([comparison(inflateZlib(stream).data, byPako), comparison(concat([...inflateChunks(stream)]), byFflate)]).toStrictEqual([
          [byPako.length, -1],
          [byFflate.length, -1],
        ]);
      }),
    );
  });

  it('decodes what deflateZlib writes at every level under the zlib tree check', async () => {
    await fc.assert(
      fc.property(input, level, (data, chosen) => {
        const stream = deflateZlib(data, { level: chosen });
        expect(inflateZlibInto(stream, new InflateOutput(data.length, undefined), 'zlib')).toStrictEqual({ data, warnings: [], end: stream.length });
      }),
    );
  });

  it('either decodes arbitrary bytes or refuses them with a library error', async () => {
    const library = new Set(['ParseError', 'ResourceLimitError', 'UnsupportedFeatureError']);
    const zlibLike = fc.uint8Array({ maxLength: 512, size: 'max' }).map(bytes => concat([Uint8Array.of(0x78, 0x9c), bytes]));
    await fc.assert(
      fc.property(fc.oneof(fc.uint8Array({ maxLength: 512, size: 'max' }), zlibLike), data => {
        for (const decode of decoders(data, data)) {
          const result = outcome(decode);
          const refused = 'error' in result ? result.error : undefined;
          expect(refused === undefined || library.has(refused), `refused with ${String(refused)}`).toBe(true);
        }
      }),
    );
  });
});

const stored = (writer: BitWriter, bytes: Uint8Array, final: boolean): void => {
  writer.writeBits(final ? 1 : 0, 3);
  writer.alignByte();
  writer.writeBits(bytes.length, 16);
  writer.writeBits(bytes.length ^ 0xff_ff, 16);
  writer.writeBytes(bytes);
};

describe('stored block copies', () => {
  it.each([9, 5])('yields the whole 10-byte stored block at the cap and no chunks at a cap of %i bytes', maxOutputBytes => {
    const payload = Uint8Array.of(11, 27, 93, 201, 8, 113, 39, 59, 81, 3);
    const writer = new BitWriter();
    stored(writer, payload, true);
    const wrapped = zlib(writer.finish(), payload);
    expect([...inflateChunks(wrapped, { maxOutputBytes: payload.length })]).toStrictEqual([payload]);
    const chunks: Array<Uint8Array> = [];
    const drain = (): void => {
      for (const chunk of inflateChunks(wrapped, { maxOutputBytes })) {
        chunks.push(chunk);
      }
    };
    expect(drain).toThrow(ResourceLimitError);
    expect(drain).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    expect(chunks).toStrictEqual([]);
  });

  it('copies whole blocks while preserving mixed output, error offsets and partial work', () => {
    for (const sizes of [[0], [1], [65_535], [65_535, 1, 65_535]]) {
      const parts = sizes.map((length, block) => Uint8Array.from({ length }, (_, index) => (index * 31 + block * 17) & 255));
      const writer = new BitWriter();
      for (const [index, bytes] of parts.entries()) {
        stored(writer, bytes, index === parts.length - 1);
      }
      const raw = writer.finish();
      const expected = concat(parts);
      const wrapped = zlib(raw, expected);
      const rawData = inflateRaw(raw);
      const { data, ...fields } = inflateZlib(wrapped);
      for (const actual of [rawData, data, chunked(wrapped)]) {
        expect(comparison(actual, expected)).toStrictEqual([expected.byteLength, -1]);
      }
      expect(fields).toStrictEqual({ warnings: [] });
    }
    const writer = new BitWriter();
    stored(writer, Uint8Array.of(17, 23, 91), false);
    writer.writeBits(2, 3);
    fixedSymbol(258)(writer);
    fixedDistance(2)(writer);
    fixedSymbol(256)(writer);
    stored(writer, Uint8Array.of(42, 81), false);
    writer.writeBytes(dynamicBlock(lengths(257, { 65: 1, 256: 1 }), [0], [65, 256]));
    const mixed = writer.finish();
    const expected = Uint8Array.of(17, 23, 91, 17, 23, 91, 17, 42, 81, 65);
    expect([inflateRaw(mixed), chunked(zlib(mixed, expected))]).toStrictEqual([expected, expected]);
    // RFC 1950, 2.2: the stream ends after the four bytes of its ADLER32 trailer, whatever follows it, and has no end where they are cut short.
    const whole = zlib(mixed, expected);
    const ends = [whole, Uint8Array.of(...whole, 0x20, 0x45), whole.subarray(0, whole.length - 1)].map(
      bytes => inflateZlibInto(bytes, new InflateOutput(expected.length, undefined)).end,
    );
    expect(ends).toStrictEqual([whole.length, whole.length, undefined]);

    const payload = Uint8Array.of(11, 27, 93, 201);
    const small = new BitWriter();
    stored(small, payload, true);
    const raw = small.finish();
    for (let end = 0; end < raw.length; end++) {
      const truncated = raw.subarray(0, end);
      const offset = end === 2 ? 1 : end === 4 ? 3 : end;
      expect(() => inflateRaw(truncated)).toThrow(ParseError);
      expect(() => inflateRaw(truncated)).toThrow(expect.objectContaining({ reason: 'stream-data', offset }));
      for (let limit = 0; limit <= payload.length; limit++) {
        const meter = processedBytesBudget(limit);
        const output = new InflateOutput(payload.length, meter);
        const available = Math.max(0, end - 5);
        const limited = available > limit;
        expect(() => inflateZlibInto(concat([Uint8Array.of(0x78, 0x01), truncated]), output)).toThrow(limited ? ResourceLimitError : ParseError);
        expect(() => inflateZlibInto(concat([Uint8Array.of(0x78, 0x01), truncated]), new InflateOutput(payload.length, processedBytesBudget(limit)))).toThrow(
          expect.objectContaining(limited ? { reason: 'max-processed-bytes' } : { reason: 'stream-data', offset }),
        );
        expect(output.toUint8Array()).toStrictEqual(payload.slice(0, Math.min(limit, available)));
        expect(meter.used).toBe(limited ? limit + 1 : 0);
      }
    }
    for (const budget of [false, true]) {
      const completeMeter = processedBytesBudget(payload.length);
      const complete = new InflateOutput(payload.length, completeMeter);
      const wrapped = zlib(raw, payload);
      expect(inflateZlibInto(wrapped, complete)).toStrictEqual({ data: payload, warnings: [], end: wrapped.length });
      completeMeter.charge(complete.length);
      expect(completeMeter.used).toBe(payload.length);
      for (let limit = 0; limit < payload.length; limit++) {
        const meter = processedBytesBudget(budget ? limit : payload.length);
        const output = new InflateOutput(budget ? payload.length : limit, meter);
        expect(() => inflateZlibInto(zlib(raw, payload), output)).toThrow(ResourceLimitError);
        expect(() =>
          inflateZlibInto(zlib(raw, payload), new InflateOutput(budget ? payload.length : limit, processedBytesBudget(budget ? limit : payload.length))),
        ).toThrow(expect.objectContaining({ reason: budget ? 'max-processed-bytes' : 'max-output-bytes' }));
        expect(output.toUint8Array()).toStrictEqual(payload.slice(0, limit));
        expect(meter.used).toBe(budget ? limit + 1 : 0);
      }
    }
    const invalid = raw.slice();
    invalid[3] = 0;
    expect(() => inflateRaw(invalid)).toThrow(ParseError);
    expect(() => inflateRaw(invalid)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 5 }));

    // The reader fetches a 32-bit word at a time: one at the block header, which covers LEN, and one at NLEN, which reaches two payload bytes. Reading the payload byte by byte would add four more.
    let indexedReads = 0;
    const counted = new Proxy(raw, {
      get(target, property): number | undefined | ((start: number, end: number) => Uint8Array) {
        if (typeof property === 'string' && /^\d+$/u.test(property)) {
          indexedReads++;
          return target[Number(property)];
        }
        if (property === 'subarray') {
          return (start: number, end: number): Uint8Array => target.subarray(start, end);
        }
        if (property === 'length') {
          return target.length;
        }
        throw new Error('unexpected byte array access');
      },
    });
    // The zlib wrapper around the counted data, whose own reads are not counted.
    const countedZlib = new Proxy(zlib(raw, payload), {
      get: (target, property) => (property === 'subarray' ? () => counted : property === 'length' ? target.length : target[Number(property)]),
    });
    expect(inflateZlibInto(countedZlib, new InflateOutput(payload.length, undefined)).data).toStrictEqual(payload);
    expect(indexedReads).toBe(8);
  });
});

const readZlibSpans = (bytes: StreamBytes, limit = 1000, budget = 1000) => {
  const output = new InflateOutput(limit, processedBytesBudget(budget));
  const result = decodeOutcome(() => inflateStreamInto(bytes, output));
  return { result, written: output.length };
};

describe('segmented zlib streams', () => {
  const payload = Uint8Array.of(13, 219, 61, 203, 64, 179, 249);
  const stored = deflateZlib(payload, { level: 0 });
  const fixed = zlib(fixedBlock(...[...payload].map(fixedSymbol), fixedSymbol(256)), payload);
  const dynamic = zlib(dynamicBlock(lengths(257, { 61: 2, 219: 1, 256: 2 }), [0], [219, 61, 219, 256]), Uint8Array.of(219, 61, 219));
  it.each([
    ['stored LEN and NLEN', stored],
    ['fixed Huffman codes', fixed],
    ['dynamic tables and codes', dynamic],
    ['truncated trailer', fixed.subarray(0, fixed.length - 2)],
    ['checksum warning and trailing data', concat([fixed.subarray(0, fixed.length - 1), Uint8Array.of(0, 61)])],
    ['bad header', concat([Uint8Array.of(0x01, 0x78), fixed.subarray(2)])],
    ['bad stored length', concat([stored.subarray(0, 5), Uint8Array.of(0, 0), stored.subarray(7)])],
    ['truncated stored block', stored.subarray(0, 10)],
    ['truncated dynamic table', dynamic.subarray(0, 9)],
    ['truncated fixed code', fixed.subarray(0, 4)],
  ])('preserves output, warnings, offsets and partial writes at every cut in %s', (_name, bytes) => {
    const expected = readZlibSpans(bytes);
    for (const split of atEveryCut(bytes)) {
      expect(readZlibSpans(split)).toStrictEqual(expected);
    }
  });

  it('keeps chunk output and early warnings across every stored and Huffman block cut', () => {
    for (const bytes of [stored, fixed, dynamic, fixed.subarray(0, fixed.length - 2), stored.subarray(0, 10)]) {
      const contiguousWarnings: Array<FlateWarning> = [];
      const expected = decodeOutcome(() => concat([...inflateChunks(bytes, { onWarning: warning => contiguousWarnings.push(warning) })]));
      for (const split of atEveryCut(bytes)) {
        const warnings: Array<FlateWarning> = [];
        const chunks = inflateStreamChunks(split, { onWarning: warning => warnings.push(warning) });
        expect(decodeOutcome(() => concat([...chunks]))).toStrictEqual(expected);
        expect(warnings).toStrictEqual(contiguousWarnings);
      }
    }
    for (const split of atEveryCut(stored)) {
      expect(concat([...inflateStreamChunks(split, { maxOutputBytes: payload.length })])).toStrictEqual(payload);
      const over = () => [...inflateStreamChunks(split, { maxOutputBytes: payload.length - 1 })];
      expect(over).toThrow(ResourceLimitError);
      expect(over).toThrow(expect.objectContaining({ reason: 'max-output-bytes' }));
    }
  });

  it('enforces both output limits through stored block spans', () => {
    for (const split of atEveryCut(stored)) {
      expect(readZlibSpans(split, payload.length, payload.length)).toStrictEqual(readZlibSpans(stored, payload.length, payload.length));
      expect(readZlibSpans(split, payload.length - 1)).toStrictEqual({
        result: { type: ResourceLimitError, reason: 'max-output-bytes' },
        written: payload.length - 1,
      });
      expect(readZlibSpans(split, payload.length, payload.length - 1)).toStrictEqual({
        result: { type: ResourceLimitError, reason: 'max-processed-bytes' },
        written: payload.length - 1,
      });
    }
  });

  describe('properties', () => {
    it('matches contiguous decoding across generated cuts and block types', async () => {
      await fc.assert(
        fc.property(seededInput(4096, 31), fc.constantFrom(0, 1, 6, 9), cutPositions, (bytes, level, cuts) => {
          const encoded = deflate(bytes, { level });
          expect(readZlibSpans(atCuts(encoded, cuts), bytes.length)).toStrictEqual(readZlibSpans(encoded, bytes.length));
        }),
      );
    });
  });
});

it('refuses a fixed Huffman code with exactly one bit missing across spans', () => {
  // The three header bits and five nine-bit literals occupy six bytes.
  // Removing the last byte of the sixth literal leaves eight bits of its nine-bit code.
  const raw = fixedBlock(...Array.from({ length: 6 }, () => fixedSymbol(144))).subarray(0, 7);
  const wrapped = concat([Uint8Array.of(0x78, 0x01), raw]);
  for (const bytes of [wrapped, ...atEveryCut(wrapped)]) {
    const output = new InflateOutput(100, undefined);
    const run = () => inflateStreamInto(bytes, output);
    expect(run).toThrow(ParseError);
    expect(output.length).toBe(5);
    expect(() => inflateStreamInto(bytes, new InflateOutput(100, undefined))).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 6 }));
  }
});
