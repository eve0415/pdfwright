import type { StreamBytes } from '../object/publicObject.ts';
import type { FilterOutput } from './boundedOutput.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { comparison } from '../testing/byteComparison.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { seededBytes } from '../testing/seededBytes.ts';
import { atCuts, atEveryCut, cutPositions, outcome } from '../testing/streamCuts.ts';

import { ascii85DataEnd, decodeAscii85 as decodeAscii85Into } from './ascii85.ts';
import { decodeAsciiHex as decodeAsciiHexInto } from './asciiHex.ts';
import { BoundedOutput } from './boundedOutput.ts';
import { decodeLzw as decodeLzwInto, lzwDataEnd } from './lzw.ts';
import { decodeRunLength as decodeRunLengthInto, runLengthDataEnd } from './runLength.ts';

const LIMIT = 1_048_576;

const decodeAsciiHex = (data: Uint8Array, limit: number): Uint8Array => decodeAsciiHexInto(data, new BoundedOutput(limit, 'ASCIIHexDecode', undefined)).data;
const decodeAscii85 = (data: Uint8Array, limit: number): Uint8Array => decodeAscii85Into(data, new BoundedOutput(limit, 'ASCII85Decode', undefined)).data;
const decodeRunLength = (data: Uint8Array, limit: number): Uint8Array => decodeRunLengthInto(data, new BoundedOutput(limit, 'RunLengthDecode', undefined)).data;
const decodeLzw = (data: Uint8Array, options: { readonly earlyChange: number; readonly maxOutputBytes: number }): Uint8Array =>
  decodeLzwInto(data, { earlyChange: options.earlyChange, output: new BoundedOutput(options.maxOutputBytes, 'LZWDecode', undefined) }).data;

// ISO 32000-1:2008, 7.2.2, Table 1: NUL, HORIZONTAL TAB, LINE FEED, FORM FEED, CARRIAGE RETURN and SPACE.
const WHITE_SPACE = ['\u0000', '\t', '\n', '\f', '\r', ' '] as const;

