import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { WalkLimits } from '../object/valueWalk.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { formatLength, mm, pt } from '../length/length.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import {
  PdfDictionaryEntries,
  lockedRealPrecision,
  pdfArray,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pdfNameFromBytes,
  pdfReal,
  pdfReference,
  pdfString,
} from '../object/pdfObject.ts';
import { DEFAULT_WALK_LIMITS, ValueWalk } from '../object/valueWalk.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';

import { serializeObject, writeDirectWith } from './serializeObject.ts';

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
const nested = (value: PdfDirectObject, depth: number): PdfDirectObject => {
  let result = value;
  for (let level = 0; level < depth; level++) {
    result = pdfArray([result]);
  }
  return result;
};
const sparseArrays = [
  [
    'a hole',
    (): Array<PdfDirectObject> => {
      const items = [pdfInteger(1)];
      items[2] = pdfInteger(3);
      return items;
    },
  ],
  [
    'an undefined item',
    (): Array<PdfDirectObject> => {
      const items = [pdfInteger(1), pdfInteger(2), pdfInteger(3)];
      Reflect.set(items, 1, undefined);
      return items;
    },
  ],
] as const;
const write = (object: Parameters<typeof serializeObject>[0]): string => ascii(serializeObject(object, { fractionDigits: 5 }));
const xor = (left: number, right: number): number => {
  let result = 0;
  let place = 1;
  for (let index = 0; index < 32; index++) {
    if (Math.floor(left / place) % 2 !== Math.floor(right / place) % 2) {
      result += place;
    }
    place *= 2;
  }
  return result;
};

const writeWith = (value: PdfDirectObject, limits: WalkLimits): string => {
  const writer = new ByteWriter();
  writeDirectWith(writer, value, { kind: 'checked', options: { fractionDigits: 5 } }, new ValueWalk('the value', limits));
  return ascii(writer.toUint8Array());
};

