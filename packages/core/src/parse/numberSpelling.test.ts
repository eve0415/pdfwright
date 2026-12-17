import type { IrregularToken, LexContext } from './lexer.ts';

import { describe, expect, it } from 'vitest';

import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from './lexer.ts';
import { calculatorNumber, isPlainDecimal, REGULAR_NUMBER_LENGTH } from './numberSpelling.ts';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

// A lexer context that adds what is reported to the list given.
const reporting = (reports: Array<readonly [number, IrregularToken]>): LexContext => ({
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  warn: () => {
    // The warnings of these tokens are not what is tested.
  },
  irregularToken: (offset, kind) => {
    reports.push([offset, kind]);
  },
});

const reported = (text: string, base = 0): Array<readonly [number, IrregularToken]> => {
  const reports: Array<readonly [number, IrregularToken]> = [];
  const lexer = new Lexer({ bytes: bytes(text), base, final: true }, 0, reporting(reports));
  while (lexer.next().kind !== 'eof') {
    // Every token is read.
  }
  return reports;
};

describe('the numbers of a type 4 program that Ghostscript reads as their values', () => {
  it.each([
    ['0', 0],
    ['-0.5', -0.5],
    ['.5', 0.5],
    ['5.', 5],
    ['007', 7],
    ['+1', undefined],
    ['1e3', undefined],
    ['16#FF', undefined],
    ['1.2.3', undefined],
    ['-', undefined],
    ['.', undefined],
    ['', undefined],
  ])('reads %j as %j', (word, value) => {
    expect(calculatorNumber(word)).toBe(value);
  });

  // Ghostscript 10.05.1 fails to read an integer of 17 characters, and reads a real as its first 16.
  it('admits an integer of 16 characters and refuses one of 17, with a sign or without', () => {
    expect([
      calculatorNumber('0000000000000001'),
      calculatorNumber('00000000000000001'),
      calculatorNumber('-000000000000001'),
      calculatorNumber('-0000000000000001'),
    ]).toStrictEqual([1, undefined, -1, undefined]);
  });

  it('admits a real whose period is its seventeenth character and refuses one whose period is its eighteenth', () => {
    expect([calculatorNumber('0000000000000001.'), calculatorNumber('0000000000000001.5'), calculatorNumber('00000000000000001.')]).toStrictEqual([
      1,
      undefined,
      undefined,
    ]);
  });

  it('admits a digit past the sixteenth character only where dropping it cannot change the number read', () => {
    expect([
      // The last digit a reader of 16 characters keeps, and the first it drops.
      calculatorNumber('0.00000000000001'),
      calculatorNumber('0.000000000000001'),
      calculatorNumber('-0.0000000000001'),
      calculatorNumber('-0.00000000000001'),
      calculatorNumber('.000000000000001'),
      calculatorNumber('.0000000000000001'),
      // Dropped digits that leave a number of single precision as it is, and that round to the same one.
      calculatorNumber('0.50000000000000000'),
      calculatorNumber('0.30000000000000004'),
      calculatorNumber('0.1234567890123456789'),
      // 2^-30 written in full is a number of single precision, which its first 16 characters are not.
      calculatorNumber('0.000000000931322574615478515625'),
      // The first 16 characters round to another number of single precision.
      calculatorNumber('0.00000001000000099'),
      // A number of single precision whose first 16 characters round to it: Ghostscript reads it from them, and the others whole.
      calculatorNumber('0.10000000149011612'),
    ]).toStrictEqual([
      1e-14,
      undefined,
      -1e-13,
      undefined,
      1e-15,
      undefined,
      0.5,
      0.1 + 0.2,
      Number.parseFloat('0.1234567890123456789'),
      undefined,
      undefined,
      Math.fround(0.1),
    ]);
  });
});

describe('the tokens a lexer reports', () => {
  it('reports a token that begins as a number of more than 32 characters, and none of 32 or of another spelling', () => {
    const thirtyTwo = `1.${'0'.repeat(REGULAR_NUMBER_LENGTH - 2)}`;
    expect([reported(`+1 01 -.5 1e3 ${thirtyTwo} /N`), reported(`[0 ${thirtyTwo}0 ] +${thirtyTwo}`, 100)]).toStrictEqual([
      [],
      [
        [103, 'number'],
        [139, 'number'],
      ],
    ]);
  });

  it('reports a name with a null byte, a number sign that two hexadecimal digits do not follow, or more than 127 bytes', () => {
    expect(reported(`/A#20B /A#00B /A#4 /A#4G /A# /${'N'.repeat(127)} /${'N'.repeat(128)} /A#41${'N'.repeat(125)} /A#41${'N'.repeat(126)}`)).toStrictEqual([
      [7, 'name'],
      [14, 'name'],
      [19, 'name'],
      [25, 'name'],
      [158, 'name'],
      [419, 'name'],
    ]);
  });

  it('reports a literal string with a carriage return, escaped by a backslash or not, and no other string', () => {
    expect(reported('(a\nb) (a\rb) (a\\rb) (a\\\rb) <0D> (a(\r\n)b)')).toStrictEqual([
      [6, 'string'],
      [19, 'string'],
      [31, 'string'],
    ]);
  });

  it('reports a token again each time it is read, and once where it is peeked and then read', () => {
    const reports: Array<readonly [number, IrregularToken]> = [];
    const lexer = new Lexer({ bytes: bytes('/A#4 /B#4'), base: 0, final: true }, 0, reporting(reports));
    lexer.peekSecond();
    lexer.next();
    lexer.next();
    lexer.seek(0);
    lexer.next();
    expect(reports.map(([offset]) => offset)).toStrictEqual([0, 5, 0]);
  });
});

// Whether a run of digits that a letter ends is a plain decimal, and the characters read to say so.
const readsOfDigits = (digits: number): ReadonlyArray<unknown> => {
  const text = `${'1'.repeat(digits)}x`;
  let reads = 0;
  const plain = isPlainDecimal({
    length: text.length,
    charCodeAt: index => {
      reads++;
      return text.charCodeAt(index);
    },
  });
  return [plain, reads];
};

describe('a plain decimal', () => {
  it('reads each character of a long run of digits once, where its last character is no digit', () => {
    expect([readsOfDigits(1000), readsOfDigits(4000), calculatorNumber(`${'1'.repeat(1_000_000)}x`)]).toStrictEqual([[false, 1002], [false, 4002], undefined]);
  });
});