// Packs codes high-order bit first into bytes, as ISO 32000-1:2008, 7.4.4.2 describes.
const packCodes = (codes: ReadonlyArray<readonly [number, number]>): Uint8Array => {
  let bits = '';
  for (const [code, width] of codes) {
    bits += code.toString(2).padStart(width, '0');
  }
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const bytes: Array<number> = [];
  for (let offset = 0; offset < bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Uint8Array.from(bytes);
};

const CLEAR = 256;
const EOD = 257;

// ISO 32000-1:2008, 7.4.4.2: codes start at 9 bits and grow to at most 12. With EarlyChange 1 the width grows when the table is one entry short of 512, 1024 and 2048 entries, and with EarlyChange 0 when it reaches them.
const codeWidth = (tableLength: number, earlyChange: 0 | 1): number => {
  let width = 9;
  while (width < 12 && tableLength + earlyChange >= 2 ** width) {
    width++;
  }
  return width;
};

// A clear code followed by literal codes, each one byte, written at the width the table length after it calls for; every literal after the first adds a table entry.
const literalCodes = (literals: ReadonlyArray<number>, earlyChange: 0 | 1): Array<readonly [number, number]> => {
  const codes: Array<readonly [number, number]> = [[CLEAR, 9]];
  for (const [index, literal] of literals.entries()) {
    codes.push([literal, codeWidth(258 + Math.max(0, index - 1), earlyChange)]);
  }
  return codes;
};

// A test-side LZW encoder (ISO 32000-1:2008, 7.4.4.2). The decoder adds the entry for each code when it reads the next one, so the width of a code follows the decoder's table, one entry behind the encoder's. When the table is full the encoder either clears it or goes on without adding entries.
const lzwEncode = (data: Uint8Array, earlyChange: 0 | 1, clearWhenFull: boolean): Array<readonly [number, number]> => {
  const codes: Array<readonly [number, number]> = [];
  let table = new Map<string, number>();
  let next = 258;
  const reset = (): void => {
    table = new Map(Array.from({ length: 256 }, (_, byte) => [String.fromCodePoint(byte), byte]));
    next = 258;
  };
  const emit = (code: number): void => {
    codes.push([code, codeWidth(next - 1, earlyChange)]);
  };
  reset();
  emit(CLEAR);
  let current = '';
  for (const byte of data) {
    const extended = current + String.fromCodePoint(byte);
    if (table.has(extended)) {
      current = extended;
      continue;
    }
    emit(table.get(current) ?? Number.NaN);
    if (next < 4096) {
      table.set(extended, next++);
    } else if (clearWhenFull) {
      emit(CLEAR);
      reset();
    }
    current = String.fromCodePoint(byte);
  }
  if (current !== '') {
    emit(table.get(current) ?? Number.NaN);
  }
  emit(EOD);
  return codes;
};

// A reference LZWDecode decoder (ISO 32000-1:2008, 7.4.4.2) that keeps each table entry as its own array and reads codes with division, written apart from decodeLzw's flat tables; like it, it writes each code's bytes to the output at once, and its ParseError offset is the byte that ends the code.
const referenceLzw = (data: Uint8Array, earlyChange: number, output: BoundedOutput): FilterOutput => {
  const early = earlyChange === 0 ? 0 : 1;
  const table: Array<Uint8Array> = Array.from({ length: 256 }, (_, byte) => Uint8Array.of(byte));
  table.push(new Uint8Array(), new Uint8Array());
  let width = 9;
  let buffer = 0;
  let bits = 0;
  let previous: Uint8Array | undefined;
  for (const [offset, byte] of data.entries()) {
    buffer = buffer * 256 + byte;
    bits += 8;
    while (bits >= width) {
      const divisor = 2 ** (bits - width);
      const code = Math.floor(buffer / divisor);
      buffer %= divisor;
      bits -= width;
      if (code === EOD) {
        return { data: output.toUint8Array(), end: offset + 1 };
      }
      if (code === CLEAR) {
        table.length = 258;
        width = 9;
        previous = undefined;
        continue;
      }
      let entry = table[code];
      if (entry === undefined) {
        if (code !== table.length || previous === undefined) {
          throw new ParseError('LZWDecode data holds a code that is not in the table', offset, 'stream-data');
        }
        entry = Uint8Array.of(...previous, previous[0] ?? 0);
      }
      output.pushBytes(entry);
      if (previous !== undefined && table.length < 4096) {
        table.push(Uint8Array.of(...previous, entry[0] ?? 0));
      }
      previous = entry;
      if (table.length + early >= 2 ** width && width < 12) {
        width++;
      }
    }
  }
  return { data: output.toUint8Array(), end: undefined };
};

// The outcome of an LZWDecode decoder writing to an output of `outputLimit` bytes under a processed-bytes meter of `meterLimit`, if any, and the bytes it wrote and left uncharged.
const decodeLzwWith = (decode: (output: BoundedOutput) => FilterOutput, outputLimit: number, meterLimit: number | undefined) => {
  const output = new BoundedOutput(outputLimit, 'LZWDecode', meterLimit === undefined ? undefined : processedBytesBudget(meterLimit));
  return { result: outcome(() => decode(output)), written: output.length, uncharged: output.uncharged };
};

// A test-side ASCII85 encoder (ISO 32000-1:2008, 7.4.3): four bytes to five base-85 digits from !, z for four zero bytes, and a final group of n bytes padded with zeros and cut to n + 1 digits.
const ascii85Encode = (data: Uint8Array): string => {
  let text = '';
  for (let offset = 0; offset < data.length; offset += 4) {
    const count = Math.min(4, data.length - offset);
    let value = 0;
    for (let index = 0; index < 4; index++) {
      value = value * 256 + (data[offset + index] ?? 0) * (index < count ? 1 : 0);
    }
    if (count === 4 && value === 0) {
      text += 'z';
      continue;
    }
    const digits: Array<string> = [];
    for (let index = 0; index < 5; index++) {
      digits.unshift(String.fromCodePoint(0x21 + (value % 85)));
      value = Math.floor(value / 85);
    }
    text += digits.slice(0, count + 1).join('');
  }
  return text;
};

const hexEncode = (data: Uint8Array): string => [...data].map(byte => byte.toString(16).padStart(2, '0')).join('');

// Inserts each white-space character at the position given for it, counted in the text before any insertion.
const withWhiteSpace = (text: string, insertions: ReadonlyArray<readonly [number, string]>): string => {
  let spaced = text;
  for (const [position, space] of insertions.toSorted(([left], [right]) => right - left)) {
    const at = Math.min(position, spaced.length);
    spaced = spaced.slice(0, at) + space + spaced.slice(at);
  }
  return spaced;
};

// Up to maxLength pseudo-random bytes masked with mask, drawn from a length and a seed, so a failure shrinks in a few steps rather than byte by byte through thousands of bytes.
const seeded = (maxLength: number, mask: number): fc.Arbitrary<Uint8Array> =>
  fc.tuple(fc.integer({ min: 0, max: maxLength }), fc.nat({ max: 0xff_ff_ff_ff })).map(([length, seed]) => seededBytes(length, seed).map(byte => byte & mask));

describe('stream filters', () => {
  it('decodes ASCIIHexDecode data, ignoring white space and padding an odd final digit', () => {
    expect(decodeAsciiHex(latin1Bytes('90 1f\nA3>'), LIMIT)).toStrictEqual(Uint8Array.of(0x90, 0x1f, 0xa3));
    expect(decodeAsciiHex(latin1Bytes('901FA>trailing'), LIMIT)).toStrictEqual(Uint8Array.of(0x90, 0x1f, 0xa0));
    expect(() => decodeAsciiHex(latin1Bytes('9G>'), LIMIT)).toThrow(ParseError);
  });

  it('decodes ASCII85Decode groups, z and a final partial group', () => {
    const decoded = decodeAscii85(latin1Bytes('9jqo^BlbD-BleB1DJ+*+F(f,q~>'), LIMIT);
    expect(new TextDecoder().decode(decoded)).toBe('Man is distinguished');
    expect(decodeAscii85(latin1Bytes('z 9jqo ^~>'), LIMIT)).toStrictEqual(Uint8Array.of(0, 0, 0, 0, 77, 97, 110, 32));
    expect(decodeAscii85(latin1Bytes('9jqo~>'), LIMIT)).toStrictEqual(Uint8Array.of(77, 97, 110));
    expect(decodeAscii85(latin1Bytes('s8W-!~>'), LIMIT)).toStrictEqual(Uint8Array.of(255, 255, 255, 255));
  });

  it('rejects the ASCII85Decode sequences 7.4.3 says never occur', () => {
    for (const text of ['9jzqo~>', 's8W-"~>', '9~>', '9jqo{~>']) {
      expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(ParseError);
      expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(expect.objectContaining({ reason: 'stream-data' }));
    }
  });

  it('decodes RunLengthDecode literal and repeated runs up to EOD', () => {
    expect(decodeRunLength(Uint8Array.of(2, 1, 2, 3, 254, 9, 128, 7), LIMIT)).toStrictEqual(Uint8Array.of(1, 2, 3, 9, 9, 9));
    expect(() => decodeRunLength(Uint8Array.of(5, 1), LIMIT)).toThrow(ParseError);
    expect(() => decodeRunLength(Uint8Array.of(129, 1), 10)).toThrow(ResourceLimitError);
    expect(() => decodeRunLength(Uint8Array.of(129, 1), 10)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('decodes the LZW example of 7.4.4.2', () => {
    const encoded = Uint8Array.of(0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01);
    expect(decodeLzw(encoded, { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.of(45, 45, 45, 45, 45, 65, 45, 45, 45, 66));
  });

  it('widens LZW codes one code early by default and at the table boundary with EarlyChange 0', () => {
    // 253 literal codes after a clear fill the table to entry 510, so the next code is written with 10 bits when EarlyChange is 1.
    const literals = Array.from({ length: 254 }, (_, index) => [index % 200, 9] as const);
    const expected = Uint8Array.from(literals.map(([code]) => code));
    const early = packCodes([[256, 9], ...literals, [257, 10]]);
    const late = packCodes([[256, 9], ...literals, [257, 9]]);
    expect(decodeLzw(early, { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(expected);
    expect(decodeLzw(late, { earlyChange: 0, maxOutputBytes: LIMIT })).toStrictEqual(expected);
    expect(() =>
      decodeLzw(
        packCodes([
          [256, 9],
          [300, 9],
        ]),
        { earlyChange: 1, maxOutputBytes: LIMIT },
      ),
    ).toThrow(ParseError);
  });
});

describe('ASCIIHexDecode', () => {
  it('decodes every hexadecimal digit in both cases', () => {
    expect(decodeAsciiHex(latin1Bytes('0123456789abcdefABCDEF>'), LIMIT)).toStrictEqual(
      Uint8Array.of(0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xab, 0xcd, 0xef),
    );
  });

  // The characters on either side of 0-9, A-F and a-f.
  it.each(['/', ':', '@', 'G', '`', 'g'])('refuses %s at its offset', character => {
    expect(() => decodeAsciiHex(latin1Bytes(`12${character}4>`), LIMIT)).toThrow(
      expect.objectContaining({ name: 'ParseError', reason: 'stream-data', offset: 2 }),
    );
  });

  it.each([
    ['an odd final digit with no EOD', 'A', [0xa0]],
    ['no data', '', []],
    ['EOD alone', '>', []],
    ['every PDF white-space character', '1\u00002\t3\n4\f5\r6 >', [0x12, 0x34, 0x56]],
  ])('decodes %s', (_, text, expected) => {
    expect(decodeAsciiHex(latin1Bytes(text), LIMIT)).toStrictEqual(Uint8Array.from(expected));
  });

  it('accepts output up to maxOutputBytes and refuses a byte more, including the padded odd digit', () => {
    expect(decodeAsciiHex(latin1Bytes('0000'), 2)).toStrictEqual(Uint8Array.of(0, 0));
    expect(() => decodeAsciiHex(latin1Bytes('000000'), 2)).toThrow(ResourceLimitError);
    expect(() => decodeAsciiHex(latin1Bytes('000000'), 2)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeAsciiHex(latin1Bytes('0'), 1)).toStrictEqual(Uint8Array.of(0));
    expect(() => decodeAsciiHex(latin1Bytes('000'), 1)).toThrow(ResourceLimitError);
    expect(() => decodeAsciiHex(latin1Bytes('000'), 1)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('ASCII85Decode', () => {
  it.each([
    ['the lowest group, !!!!!', '!!!!!~>', [0, 0, 0, 0]],
    ['a group ending in u, the highest digit', '!!!!u~>', [0, 0, 0, 84]],
    // The encoder pads a final group of n bytes with zeros; the decoder must pad with u for the n bytes to come back, which padding with ! would not give for these two.
    ['a final group of two characters', '9`~>', [77]],
    ['a final group of three characters', '9jn~>', [77, 97]],
    ['data with no EOD', '9jqo^', [77, 97, 110, 32]],
    ['data with bytes after EOD', '9jqo^~>9jqo^{', [77, 97, 110, 32]],
    ['a group split by every PDF white-space character', '9\u0000j\tq\no\f^\r ~>', [77, 97, 110, 32]],
  ])('decodes %s', (_, text, expected) => {
    expect(decodeAscii85(latin1Bytes(text), LIMIT)).toStrictEqual(Uint8Array.from(expected));
  });

  // The characters just outside ! to u, and a control character that is not PDF white space.
  it.each([
    ['v', '9jqo^v~>', 5],
    ['the control character U+0001', '9jqo^\u0001~>', 5],
    ['the space-like but not white-space U+00A0', '9j qo~>', 2],
  ])('refuses %s at its offset', (_, text, offset) => {
    expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'stream-data', offset }));
  });

  // ISO 32000-1:2008, 7.4.3: a group whose value exceeds 2^32 - 1 never occurs, and a final partial group, padded with u, is one such group. Each pair is the highest accepted final group of its length and the next one up.
  it.each([
    ['s7~>', [255]],
    ['s8V~>', [255, 255]],
    ['s8W,~>', [255, 255, 255]],
  ])('decodes the final partial group %s, whose padded value is below 2^32', (text, expected) => {
    expect(decodeAscii85(latin1Bytes(text), LIMIT)).toStrictEqual(Uint8Array.from(expected));
  });

  it.each(['s8~>', 's8W~>', 's8W-~>'])('refuses the final partial group %s, whose padded value exceeds 2^32 - 1', text => {
    expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(ParseError);
    expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(/2\^32/u);
    expect(() => decodeAscii85(latin1Bytes(text), LIMIT)).toThrow(expect.objectContaining({ reason: 'stream-data' }));
  });

  it('accepts output up to maxOutputBytes and refuses a byte more', () => {
    expect(decodeAscii85(latin1Bytes('z~>'), 4)).toStrictEqual(new Uint8Array(4));
    expect(() => decodeAscii85(latin1Bytes('z~>'), 3)).toThrow(ResourceLimitError);
    expect(() => decodeAscii85(latin1Bytes('z~>'), 3)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeAscii85(latin1Bytes('9jn~>'), 2)).toStrictEqual(Uint8Array.of(77, 97));
    expect(() => decodeAscii85(latin1Bytes('9jn~>'), 1)).toThrow(ResourceLimitError);
    expect(() => decodeAscii85(latin1Bytes('9jn~>'), 1)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('RunLengthDecode', () => {
  // ISO 32000-1:2008, 7.4.5: a length byte of 0 to 127 copies the next length + 1 bytes, and 129 to 255 repeats the next byte 257 - length times.
  const literals = Array.from({ length: 128 }, (_, index) => index + 1);
  it.each([
    ['length 0 as one literal byte', [0, 9], [9]],
    ['length 127 as 128 literal bytes', [127, ...literals], literals],
    ['length 129 as 128 repeats', [129, 7], Array.from({ length: 128 }, () => 7)],
    ['length 255 as 2 repeats', [255, 7], [7, 7]],
    ['a literal run that ends the data without EOD', [2, 1, 2, 3], [1, 2, 3]],
    ['a repeated run that ends the data without EOD', [254, 4], [4, 4, 4]],
    ['no data', [], []],
    ['EOD alone, ignoring what follows', [128, 1, 2], []],
  ])('decodes %s', (_, data, expected) => {
    expect(decodeRunLength(Uint8Array.from(data), LIMIT)).toStrictEqual(Uint8Array.from(expected));
  });

  it.each([
    ['a repeated run with no byte to repeat', [200], 0],
    ['a literal run one byte short', [1, 1, 2, 3, 4, 5, 6], 3],
  ])('refuses %s at its offset', (_, data, offset) => {
    expect(() => decodeRunLength(Uint8Array.from(data), LIMIT)).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'stream-data', offset }));
  });

  it('accepts a literal run up to maxOutputBytes and refuses a byte more', () => {
    expect(decodeRunLength(Uint8Array.of(2, 1, 2, 3), 3)).toStrictEqual(Uint8Array.of(1, 2, 3));
    expect(() => decodeRunLength(Uint8Array.of(2, 1, 2, 3), 2)).toThrow(ResourceLimitError);
    expect(() => decodeRunLength(Uint8Array.of(2, 1, 2, 3), 2)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('LZWDecode', () => {
  it('refuses a code equal to the next table entry right after a clear, where there is no previous sequence to extend', () => {
    const data = packCodes([
      [CLEAR, 9],
      [258, 9],
    ]);
    const decode = (): Uint8Array => decodeLzw(data, { earlyChange: 1, maxOutputBytes: LIMIT });
    expect(decode).toThrow(ParseError);
    // The second code ends in the third byte, 18 bits in.
    expect(decode).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 2 }));
  });

  // Tables one entry short of each boundary and at it, for both EarlyChange values; the code after the literals is EOD at the width the boundary calls for. A clear leaves 258 entries and every literal after the first adds one, so n literals leave 257 + n.
  it.each([
    [1, 1022, 10],
    [1, 1023, 11],
    [1, 2046, 11],
    [1, 2047, 12],
    [0, 1023, 10],
    [0, 1024, 11],
    [0, 2047, 11],
    [0, 2048, 12],
  ] as const)('with EarlyChange %i, reads the code after a table of %i entries with %i bits', (earlyChange, table, width) => {
    const literals = Array.from({ length: table - 257 }, (_, index) => (index * 7) % 256);
    const codes = [...literalCodes(literals, earlyChange), [EOD, width] as const];
    expect(decodeLzw(packCodes(codes), { earlyChange, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.from(literals));
  });

  it('stays at 12 bits once the table holds 4096 entries and still decodes its last entry', () => {
    const literals = Array.from({ length: 3839 }, (_, index) => (index * 7) % 256);
    // Entry 258 + n holds literal n followed by literal n + 1, so entry 4095 holds literals 3837 and 3838.
    const codes = [...literalCodes(literals, 1), [65, 12], [66, 12], [4095, 12], [EOD, 12]] as const;
    const expected = [...literals, 65, 66, literals[3837] ?? -1, literals[3838] ?? -1];
    expect(decodeLzw(packCodes(codes), { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.from(expected));
  });

  it('returns to 9-bit codes after a clear in mid-stream', () => {
    const literals = Array.from({ length: 300 }, (_, index) => index % 256);
    const codes = [...literalCodes(literals, 1), [CLEAR, 10], [65, 9], [66, 9], [258, 9], [EOD, 9]] as const;
    expect(decodeLzw(packCodes(codes), { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.from([...literals, 65, 66, 65, 66]));
  });

  it('decodes a stream that does not start with a clear and one that ends without EOD', () => {
    const codes = [
      [65, 9],
      [66, 9],
      [258, 9],
    ] as const;
    expect(decodeLzw(packCodes(codes), { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(latin1Bytes('ABAB'));
  });

  // The code that defines the next entry, read as the last code at 9 bits: the table then reaches the width boundary, so EOD follows at 10 bits.
  it.each([
    [1, 253],
    [0, 254],
  ] as const)('with EarlyChange %i, decodes the code that defines the next entry after %i literals and widens the code after it', (earlyChange, count) => {
    const literals = Array.from({ length: count }, (_, index) => (index * 7) % 256);
    const last = literals.at(-1) ?? -1;
    const codes = [...literalCodes(literals, earlyChange), [257 + count, 9], [EOD, 10]] as const;
    expect(decodeLzw(packCodes(codes), { earlyChange, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.from([...literals, last, last]));
  });

  it('decodes the code that defines entry 4095 and reads it again once the table is full', () => {
    const literals = Array.from({ length: 3838 }, (_, index) => (index * 7) % 256);
    const last = literals.at(-1) ?? -1;
    // 3838 literals leave 4095 entries, so code 4095 is the previous literal twice and fills the table, which takes no entry for the code after it.
    const codes = [...literalCodes(literals, 1), [4095, 12], [4095, 12], [EOD, 12]] as const;
    expect(decodeLzw(packCodes(codes), { earlyChange: 1, maxOutputBytes: LIMIT })).toStrictEqual(Uint8Array.from([...literals, last, last, last, last]));
  });

  it('accepts a table entry that fills maxOutputBytes and refuses one that passes it', () => {
    const data = packCodes([
      [CLEAR, 9],
      [65, 9],
      [66, 9],
      [258, 9],
      [EOD, 9],
    ]);
    expect(decodeLzw(data, { earlyChange: 1, maxOutputBytes: 4 })).toStrictEqual(latin1Bytes('ABAB'));
    expect(() => decodeLzw(data, { earlyChange: 1, maxOutputBytes: 3 })).toThrow(ResourceLimitError);
    expect(() => decodeLzw(data, { earlyChange: 1, maxOutputBytes: 3 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('where filtered data ends', () => {
  // ISO 32000-1:2008, 7.4.2 to 7.4.5: the end-of-data marker of each filter, and what follows it.
  it.each([
    ['ASCIIHexDecode data at its >', decodeAsciiHexInto, '41 42> EI', 6],
    ['ASCIIHexDecode data with no >', decodeAsciiHexInto, '41 42', undefined],
    ['ASCII85Decode data at its ~>', decodeAscii85Into, 'zz~> EI', 4],
    ['ASCII85Decode data whose ~ no > follows', decodeAscii85Into, 'zz~ > EI', undefined],
    ['ASCII85Decode data with no ~', decodeAscii85Into, 'zz', undefined],
    ['RunLengthDecode data at its 128, stepping over a run that holds 128', decodeRunLengthInto, '\u0001\u0080\u0080\u00ff\u0080\u0080 EI', 6],
    ['RunLengthDecode data with no 128', decodeRunLengthInto, '\u0000A\u00ffB', undefined],
  ] as const)('finds the end of %s, from one array and from every split of it', (_name, decoder, text, expected) => {
    const bytes = latin1Bytes(text);
    for (const input of [bytes, ...atEveryCut(bytes)]) {
      expect(decoder(input, new BoundedOutput(LIMIT, 'the filter', undefined)).end).toBe(expected);
    }
  });

  it('finds the end of LZWDecode data after the byte that holds the end of its EOD code, and none without one', () => {
    // Three 9-bit codes end in the fourth byte, and four in the fifth.
    const three = packCodes([
      [65, 9],
      [66, 9],
      [257, 9],
    ]);
    const four = packCodes([
      [65, 9],
      [66, 9],
      [65, 9],
      [257, 9],
    ]);
    const unended = packCodes([
      [65, 9],
      [66, 9],
    ]);
    expect(
      [Uint8Array.of(...three, 0x20, 0x45), four, unended].map(data => {
        const { data: decoded, end } = decodeLzwInto(data, { earlyChange: 1, output: new BoundedOutput(LIMIT, 'LZWDecode', undefined) });
        return [new TextDecoder('latin1').decode(decoded), end];
      }),
    ).toStrictEqual([
      ['AB', 4],
      ['ABA', 5],
      ['AB', undefined],
    ]);
  });
});

describe('properties', () => {
  const insertions = fc.array(fc.tuple(fc.nat({ max: 4096 }), fc.constantFrom(...WHITE_SPACE)), { maxLength: 12, size: 'max' });

  it('decodes ASCIIHexDecode data written by a test-side encoder, wherever white space falls', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512, size: 'max' }), insertions, fc.boolean(), (data, spaces, upper) => {
        const text = hexEncode(data);
        expect(decodeAsciiHex(latin1Bytes(`${withWhiteSpace(upper ? text.toUpperCase() : text, spaces)}>`), LIMIT)).toStrictEqual(data);
      }),
    );
  });

  it('decodes ASCII85Decode data written by a test-side encoder, wherever white space falls', async () => {
    const data = fc.oneof(fc.uint8Array({ maxLength: 512, size: 'max' }), fc.uint8Array({ max: 1, maxLength: 64, size: 'max' }));
    await fc.assert(
      fc.property(data, insertions, (bytes, spaces) => {
        expect(decodeAscii85(latin1Bytes(`${withWhiteSpace(ascii85Encode(bytes), spaces)}~>`), LIMIT)).toStrictEqual(bytes);
      }),
    );
  });

  it('decodes RunLengthDecode data built from literal and repeated runs', async () => {
    const run = fc.oneof(
      fc.uint8Array({ minLength: 1, maxLength: 128, size: 'max' }).map(bytes => ({ encoded: [bytes.length - 1, ...bytes], decoded: [...bytes] })),
      fc
        .tuple(fc.integer({ min: 2, max: 128 }), fc.nat({ max: 255 }))
        .map(([count, byte]) => ({ encoded: [257 - count, byte], decoded: Array.from({ length: count }, () => byte) })),
    );
    await fc.assert(
      fc.property(fc.array(run, { maxLength: 20, size: 'max' }), fc.boolean(), (runs, terminated) => {
        const encoded = [...runs.flatMap(({ encoded: bytes }) => bytes), ...(terminated ? [128] : [])];
        expect(decodeRunLength(Uint8Array.from(encoded), LIMIT)).toStrictEqual(Uint8Array.from(runs.flatMap(({ decoded }) => decoded)));
      }),
    );
  });

  it('decodes LZWDecode data written by a test-side encoder, through a full table and with either EarlyChange', async () => {
    // Long unstructured inputs fill the 4,096-entry table; inputs from two byte values build long entries.
    const data = fc.oneof(seeded(12_000, 255), seeded(2000, 1));
    await fc.assert(
      fc.property(data, fc.constantFrom(0, 1), fc.boolean(), (bytes, earlyChange, clearWhenFull) => {
        const decoded = decodeLzw(packCodes(lzwEncode(bytes, earlyChange, clearWhenFull)), { earlyChange, maxOutputBytes: LIMIT });
        expect(comparison(decoded, bytes)).toStrictEqual([bytes.byteLength, -1]);
      }),
    );
  });

  it('decodes LZWDecode data as the reference decoder does, with the same bytes, end, error and written and uncharged counts', async () => {
    // Encoder output, whole, cut short or with one bit flipped, or random bytes, which soon read a code past the table; a block of 4,500 to 6,000 random bytes written twice fills the table and then reads entries made just before it filled.
    const repeatedBlock = fc
      .tuple(fc.integer({ min: 4500, max: 6000 }), fc.nat({ max: 0xff_ff_ff_ff }))
      .map(([length, seed]) => seededBytes(length, seed))
      .map(block => Uint8Array.from([...block, ...block]));
    const encoded = fc
      .record({
        bytes: fc.oneof(seeded(12_000, 255), repeatedBlock, seeded(2000, 1)),
        earlyChange: fc.constantFrom<0 | 1>(0, 1),
        clearWhenFull: fc.boolean(),
        damage: fc.option(fc.tuple(fc.boolean(), fc.nat(), fc.nat(7)), { nil: undefined }),
      })
      .map(({ bytes, earlyChange, clearWhenFull, damage }) => {
        const data = packCodes(lzwEncode(bytes, earlyChange, clearWhenFull));
        if (damage === undefined) {
          return { data, earlyChange };
        }
        const [cut, position, bit] = damage;
        const at = position % (data.length + 1);
        return { data: cut ? data.subarray(0, at) : data.map((byte, index) => (index === at ? byte ^ (1 << bit) : byte)), earlyChange };
      });
    const random = fc.record({ data: seeded(600, 255), earlyChange: fc.constantFrom<0 | 1>(0, 1) });
    const limit = fc.oneof(fc.constant(LIMIT), fc.nat(16_000));
    const budget = fc.option(fc.nat(16_000), { nil: undefined });
    await fc.assert(
      fc.property(fc.oneof(encoded, random), cutPositions, limit, budget, ({ data, earlyChange }, cuts, outputLimit, meterLimit) => {
        expect(decodeLzwWith(output => decodeLzwInto(atCuts(data, cuts), { earlyChange, output }), outputLimit, meterLimit)).toStrictEqual(
          decodeLzwWith(output => referenceLzw(data, earlyChange, output), outputLimit, meterLimit),
        );
      }),
    );
  });
});

const readSpans = <T>(filter: string, decode: (output: BoundedOutput) => T, limit: number, budget = LIMIT) => {
  const output = new BoundedOutput(limit, filter, processedBytesBudget(budget));
  return { result: outcome(() => decode(output)), written: output.length };
};

const expectSpanLimits = <T>(read: (limit: number, budget?: number) => ReturnType<typeof readSpans<T>>, length: number) => {
  expect(read(length - 1).result).toStrictEqual({ type: ResourceLimitError, reason: 'max-decoded-bytes' });
  expect(read(length, length - 1).result).toStrictEqual({ type: ResourceLimitError, reason: 'max-processed-bytes' });
};

const readAsciiHexSpans = (data: StreamBytes, limit = LIMIT, budget?: number) =>
  readSpans('ASCIIHexDecode', output => decodeAsciiHexInto(data, output).data, limit, budget);

describe('segmented AsciiHex', () => {
  it('preserves pairs, whitespace, EOD and an odd final digit at every cut', () => {
    const data = latin1Bytes('d 5E19>xx');
    const expected = { result: { value: Uint8Array.of(0xd5, 0xe1, 0x90) }, written: 3 };
    for (const split of atEveryCut(data)) {
      expect(readAsciiHexSpans(split, 3, 3)).toStrictEqual(expected);
      expectSpanLimits((limit, budget) => readAsciiHexSpans(split, limit, budget), 3);
    }
  });

  it('preserves invalid digit offsets and missing EOD at every cut', () => {
    for (const text of ['2D cG4>', 'd 5E19']) {
      const bytes = latin1Bytes(text);
      for (const split of atEveryCut(bytes)) {
        expect(readAsciiHexSpans(split)).toStrictEqual(readAsciiHexSpans(bytes));
      }
    }
  });

  describe('properties', () => {
    it('decodes generated input equivalently across cuts', async () => {
      await fc.assert(
        fc.property(seeded(2048, 255), fc.boolean(), cutPositions, (bytes, upper, cuts) => {
          const text = hexEncode(bytes);
          const data = latin1Bytes(`${upper ? text.toUpperCase() : text}>`);
          expect(readAsciiHexSpans(atCuts(data, cuts))).toStrictEqual(readAsciiHexSpans(data));
        }),
      );
    });
  });
});

const readAscii85Spans = (data: StreamBytes, limit = LIMIT, budget?: number) =>
  readSpans('ASCII85Decode', output => decodeAscii85Into(data, output).data, limit, budget);

describe('segmented Ascii85', () => {
  it('preserves groups, z, a partial group and a split terminator at every cut', () => {
    const payload = Uint8Array.of(31, 97, 199, 13, 0, 0, 0, 0, 235, 19);
    const text = ascii85Encode(payload);
    const data = latin1Bytes(`${text}~>xyz`);
    const expected = { result: { value: payload }, written: payload.length };
    for (const split of atEveryCut(data)) {
      expect(readAscii85Spans(split, payload.length, payload.length)).toStrictEqual(expected);
      expectSpanLimits((limit, budget) => readAscii85Spans(split, limit, budget), payload.length);
    }
  });

  it('preserves corrupt group offsets and truncated terminators at every cut', () => {
    for (const text of ['z!z~>', 'zz!~>', 'zuuuuu~>', 'zz~', 'zz~ >']) {
      const bytes = latin1Bytes(text);
      for (const split of atEveryCut(bytes)) {
        expect(readAscii85Spans(split)).toStrictEqual(readAscii85Spans(bytes));
      }
    }
  });

  describe('properties', () => {
    it('decodes generated input equivalently across cuts', async () => {
      await fc.assert(
        fc.property(seeded(2048, 255), cutPositions, (bytes, cuts) => {
          const data = latin1Bytes(`${ascii85Encode(bytes)}~>`);
          expect(readAscii85Spans(atCuts(data, cuts))).toStrictEqual(readAscii85Spans(data));
        }),
      );
    });
  });
});

const readRunLengthSpans = (data: StreamBytes, limit = LIMIT, budget?: number) =>
  readSpans('RunLengthDecode', output => decodeRunLengthInto(data, output).data, limit, budget);

describe('segmented RunLength', () => {
  it('preserves literal and repeated runs and EOD at every cut', () => {
    const data = Uint8Array.of(2, 43, 128, 7, 254, 219, 128, 71);
    const payload = Uint8Array.of(43, 128, 7, 219, 219, 219);
    const expected = { result: { value: payload }, written: payload.length };
    for (const split of atEveryCut(data)) {
      expect(readRunLengthSpans(split, payload.length, payload.length)).toStrictEqual(expected);
      expectSpanLimits((limit, budget) => readRunLengthSpans(split, limit, budget), payload.length);
      expect(readRunLengthSpans(split, 2)).toStrictEqual({ result: { type: ResourceLimitError, reason: 'max-decoded-bytes' }, written: 0 });
      expect(readRunLengthSpans(split, 2, 1)).toStrictEqual(readRunLengthSpans(data, 2, 1));
    }
  });

  it('preserves truncated run errors at every cut', () => {
    for (const bytes of [Uint8Array.of(0, 23, 1, 29), Uint8Array.of(0, 23, 255)]) {
      for (const split of atEveryCut(bytes)) {
        expect(readRunLengthSpans(split)).toStrictEqual(readRunLengthSpans(bytes));
        expect(readRunLengthSpans(split, 1)).toStrictEqual(readRunLengthSpans(bytes, 1));
      }
    }
  });

  it('decodes a complete final run without an EOD byte at every cut', () => {
    const literal = Uint8Array.of(254, 219, 2, 43, 128, 7);
    const repeated = Uint8Array.of(2, 43, 128, 7, 254, 219);
    for (const [bytes, payload] of [
      [literal, Uint8Array.of(219, 219, 219, 43, 128, 7)],
      [repeated, Uint8Array.of(43, 128, 7, 219, 219, 219)],
    ] as const) {
      const expected = { result: { value: payload }, written: payload.length };
      expect(readRunLengthSpans(bytes)).toStrictEqual(expected);
      for (const split of atEveryCut(bytes)) {
        expect(readRunLengthSpans(split)).toStrictEqual(expected);
      }
    }
  });

  describe('properties', () => {
    it('decodes generated runs equivalently across cuts', async () => {
      const run = fc.oneof(
        fc.uint8Array({ minLength: 1, maxLength: 128 }).map(bytes => [bytes.length - 1, ...bytes]),
        fc.tuple(fc.integer({ min: 129, max: 255 }), fc.integer({ min: 0, max: 255 })),
      );
      await fc.assert(
        fc.property(fc.array(run, { minLength: 16, maxLength: 64 }), cutPositions, (runs, cuts) => {
          const data = Uint8Array.of(...runs.flat(), 128);
          expect(readRunLengthSpans(atCuts(data, cuts))).toStrictEqual(readRunLengthSpans(data));
        }),
      );
    });
  });
});

const readLzwSpans = (data: StreamBytes, earlyChange: number, limit = LIMIT, budget?: number) =>
  readSpans('LZWDecode', output => decodeLzwInto(data, { earlyChange, output }), limit, budget);

describe('segmented Lzw', () => {
  it.each([0, 1] as const)('preserves split codes and EOD with EarlyChange %i at every cut', earlyChange => {
    const payload = Uint8Array.of(67, 91, 67, 91, 67, 207);
    const data = packCodes(lzwEncode(payload, earlyChange, false));
    for (const split of atEveryCut(data)) {
      expect(readLzwSpans(split, earlyChange, payload.length, payload.length)).toStrictEqual({
        result: { value: { data: payload, end: data.length } },
        written: payload.length,
      });
      expectSpanLimits((limit, budget) => readLzwSpans(split, earlyChange, limit, budget), payload.length);
    }
  });

  it('preserves undefined-code offsets and truncated codes at every cut', () => {
    const corrupt = packCodes([
      [256, 9],
      [83, 9],
      [291, 9],
      [257, 9],
    ]);
    const incomplete = corrupt.subarray(0, 3);
    for (const bytes of [corrupt, incomplete]) {
      for (const split of atEveryCut(bytes)) {
        expect(readLzwSpans(split, 1)).toStrictEqual(readLzwSpans(bytes, 1));
      }
    }
  });

  describe('properties', () => {
    it('decodes generated codes equivalently across cuts, including width changes and table clears', async () => {
      await fc.assert(
        fc.property(seeded(12_000, 255), fc.constantFrom(0, 1), fc.boolean(), cutPositions, (bytes, earlyChange, clear, cuts) => {
          const data = packCodes(lzwEncode(bytes, earlyChange, clear));
          expect(readLzwSpans(atCuts(data, cuts), earlyChange)).toStrictEqual(readLzwSpans(data, earlyChange));
        }),
      );
    });
  });
});

// `data` after three bytes of other content and before more of it.
const surrounded = (data: Uint8Array): Uint8Array => Uint8Array.of(0x49, 0x44, 0x20, ...data, 0x20, 0x45, 0x49, 0x20);

describe('the end of encoded data in other content', () => {
  it('ends RunLengthDecode data after the first length byte of 128, counting the bytes of its runs', () => {
    // 2 literal bytes, one of them 128, and 3 repeats of 128.
    const data = Uint8Array.of(1, 128, 7, 254, 128, 128);
    expect([runLengthDataEnd(surrounded(data), 3), runLengthDataEnd(data.subarray(0, 5), 0), runLengthDataEnd(data.subarray(0, 4), 0)]).toStrictEqual([
      { end: 9, reached: 9, decoded: 5 },
      { end: undefined, reached: 5, decoded: 5 },
      { end: undefined, reached: 4, decoded: 5 },
    ]);
  });

  it.each([
    ['its marker', '5l~>', 7],
    ['a marker whose characters white space separates', '5l~ \n>', 9],
    ['z and an EI among its digits', 'z EI z~>', 11],
    ['a character outside the encoding before the marker', '5lv~>', undefined],
    ['a ~ that no > follows', '5l~x>', undefined],
  ])('ends ASCII85Decode data at %s', (_, text, end) => {
    expect(ascii85DataEnd(surrounded(latin1Bytes(text)), 3).end).toBe(end);
  });

  it('finds no end for ASCII85Decode data that the content ends inside', () => {
    expect([ascii85DataEnd(latin1Bytes('5l'), 0), ascii85DataEnd(latin1Bytes('5l~ '), 0)]).toStrictEqual([
      { end: undefined, reached: 2 },
      { end: undefined, reached: 4 },
    ]);
  });

  it('finds no end for LZWDecode data with a code that is not in the table', () => {
    const corrupt = packCodes([
      [256, 9],
      [83, 9],
      [291, 9],
      [257, 9],
    ]);
    expect(lzwDataEnd(corrupt, 0, 1)).toStrictEqual({ end: undefined, reached: 4, decoded: 1 });
  });

  describe('properties', () => {
    it('ends LZWDecode data after its EOD code, counting the bytes it decodes to, across width changes and full tables', async () => {
      await fc.assert(
        fc.property(seeded(12_000, 255), fc.constantFrom(0, 1), fc.boolean(), (bytes, earlyChange, clear) => {
          const data = packCodes(lzwEncode(bytes, earlyChange, clear));
          expect(lzwDataEnd(surrounded(data), 3, earlyChange)).toStrictEqual({ end: 3 + data.length, reached: 3 + data.length, decoded: bytes.length });
        }),
      );
    });

    it('ends RunLengthDecode data where the decoder does', async () => {
      await fc.assert(
        fc.property(fc.uint8Array({ maxLength: 400 }), bytes => {
          const data = surrounded(bytes);
          const decoded = outcome(() => decodeRunLengthInto(data.subarray(3), new BoundedOutput(LIMIT, 'RunLengthDecode', undefined)));
          const { end, decoded: length } = runLengthDataEnd(data, 3);
          // A run the data ends inside is an error of the decoder.
          expect('value' in decoded ? { end: end === undefined ? undefined : end - 3, length } : end).toStrictEqual(
            'value' in decoded ? { end: decoded.value.end, length: decoded.value.data.length } : undefined,
          );
        }),
      );
    });
  });
});