describe('object serialization', () => {
  it('starts repeated-value accounting at the serialization depth boundary', () => {
    const shared = pdfArray([pdfInteger(17), pdfInteger(29)]);
    const value = pdfArray([shared, shared]);
    const limits = { recursionDepth: 1, trackAfterValues: 1000, maxRepeatedValues: 2 };
    expect(writeWith(value, limits)).toBe('[[17 29] [17 29]]');
    const write = () => writeWith(value, { ...limits, maxRepeatedValues: 1 });
    expect(write).toThrow(ResourceLimitError);
    expect(write).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it.each(['array', 'dictionary'] as const)('writes %s nesting deeper than a call stack holds', kind => {
    const depth = 100_000;
    let value: PdfDirectObject = pdfInteger(7);
    for (let level = 0; level < depth; level++) {
      value = kind === 'array' ? pdfArray([value, pdfInteger(level % 10)]) : pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, value]]));
    }
    const levels = Array.from({ length: depth }, (_, level) => level);
    const expected =
      kind === 'array'
        ? `${'['.repeat(depth)}7${levels.map(level => ` ${String(level % 10)}]`).join('')}`
        : `${'<</K'.repeat(depth - 1)}<</K 7${'>>'.repeat(depth)}`;
    expect(write(value)).toBe(expected);
  });

  it('writes an array or dictionary each time it occurs when it does not contain itself', () => {
    const pair = pdfArray([pdfInteger(7), pdfInteger(11)]);
    const entries = new PdfDictionaryEntries([[pdfName('P').bytes, pair]]);
    const value = pdfArray([pair, pdfArray([pair, pdfDictionary(entries)]), pdfDictionary(entries)]);
    expect(write(value)).toBe('[[7 11] [[7 11] <</P[7 11]>>] <</P[7 11]>>]');
  });

  it.each([
    [
      'an array',
      () => {
        const value = pdfArray([pdfInteger(7)]);
        value.items.push(pdfArray([pdfInteger(11), value]));
        return value;
      },
    ],
    [
      'a dictionary',
      () => {
        const value = pdfDictionary();
        value.entries.set(pdfName('Kids').bytes, pdfArray([value]));
        return value;
      },
    ],
    [
      'an array through another wrapper of its items',
      () => {
        const items: Array<PdfDirectObject> = [pdfInteger(7)];
        items.push(pdfArray(items));
        return pdfArray(items);
      },
    ],
    [
      'a dictionary through another wrapper of its entries',
      () => {
        const entries = new PdfDictionaryEntries();
        entries.set(pdfName('Self').bytes, pdfDictionary(entries));
        return pdfDictionary(entries);
      },
    ],
  ] as const)('refuses %s that contains itself', (_, build) => {
    const run = () => write(build());
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
  });

  it('writes a name tree leaf of 100,000 names that reuse one destination array', () => {
    const destination = pdfArray([pdfReference(3, 0), pdfName('Fit')]);
    const labels = Array.from({ length: 100_000 }, (_, index) => `n${String(index).padStart(6, '0')}`);
    const names = labels.flatMap(label => [pdfString(new TextEncoder().encode(label)), destination]);
    expect(write(pdfDictionary(new PdfDictionaryEntries([[pdfName('Names').bytes, pdfArray(names)]])))).toBe(
      `<</Names[${labels.map(label => `(${label}) [3 0 R /Fit]`).join(' ')}]>>`,
    );
  });

  it('writes a stitching function whose Functions array reuses one function 7,000 times', () => {
    const exponential = pdfDictionary(
      new PdfDictionaryEntries([
        [pdfName('FunctionType').bytes, pdfInteger(2)],
        [pdfName('Domain').bytes, pdfArray([pdfInteger(0), pdfInteger(1)])],
        [pdfName('C0').bytes, pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(0), pdfInteger(0)])],
        [pdfName('C1').bytes, pdfArray([pdfInteger(0), pdfInteger(1), pdfInteger(0), pdfInteger(0)])],
        [pdfName('N').bytes, pdfInteger(1)],
      ]),
    );
    const stitching = pdfDictionary(new PdfDictionaryEntries([[pdfName('Functions').bytes, pdfArray(Array.from({ length: 7000 }, () => exponential))]]));
    expect(write(stitching)).toBe(
      `<</Functions[${Array.from({ length: 7000 }, () => '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>').join(' ')}]>>`,
    );
  });

  it.each(sparseArrays)('refuses an array with %s, at the top, nested, and past the call-stack depth', (_, items) => {
    for (const depth of [0, 1, 300]) {
      const run = () => write(nested(pdfArray(items()), depth));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'sparse-array' }));
    }
  });

  describe('under small walk limits', () => {
    const one = pdfArray([pdfInteger(7)]);
    const ints = pdfArray(Array.from({ length: 20 }, () => pdfInteger(5)));

    it('allows as many repeated values as the limit and refuses one more', () => {
      const limits = { recursionDepth: 3, trackAfterValues: 0, maxRepeatedValues: 6 };
      expect(writeWith(pdfArray(Array.from({ length: 7 }, () => one)), limits)).toBe(`[${Array.from({ length: 7 }, () => '[7]').join(' ')}]`);
      const over = () => writeWith(pdfArray(Array.from({ length: 8 }, () => one)), limits);
      expect(over).toThrow(ResourceLimitError);
      expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });

    it('counts only the repeats met once more values than the threshold have been met', () => {
      const limits = { recursionDepth: 3, trackAfterValues: 20, maxRepeatedValues: 6 };
      const ones = Array.from({ length: 8 }, () => one);
      // Seven repeats before 20 values pass, then seven after.
      expect(writeWith(pdfArray([...ones, ints]), limits)).toBe(
        `[${Array.from({ length: 8 }, () => '[7]').join(' ')} [${Array.from({ length: 20 }, () => '5').join(' ')}]]`,
      );
      const over = () => writeWith(pdfArray([ints, ...ones]), limits);
      expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });

    it('writes the same bytes on both sides of the recursion depth', () => {
      for (const depth of [1, 2, 3, 4, 5]) {
        const value = nested(pdfArray([pdfInteger(1), pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, one]]))]), depth);
        expect(writeWith(value, { recursionDepth: 3, trackAfterValues: 1_000_000, maxRepeatedValues: 6 })).toBe(write(value));
      }
    });

    it('refuses a cycle whether identities are first checked on the call stack or on its own stack', () => {
      const cycle = pdfArray([pdfInteger(7)]);
      cycle.items.push(pdfArray([cycle]));
      for (const limits of [
        { recursionDepth: 1000, trackAfterValues: 0, maxRepeatedValues: 6 },
        { recursionDepth: 3, trackAfterValues: 1_000_000, maxRepeatedValues: 6 },
      ]) {
        const run = () => writeWith(cycle, limits);
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
      }
    });

    it('refuses 18 levels of shared arrays that would expand to 2^18 values', () => {
      let value: PdfDirectObject = pdfInteger(7);
      for (let level = 0; level < 18; level++) {
        value = pdfArray([value, value]);
      }
      const run = () => writeWith(value, { recursionDepth: 256, trackAfterValues: 1000, maxRepeatedValues: 1000 });
      expect(run).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });
  });

  it('writes primitive objects and arrays', () => {
    expect(write({ kind: 'null' })).toBe('null');
    expect(write({ kind: 'boolean', value: false })).toBe('false');
    expect(write({ kind: 'boolean', value: true })).toBe('true');
    expect(write(pdfInteger(-5))).toBe('-5');
    expect(write(pdfReal(0.000015))).toBe('0.00002');
    const array = pdfArray([pdfInteger(1), pdfName('X'), { kind: 'null' }]);
    expect(write(array)).toBe('[1 /X null]');
  });

  it.each([
    [0, '0'],
    [-0, '0'],
    [1, '1'],
    [-1, '-1'],
    [2_147_483_647, '2147483647'],
    [-2_147_483_647, '-2147483647'],
  ])('writes an in-range whole real %s as the integer token %s', (value, expected) => {
    for (const fractionDigits of [0, 5, 10]) {
      for (const real of [pdfReal(value), pdfReal(pt(value))]) {
        expect(ascii(serializeObject(real, { fractionDigits }))).toBe(expected);
      }
    }
  });

  it.each([
    [2_147_483_648, '2147483648.0'],
    [-2_147_483_648, '-2147483648.0'],
    [3e9, '3000000000.0'],
    [-3e9, '-3000000000.0'],
    [1e21, '1000000000000000000000.0'],
    [3.403e38, '340300000000000000000000000000000000000.0'],
  ])('preserves the real type of %s as %s', (value, expected) => {
    for (const fractionDigits of [0, 5, 10]) {
      for (const real of [pdfReal(value), pdfReal(pt(value))]) {
        const bytes = serializeObject(real, { fractionDigits });
        expect(ascii(bytes)).toBe(expected);
        const lexer = new Lexer({ bytes, base: 0, final: true }, 0, {
          maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          names: new Map(),
          warn: warning => expect.unreachable(warning.detail),
        });
        const parsed = parseObject(lexer, 256);
        const expectedReal = pdfReal(Number(expected));
        expect(parsed).toStrictEqual(expectedReal);
      }
    }
  });

  it.each([
    [2.5, 0, '2'],
    [-0.000005, 5, '0'],
    [2_147_483_647.4, 0, '2147483647'],
    [-2_147_483_647.4, 0, '-2147483647'],
    [2_147_483_647.5, 0, '2147483648.0'],
    [-2_147_483_647.5, 0, '-2147483648.0'],
    [2_147_483_648.5, 5, '2147483648.5'],
    [-2_147_483_648.5, 5, '-2147483648.5'],
  ])('writes the rounded value of %s at %i digits as %s', (value, fractionDigits, expected) => {
    for (const real of [pdfReal(value), pdfReal(pt(value))]) {
      expect(ascii(serializeObject(real, { fractionDigits }))).toBe(expected);
    }
  });

  it('writes invalid tokens verbatim, separated from what precedes them', () => {
    const bytes = new TextEncoder().encode('--300');
    const invalid = { kind: 'invalid', bytes, reason: 'malformed-number' } as const;
    const entries = new PdfDictionaryEntries([[pdfName('Count').bytes, invalid]]);
    const array = pdfArray([pdfInteger(1), invalid]);
    expect(write(array)).toBe('[1 --300]');
    expect(write(pdfDictionary(entries))).toBe('<</Count --300>>');
  });

  it('rejects invalid tokens that are not one run of regular characters', () => {
    for (const text of ['', '1 2', '1/2', '(x)', '%', '\n']) {
      const bytes = new TextEncoder().encode(text);
      expect(() => write({ kind: 'invalid', bytes, reason: 'malformed-number' })).toThrow(InvalidArgumentError);
    }
  });

  it('escapes names without losing their original bytes', () => {
    const special = pdfNameFromBytes(new Uint8Array([0x41, 0x23, 0x20, 0xff]));
    const shiftJis = pdfNameFromBytes(new Uint8Array([0x82, 0xa0]));
    const delimiters = pdfNameFromBytes(new Uint8Array([0x28, 0x29, 0x2f, 0x25]));
    expect(write(special)).toBe('/A#23#20#FF');
    expect(write(shiftJis)).toBe('/#82#A0');
    expect(write(delimiters)).toBe('/#28#29#2F#25');
    expect(write(pdfNameFromBytes(new Uint8Array([0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x7f])))).toBe('/#3C#3E#5B#5D#7B#7D#7F');
    expect(write(pdfNameFromBytes(new Uint8Array([0x21, 0x7e])))).toBe('/!~');
    expect(write(pdfName(''))).toBe('/');
  });

  it('rejects hand-built names with a null byte or more than 127 bytes', () => {
    expect(() => write({ kind: 'name', bytes: new Uint8Array([0x41, 0]) })).toThrow(InvalidArgumentError);
    expect(() => write({ kind: 'name', bytes: new Uint8Array(128).fill(0x41) })).toThrow(InvalidArgumentError);
    expect(write({ kind: 'name', bytes: new Uint8Array(127).fill(0x41) })).toBe(`/${'A'.repeat(127)}`);
  });

  it('writes literal and hex strings with exact escapes', () => {
    const controls = pdfString(new Uint8Array([0x0d, 0x0a, 0x09, 0x08, 0x0c]));
    const escaped = pdfString(new Uint8Array([0x5c, 0x28, 0x29, 0x00, 0xff]));
    const hex = pdfString(new Uint8Array([0x00, 0xff]), 'hex');
    expect(write(controls)).toBe(String.raw`(\r\n\t\b\f)`);
    expect(write(escaped)).toBe(String.raw`(\\\(\)\000\377)`);
    expect(write(hex)).toBe('<00FF>');
  });

  // ISO 32000-1:2008, 7.3.4.2: bytes outside the printable range 0x20 to 0x7e are written as octal escapes.
  it.each([
    [[0x1f], String.raw`(\037)`],
    [[0x20], '( )'],
    [[0x7e], '(~)'],
    [[0x7f], String.raw`(\177)`],
    [[], '()'],
  ])('writes the literal string of bytes %o as %s', (bytes, expected) => {
    expect(write(pdfString(Uint8Array.from(bytes)))).toBe(expected);
  });

  it('writes an empty hex string', () => {
    expect(write(pdfString(new Uint8Array(), 'hex'))).toBe('<>');
  });

  // ISO 32000-1:2008, 7.2.2: a name followed by a regular character would read as a longer name, so such values are separated by a space.
  it('separates dictionary values that start with a regular character from their key', () => {
    const invalid = { kind: 'invalid', bytes: new TextEncoder().encode('--1'), reason: 'malformed-number' } as const;
    const entries = new PdfDictionaryEntries([
      [pdfName('A').bytes, { kind: 'boolean', value: true }],
      [pdfName('B').bytes, pdfReal(1.5)],
      [pdfName('C').bytes, pdfReference(2, 0)],
      [pdfName('D').bytes, invalid],
      [pdfName('E').bytes, pdfName('N')],
      [pdfName('F').bytes, pdfArray([pdfInteger(1)])],
      [pdfName('G').bytes, pdfDictionary()],
      [pdfName('H').bytes, pdfString(new Uint8Array([0x78]))],
      [pdfName('I').bytes, pdfString(new Uint8Array([0]), 'hex')],
    ]);
    expect(write(pdfDictionary(entries))).toBe('<</A true/B 1.5/C 2 0 R/D --1/E/N/F[1]/G<<>>/H(x)/I<00>>>');
  });

  it('nests arrays and dictionaries', () => {
    const inner = new PdfDictionaryEntries([[pdfName('A').bytes, pdfInteger(1)]]);
    expect(write(pdfArray([pdfArray([pdfInteger(1)]), pdfDictionary(inner)]))).toBe('[[1] <</A 1>>]');
  });

  // ISO 32000-1:2008, Annex C, C.2: writers "should remain within" Table C.1, yet an integer the lexer accepted from a file is written back as read.
  it.each([
    ['2147483648', 2_147_483_648],
    ['-2147483648', -2_147_483_648],
    ['3000000000', 3_000_000_000],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ['-9007199254740991', -Number.MAX_SAFE_INTEGER],
  ])('writes back the parsed integer %s beyond the range pdfInteger accepts', (token, value) => {
    const bytes = Uint8Array.from(`<</X ${token}>>`, character => character.codePointAt(0) ?? 0);
    const parsed = parseObject(
      new Lexer({ bytes, base: 0, final: true }, 0, {
        maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
        maxObjectBytes: Number.POSITIVE_INFINITY,
        names: new Map(),
        warn: warning => expect.unreachable(warning.detail),
      }),
      256,
    );
    expect(parsed).toStrictEqual(pdfDictionary(new PdfDictionaryEntries([[pdfName('X').bytes, { kind: 'integer', value }]])));
    expect(write(parsed)).toBe(`<</X ${token}>>`);
  });

  it('rejects a hand-built integer that is not a safe integer, and writes negative zero as 0', () => {
    for (const value of [2 ** 53, -(2 ** 53), 1.5, Number.NaN, Infinity]) {
      expect(() => write({ kind: 'integer', value })).toThrow(InvalidArgumentError);
    }
    expect(write({ kind: 'integer', value: -0 })).toBe('0');
  });

  it('rejects a hand-built reference outside the integer range', () => {
    expect(() => write({ kind: 'reference', objectNumber: 2_147_483_648, generation: 0 })).toThrow(InvalidArgumentError);
    expect(write({ kind: 'reference', objectNumber: 2_147_483_647, generation: 0 })).toBe('2147483647 0 R');
  });

  it('skips null entries and keeps dictionary insertion order', () => {
    const entries = new PdfDictionaryEntries();
    entries.set(pdfName('B').bytes, pdfReference(2, 0));
    entries.set(pdfName('Ignored').bytes, { kind: 'null' });
    entries.set(pdfName('A').bytes, pdfInteger(1));
    expect(write(pdfDictionary(entries))).toBe('<</B 2 0 R/A 1>>');
  });

  it('rejects a stream nested in an array or dictionary', () => {
    const stream = { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: new Uint8Array([65]) } as const;
    // @ts-expect-error ISO 32000-1:2008, 7.3.8.1 requires every stream to be an indirect object, so array items exclude streams.
    expect(() => write(pdfArray([stream]))).toThrow(InvalidArgumentError);
    const entries = new PdfDictionaryEntries();
    // @ts-expect-error Dictionary values exclude streams for the same reason.
    entries.set(pdfName('Data').bytes, stream);
    expect(() => write(pdfDictionary(entries))).toThrow(InvalidArgumentError);
    expect(() => write({ kind: 'stream', dictionary: entries, data: new Uint8Array() })).toThrow(InvalidArgumentError);
  });

  it('writes streams with encoded byte lengths and LF line endings', () => {
    const entries = new PdfDictionaryEntries();
    entries.set(pdfName('Length').bytes, pdfInteger(999));
    expect(write({ kind: 'stream', dictionary: entries, data: new Uint8Array([65, 66]) })).toBe('<</Length 2>>\nstream\nAB\nendstream');
    expect(entries.get(pdfName('Length').bytes)).toStrictEqual(pdfInteger(999));
  });

  it('writes an empty stream, and keeps a caller Length in its place among the other entries', () => {
    expect(write({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: new Uint8Array() })).toBe('<</Length 0>>\nstream\n\nendstream');
    const entries = new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('XObject')],
      [pdfName('Length').bytes, pdfInteger(999)],
      [pdfName('Filter').bytes, pdfName('FlateDecode')],
    ]);
    expect(write({ kind: 'stream', dictionary: entries, data: new Uint8Array([65, 66]) })).toBe(
      '<</Type/XObject/Length 2/Filter/FlateDecode>>\nstream\nAB\nendstream',
    );
  });

  it('writes a length real from its exact value, rounded once', () => {
    const kilometre = mm(1_000_000);
    const written = ascii(serializeObject(pdfReal(kilometre), { fractionDigits: 10 }));
    expect([written, formatLength(kilometre, 10)]).toStrictEqual(['2834645.6692913386', '2834645.6692913386']);
    const a4Width = pdfReal(mm(210));
    expect(write(a4Width)).toBe('595.27559');
  });

  it('never writes exponent notation for real values', () => {
    let state = 123_456_789;
    for (let index = 0; index < 10_000; index++) {
      state = xor(state, (state * 8192) % 4_294_967_296);
      state = xor(state, Math.floor(state / 131_072));
      state = xor(state, (state * 32) % 4_294_967_296);
      const value = (state / 4_294_967_296) * 10 ** ((index % 20) - 8);
      expect(write(pdfReal(value))).not.toMatch(/[eE]/u);
    }
  });
});

const writeAsRead = (value: PdfDirectObject, fractionDigits?: number, limits: WalkLimits = DEFAULT_WALK_LIMITS): string => {
  const writer = new ByteWriter();
  writeDirectWith(writer, value, { kind: 'as-read', options: { fractionDigits } }, new ValueWalk('the value', limits));
  return ascii(writer.toUint8Array());
};
const writeAtTen = (value: PdfDirectObject): string => ascii(serializeObject(value, { fractionDigits: 10 }));
// The object the parser reads from `text`, and the codes of the warnings the lexer gives on the way.
const readBack = (text: string): { readonly object: unknown; readonly warnings: ReadonlyArray<string> } => {
  const warnings: Array<string> = [];
  const lexer = new Lexer({ bytes: new TextEncoder().encode(text), base: 0, final: true }, 0, {
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
    warn: warning => warnings.push(warning.code),
  });
  return { object: parseObject(lexer, 256), warnings };
};
const letters = (length: number, nullAt?: number): Uint8Array => {
  const bytes = new Uint8Array(length).fill(0x41);
  if (nullAt !== undefined) {
    bytes[nullAt] = 0;
  }
  return bytes;
};
const name = (bytes: Uint8Array): PdfDirectObject => ({ kind: 'name', bytes });
const keyed = (key: Uint8Array): PdfDirectObject => pdfDictionary(parsedDictionaryEntries([[key, pdfInteger(1)]]));
// A caller without type checking can pass any value.
const untyped = (value: unknown): PdfDirectObject => {
  // @ts-expect-error -- a value of any type, as such a caller passes it
  const object: PdfDirectObject = value;
  return object;
};
// A value that holds bytes in every place a direct object can: literal and hexadecimal strings, a name, a dictionary key and an invalid token.
const everyByteKind = (bytes: (text: string) => Uint8Array): PdfDirectObject =>
  pdfArray([
    { kind: 'string', bytes: bytes('a(b'), encoding: 'literal' },
    { kind: 'string', bytes: bytes('AB'), encoding: 'hex' },
    { kind: 'name', bytes: bytes('N') },
    pdfDictionary(parsedDictionaryEntries([[bytes('K'), { kind: 'invalid', bytes: bytes('foo'), reason: 'unknown-keyword' }]])),
  ]);

// serializeObject's outputs and refusals for these inputs were recorded before the as-read mode was added.
describe('as-read mode', () => {
  it.each([
    [1, '1.0', '1'],
    [0.12345678901, '0.12345678901', '0.123456789'],
    [0.1 + 0.2, '0.30000000000000004', '0.3'],
    [1.234e-7, '0.0000001234', '0.0000001234'],
    [1e21, '1000000000000000000000.0', '1000000000000000000000.0'],
    [5e-324, `0.${'0'.repeat(323)}5`, '0'],
    [-0, '0.0', '0'],
  ])('writes the real %s as %s, where serializeObject at 10 digits writes %s', (value, asRead, atTen) => {
    expect(writeAsRead(pdfReal(value))).toBe(asRead);
    expect(writeAtTen(pdfReal(value))).toBe(atTen);
    expect(readBack(asRead)).toStrictEqual({ object: pdfReal(Object.is(value, -0) ? 0 : value), warnings: [] });
  });

  it('writes a real above 3.403 × 10^38, which serializeObject refuses', () => {
    expect(writeAsRead(pdfReal(3.5e38))).toBe(`35${'0'.repeat(37)}.0`);
    expect(() => writeAtTen(pdfReal(3.5e38))).toThrow(InvalidArgumentError);
  });

  it('rounds reals as serializeObject does when given fractional digits, and still writes names as read', () => {
    const value = pdfArray([pdfReal(0.12345678901), pdfReal(1), name(letters(128))]);
    expect(writeAsRead(value, 5)).toBe(`[0.12346 1 /${'A'.repeat(128)}]`);
  });

  it('writes a length at its locked precision or at 10 digits, and a locked real at its precision', () => {
    expect(writeAsRead(pdfReal(mm(1)))).toBe('2.8346456693');
    expect(writeAsRead({ ...pdfReal(mm(1)), [lockedRealPrecision]: 2 })).toBe('2.83');
    expect(writeAsRead({ ...pdfReal(1.23456), [lockedRealPrecision]: 2 })).toBe('1.23');
  });

  it.each([
    ['127 bytes', letters(127), `/${'A'.repeat(127)}`, []],
    ['128 bytes', letters(128), `/${'A'.repeat(128)}`, ['name-too-long']],
    ['127 bytes with a null byte', letters(127, 1), `/A#00${'A'.repeat(125)}`, ['name-contains-null']],
    ['128 bytes with a null byte', letters(128, 1), `/A#00${'A'.repeat(126)}`, ['name-contains-null', 'name-too-long']],
  ])('writes a name of %s as a value and as a key', (_, bytes, written, warnings) => {
    expect(writeAsRead(name(bytes))).toBe(written);
    expect(readBack(written)).toStrictEqual({ object: name(bytes), warnings });
    expect(writeAsRead(keyed(bytes))).toBe(`<<${written} 1>>`);
    expect(readBack(`<<${written} 1>>`)).toStrictEqual({ object: keyed(bytes), warnings });
  });

  it('writes the names serializeObject accepts as it writes them, and refuses the others there', () => {
    expect(writeAtTen(name(letters(127)))).toBe(`/${'A'.repeat(127)}`);
    expect(writeAtTen(keyed(letters(127)))).toBe(`<</${'A'.repeat(127)} 1>>`);
    for (const bytes of [letters(128), letters(127, 1), letters(128, 1)]) {
      expect(() => writeAtTen(name(bytes))).toThrow(InvalidArgumentError);
      expect(() => writeAtTen(keyed(bytes))).toThrow(InvalidArgumentError);
    }
  });

  it.each([
    [9_999_999_999, 0, '9999999999 0 R'],
    [-1, 0, '-1 0 R'],
    [1, -1, '1 -1 R'],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, '9007199254740991 9007199254740991 R'],
  ])('writes the reference %s %s R', (objectNumber, generation, written) => {
    const reference: PdfDirectObject = { kind: 'reference', objectNumber, generation };
    expect(writeAsRead(reference)).toBe(written);
    expect(readBack(written)).toStrictEqual({ object: reference, warnings: [] });
  });

  it('writes the references serializeObject accepts as it writes them, and refuses an object number past 2,147,483,647 there', () => {
    expect(writeAtTen({ kind: 'reference', objectNumber: -1, generation: 0 })).toBe('-1 0 R');
    expect(writeAtTen({ kind: 'reference', objectNumber: 1, generation: -1 })).toBe('1 -1 R');
    expect(() => writeAtTen({ kind: 'reference', objectNumber: 9_999_999_999, generation: 0 })).toThrow(InvalidArgumentError);
  });

  it.each([
    [2 ** 53, 0],
    [1, 2 ** 53],
    [1.5, 0],
  ])('refuses the reference %s %s R, whose numbers are not safe integers', (objectNumber, generation) => {
    expect(() => writeAsRead({ kind: 'reference', objectNumber, generation })).toThrow(InvalidArgumentError);
  });

  it.each([undefined, null, 5])('writes a name, a reference and a dictionary key without reading options of %s', options => {
    const value = pdfArray([pdfName('A'), pdfReference(1, 0), keyed(letters(1))]);
    // Callers outside TypeScript can pass options that are not an object; a value with no real never reads them.
    // @ts-expect-error -- options of the wrong type, as such a caller passes them
    expect(ascii(serializeObject(value, options))).toBe('[/A 1 0 R <</A 1>>]');
  });

  describe('bytes of a caller without type checking', () => {
    const injected = [-7, ...new TextEncoder().encode(' 0 0 1 rg '), -8];
    const unfit = [
      ['an Int8Array string', untyped({ kind: 'string', bytes: Int8Array.from(injected), encoding: 'literal' })],
      ['a number-array string', untyped({ kind: 'string', bytes: injected, encoding: 'hex' })],
      ['a Uint16Array name', untyped({ kind: 'name', bytes: Uint16Array.of(0x1_0e, 0x4d, 0x43) })],
      ['a Uint16Array dictionary key', untyped({ kind: 'dictionary', entries: new Map([[Uint16Array.of(0x1_0e, 0x4d, 0x43), pdfInteger(1)]]) })],
      ['a number-array invalid token', untyped({ kind: 'invalid', bytes: [0x66, 0x6f, 0x6f], reason: 'unknown-keyword' })],
    ] as const;

    it.each(unfit)('refuses %s in both modes, nested and below the depth where containers go on a stack of their own', (_, value) => {
      for (const write of [writeAtTen, (inner: PdfDirectObject) => writeAsRead(inner)]) {
        expect(() => write(value)).toThrow(InvalidArgumentError);
        expect(() => write(value)).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
        expect(() => write(pdfArray([value]))).toThrow(expect.objectContaining({ reason: 'invalid-stream-data' }));
      }
      expect(() => writeWith(nested(value, 2), { ...DEFAULT_WALK_LIMITS, recursionDepth: 1 })).toThrow(
        expect.objectContaining({ reason: 'invalid-stream-data' }),
      );
      expect(() => writeAsRead(nested(value, 2), undefined, { ...DEFAULT_WALK_LIMITS, recursionDepth: 1 })).toThrow(
        expect.objectContaining({ reason: 'invalid-stream-data' }),
      );
    });

    it('writes bytes in a Uint8Array subclass as it writes the same bytes in a Uint8Array', () => {
      class Bytes extends Uint8Array {}
      const plain = everyByteKind(text => new TextEncoder().encode(text));
      const subclassed = everyByteKind(text => Bytes.from(new TextEncoder().encode(text)));
      const text = String.raw`[(a\(b) <4142> /N <</K foo>>]`;
      expect([writeAtTen(subclassed), writeAsRead(subclassed), writeAtTen(plain), writeAsRead(plain)]).toStrictEqual([text, text, text, text]);
    });
  });

  it('writes as read below the depth where containers go on a stack of their own', () => {
    const value = pdfArray([
      pdfArray([keyed(letters(128)), pdfReal(1), name(letters(3, 1)), { kind: 'reference', objectNumber: 9_999_999_999, generation: 0 }]),
    ]);
    expect(writeAsRead(value, undefined, { ...DEFAULT_WALK_LIMITS, recursionDepth: 1 })).toBe(`[[<</${'A'.repeat(128)} 1>> 1.0 /A#00A 9999999999 0 R]]`);
  });
});

describe('properties', () => {
  // ISO 32000-1:2008, 7.3.4.2 and 7.3.5: bytes that need an escape in a literal string or a name are drawn as often as all the others together.
  const escaped = fc.constantFrom(0x23, 0x28, 0x29, 0x5c, 0x25, 0x2f, 0x0a, 0x0d);
  const name = fc.array(fc.oneof(escaped, fc.integer({ min: 1, max: 255 })), { maxLength: 127 }).map(bytes => pdfNameFromBytes(Uint8Array.from(bytes)));
  const direct = fc.letrec<{ object: PdfDirectObject }>(tie => ({
    object: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.boolean().map(value => ({ kind: 'boolean', value }) as const),
      fc.maxSafeInteger().map(value => ({ kind: 'integer', value }) as const),
      name,
      fc
        .tuple(fc.array(fc.oneof(escaped, fc.integer({ min: 0, max: 255 })), { maxLength: 40 }), fc.constantFrom('literal', 'hex'))
        .map(([bytes, encoding]) => pdfString(Uint8Array.from(bytes), encoding)),
      fc
        .tuple(fc.integer({ min: 1, max: 2_147_483_647 }), fc.integer({ min: 0, max: 65_535 }))
        .map(([objectNumber, generation]) => pdfReference(objectNumber, generation)),
      fc.array(tie('object'), { maxLength: 5 }).map(items => pdfArray(items)),
      fc
        .uniqueArray(fc.tuple(name, tie('object')), { maxLength: 5, selector: ([key]) => ascii(key.bytes) })
        .map(pairs => pdfDictionary(new PdfDictionaryEntries(pairs.map(([key, value]) => [key.bytes, value])))),
    ),
  })).object;

  it('reads back every direct object it writes', async () => {
    await fc.assert(
      fc.property(direct, object => {
        const bytes = serializeObject(object, { fractionDigits: 5 });
        const lexer = new Lexer({ bytes, base: 0, final: true }, 0, {
          maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
          maxObjectBytes: Number.POSITIVE_INFINITY,
          names: new Map(),
          warn: warning => expect.unreachable(warning.detail),
        });
        expect(parseObject(lexer, 256)).toStrictEqual(object);
      }),
    );
  });
});
