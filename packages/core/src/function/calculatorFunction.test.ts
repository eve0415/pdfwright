import type { ParseReason } from '../error/parseError.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { md5 } from '../hash/md5.ts';
import {
  deterministicAtanDegrees,
  deterministicCosDegrees,
  deterministicLog,
  deterministicLog10,
  deterministicSinDegrees,
} from '../number/deterministicMath.ts';

import { createCalculatorFunction } from './calculatorFunction.ts';

const calculator = (body: string, inputs = 0, outputs = 1): ((input: ReadonlyArray<number>) => Array<number>) =>
  createCalculatorFunction(new TextEncoder().encode(body), inputs, outputs);

// The reason of the ParseError a call throws; any other error is rethrown so that it fails the test.
const parseReason = (run: () => void): ParseReason | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('calculator function was accepted');
};

// Pushes the procedure { 2 } and runs it from the innermost of levels nested if procedures, so that it executes deeper than its own braces sit.
const runNested = (levels: number): string => {
  let body = 'true { 2 } if';
  for (let level = 0; level < levels; level++) {
    body = `true { ${body} } if`;
  }
  return `{ ${body} }`;
};

// The program { 1 2 add } with the space before add replaced by byte.
const separatedBy = (byte: number): Uint8Array => Uint8Array.from([...new TextEncoder().encode('{ 1 2'), byte, ...new TextEncoder().encode('add }')]);

describe('calculator operators', () => {
  it('rounds negative halves toward positive infinity', () => {
    expect(calculator('{ -2.5 round }')([])).toStrictEqual([-2]);
    expect(calculator('{ -1.5 round }')([])).toStrictEqual([-1]);
  });

  it('rounds to the nearest integer where adding one half would itself round', () => {
    // 0.49999999999999994 + 0.5 and 4503599627370497 + 0.5 both round up to the next double, so floor(x + 0.5) is one too high for each.
    expect([calculator('{ 0.49999999999999994 round }')([]), calculator('{ 4503599627370497 round }')([])]).toStrictEqual([[0], [4_503_599_627_370_497]]);
  });

  it('compares boolean operands in eq and ne', () => {
    expect(calculator('{ true true eq { 1 } { 0 } ifelse }')([])).toStrictEqual([1]);
    expect(calculator('{ true false ne { 1 } { 0 } ifelse }')([])).toStrictEqual([1]);
    expect(calculator('{ true false eq { 1 } { 0 } ifelse }')([])).toStrictEqual([0]);
  });

  it('shifts 32-bit integers with zero fill in bitshift', () => {
    const cases: Array<[string, number]> = [
      ['7 3', 56],
      ['142 -3', 17],
      ['-1 -1', 2_147_483_647],
      ['-8 -1', 2_147_483_644],
      ['-1 0', -1],
      ['1073741824 1', -2_147_483_648],
      ['3 31', -2_147_483_648],
      ['1 32', 0],
      ['-1 -32', 0],
    ];
    expect(cases.map(([operands]) => calculator(`{ ${operands} bitshift }`)([])[0])).toStrictEqual(cases.map(([, expected]) => expected));
  });

  // ISO 32000-1:2008, 7.10.5.1 uses the PostScript definitions of copy and roll.
  it.each([
    ['copy', '4 9 2 copy', '4 9 3 copy', [4, 9, 4, 9], 'calculator-stack-underflow'],
    ['roll', '4 9 0 -1 roll', '4 9 -1 -1 roll', [4, 9], 'calculator-range'],
  ] as const)('runs %s at its count limit and rejects one count beyond it', (_, within, past, expected, reason) => {
    expect(calculator(`{ ${within} }`, 0, expected.length)([])).toStrictEqual(expected);
    const evaluate = calculator(`{ ${past} }`, 0, expected.length);
    expect(() => evaluate([])).toThrow(ParseError);
    expect(() => evaluate([])).toThrow(expect.objectContaining({ reason }));
  });

  it('limits the operand stack to 100 values', () => {
    const atLimit = calculator(`{ ${'0 '.repeat(100)}${'pop '.repeat(99)}}`);
    const pastLimit = calculator(`{ ${'0 '.repeat(101)}${'pop '.repeat(100)}}`);
    expect(atLimit([])).toStrictEqual([0]);
    expect(() => pastLimit([])).toThrow(ResourceLimitError);
    expect(() => pastLimit([])).toThrow(expect.objectContaining({ reason: 'calculator-stack-values' }));
  });

  it('keeps transcendental calculator outputs identical across runtimes', () => {
    const functions = ['{ 720 mul sin }', '{ 720 mul cos }', '{ ln }', '{ log }', '{ 0.5 exch atan }', '{ 0.7 exch exp }'].map(body =>
      createCalculatorFunction(new TextEncoder().encode(body), 1, 1),
    );
    const bytes = new Uint8Array(4096 * functions.length * 8);
    const view = new DataView(bytes.buffer);
    for (let index = 0; index < 4096; index++) {
      const input = (index + 0.5) / 4096;
      for (const [channel, evaluate] of functions.entries()) {
        view.setFloat64((index * functions.length + channel) * 8, Number(evaluate([input])[0]), true);
      }
    }
    const digest = [...md5(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    expect(digest).toBe('1d46e558fa2f6895b152947ddf5321fa');
  });
});

// An outer procedure holding levels nested empty procedures, which it pushes and pops.
const nestedBraces = (levels: number): string => `{ ${'true { '.repeat(levels)}${'} if '.repeat(levels)}1 }`;

describe('calculator programs', () => {
  // ISO 32000-1:2008, 7.10.5.1: the program is one procedure in braces; PostScript comments run to the end of the line, and numbers use the PostScript integer and real syntax.
  it.each([
    ['{ }', 1, [0.3], [0.3]],
    ['{ 1 % 2 add\n }', 0, [], [1]],
    ['{ .5 }', 0, [], [0.5]],
    ['{ 5. }', 0, [], [5]],
    ['{ -.5 }', 0, [], [-0.5]],
    ['{ +1 }', 0, [], [1]],
    ['{ 1e2 }', 0, [], [100]],
    ['{ 1E-2 }', 0, [], [0.01]],
  ])('runs %j', (body, inputs, input, expected) => {
    expect(calculator(body, inputs)(input)).toStrictEqual(expected);
  });

  it.each(['1 2 add', '{ } { }', '5', '{ 1', '{ 1 } }'])('rejects the program %j as a syntax error', body => {
    expect(parseReason(() => calculator(body))).toBe('calculator-syntax');
  });

  it('rejects a leading closing brace before reading the outer procedure', () => {
    const body = '} { { 1 }';
    const build = () => calculator(body);
    expect(build).toThrow(ParseError);
    expect(build).toThrow(expect.objectContaining({ reason: 'calculator-syntax' }));
  });

  // ISO 32000-1:2008, 7.2.2, Table 1: the white-space characters are NUL, HT, LF, FF, CR and SP, and every other byte outside the delimiters is regular.
  it('separates tokens at every PDF white-space character', () => {
    const outputs = [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20].map(byte => createCalculatorFunction(separatedBy(byte), 0, 1)([]));
    expect(outputs).toStrictEqual([[3], [3], [3], [3], [3], [3]]);
  });

  it.each([
    ['vertical tab', 0x0b],
    ['no-break space', 0xa0],
  ])('reads a %s as part of a token', (_, byte) => {
    expect(parseReason(() => createCalculatorFunction(separatedBy(byte), 0, 1)([]))).toBe('calculator-syntax');
  });

  it('builds 16 levels of braces and rejects 17', () => {
    expect(calculator(nestedBraces(15))([])).toStrictEqual([1]);
    expect(() => calculator(nestedBraces(16))).toThrow(ResourceLimitError);
    expect(() => calculator(nestedBraces(16))).toThrow(expect.objectContaining({ reason: 'calculator-procedure-depth' }));
  });

  it('builds 10,000 tokens and rejects 10,001', () => {
    // The braces and 1 are three tokens, and each 0 add is two more.
    expect(calculator(`{ 1 ${'0 add '.repeat(4998)}cvr }`)([])).toStrictEqual([1]);
    expect(() => calculator(`{ 1 ${'0 add '.repeat(4999)}}`)).toThrow(ResourceLimitError);
    expect(() => calculator(`{ 1 ${'0 add '.repeat(4999)}}`)).toThrow(expect.objectContaining({ reason: 'calculator-tokens' }));
  });

  it('reads a program no further than the word past the limit', () => {
    const bytes = new TextEncoder().encode(`{${'abc '.repeat(20_000)}}`);
    let furthest = -1;
    const data = new Proxy(bytes, {
      get: (target, key) => {
        if (typeof key === 'string' && /^\d+$/u.test(key)) {
          furthest = Math.max(furthest, Number(key));
          return target[Number(key)];
        }
        return key === 'subarray' ? target.subarray.bind(target) : key === 'length' ? target.length : undefined;
      },
    });
    expect(() => createCalculatorFunction(data, 0, 1)).toThrow(expect.objectContaining({ reason: 'calculator-tokens' }));
    // The brace and 10,000 words of four bytes with their spaces, of which the last space is read as the end of its word.
    expect(furthest).toBe(4 * 10_000);
  });

  it('runs conditionals as deep as the braces nest, 16 levels with the program, and rejects 17 before it runs', () => {
    // 7.10.5.1: braces are "purely syntactic", so execution nests no deeper than the braces, and runs no more steps than there are tokens.
    const atLimit = calculator(runNested(14));
    const sequential = calculator(`{ ${'true { 1 pop } if '.repeat(20)}1 }`);
    expect([atLimit([]), sequential([])]).toStrictEqual([[2], [1]]);
    expect(() => calculator(runNested(15))).toThrow(expect.objectContaining({ constructor: ResourceLimitError, reason: 'calculator-procedure-depth' }));
  });

  // ISO 32000-1:2008, 7.10.5.1, Table 42 lists the operators, whose meaning PostScript defines.
  it.each([
    ['1 2 add', [3]],
    ['5 2 sub', [3]],
    ['3 4 mul', [12]],
    ['1 4 div', [0.25]],
    ['7 -2 idiv', [-3]],
    ['-7 2 mod', [-1]],
    ['2 3 exp', [8]],
    ['2.25 sqrt', [1.5]],
    ['2.5 round', [3]],
    ['-1.5 abs', [1.5]],
    ['1.5 abs', [1.5]],
    ['2 neg', [-2]],
    ['-1.5 ceiling', [-1]],
    ['1.5 ceiling', [2]],
    ['1.2 ceiling', [2]],
    ['-1.7 ceiling', [-1]],
    ['-1.5 floor', [-2]],
    ['-1.5 truncate', [-1]],
    ['1.5 truncate', [1]],
    ['-1.5 cvi', [-1]],
    ['1.5 cvi', [1]],
    ['-1.5 cvr', [-1.5]],
    ['10 ln', [deterministicLog(10)]],
    ['2 log', [deterministicLog10(2)]],
    ['0.01 log truncate', [-2]],
    ['0.1 log cvi', [-1]],
    ['30 sin', [deterministicSinDegrees(30)]],
    ['30 cos', [deterministicCosDegrees(30)]],
    ['1 2 atan', [deterministicAtanDegrees(1, 2)]],
    // PostScript Language Reference, third edition, atan: either operand may be 0, and the signs choose the quadrant.
    ['0 1 atan', [0]],
    ['0 -1 atan', [180]],
    ['1 0 atan', [90]],
    ['-100 0 atan', [270]],
    ['4 4 atan', [45]],
    // PostScript raises undefinedresult when both operands are 0, and this calculator returns 0 instead.
    ['0 0 atan', [0]],
    ['-0.0 0.0 atan', [0]],
    ['2 2 le { 1 } { 0 } ifelse', [1]],
    ['3 2 le { 1 } { 0 } ifelse', [0]],
    ['2 2 lt { 1 } { 0 } ifelse', [0]],
    ['2 2 ge { 1 } { 0 } ifelse', [1]],
    ['1 2 ge { 1 } { 0 } ifelse', [0]],
    ['2 2 gt { 1 } { 0 } ifelse', [0]],
    ['3 2 gt { 1 } { 0 } ifelse', [1]],
    ['12 10 and', [8]],
    ['12 10 or', [14]],
    ['12 10 xor', [6]],
    ['true false and { 1 } { 0 } ifelse', [0]],
    ['true false or { 1 } { 0 } ifelse', [1]],
    ['true false xor { 1 } { 0 } ifelse', [1]],
    ['true true xor { 1 } { 0 } ifelse', [0]],
    ['5 not', [-6]],
    ['true not { 1 } { 0 } ifelse', [0]],
    ['1 2 pop', [1]],
    ['1 2 exch', [2, 1]],
    ['1 2 3 2 copy', [1, 2, 3, 2, 3]],
    ['1 2 0 copy', [1, 2]],
    ['1 2 3 2 index', [1, 2, 3, 1]],
    ['1 2 3 0 index', [1, 2, 3, 3]],
    ['1 2 3 3 1 roll', [3, 1, 2]],
    ['1 2 3 3 -1 roll', [2, 3, 1]],
    ['1 2 3 2 1 roll', [1, 3, 2]],
    ['1 false { 2 } if', [1]],
    ['1 true { 2 } if', [1, 2]],
  ])('evaluates %j', (body, expected) => {
    expect(calculator(`{ ${body} }`, 0, expected.length)([])).toStrictEqual(expected);
  });

  // ISO 32000-1:2008, 7.10.5.2 and the PostScript Language Reference, third edition, name the error kinds: a name is not an operator, an operator lacks operands, an operand has the wrong type or is out of range, or the result is undefined; for copy, index and roll a negative count is out of range and a count past the stack lacks operands.
  it.each([
    ['foo', 'calculator-syntax'],
    ['1.2.3', 'calculator-syntax'],
    ['add', 'calculator-stack-underflow'],
    ['true 1 add', 'calculator-type'],
    ['1 { 1 } if', 'calculator-type'],
    ['true 1 if', 'calculator-type'],
    ['1 true and', 'calculator-type'],
    ['true { } not', 'calculator-syntax'],
    ['{ 1 } true exch if', 'calculator-syntax'],
    ['true { 1 } { 2 } exch ifelse', 'calculator-syntax'],
    ['pop 1 { 0 } pop', 'calculator-syntax'],
    ['true 1 { 0.2 } ifelse', 'calculator-syntax'],
    ['true { 0.1 } { 0.2 } { 0.3 } ifelse', 'calculator-syntax'],
    ['1 0 div', 'calculator-undefined-result'],
    ['1e308 10 mul', 'calculator-undefined-result'],
    ['-1 sqrt', 'calculator-range'],
    ['0 ln', 'calculator-range'],
    ['-1 log', 'calculator-range'],
    ['1 0 mod', 'calculator-undefined-result'],
    ['1 0 idiv', 'calculator-undefined-result'],
    ['1 2 copy', 'calculator-stack-underflow'],
    ['1 -1 copy', 'calculator-range'],
    ['1 1 index', 'calculator-stack-underflow'],
    ['1 -1 index', 'calculator-range'],
    ['1 2 1 roll', 'calculator-stack-underflow'],
    ['1 -1 1 roll', 'calculator-range'],
    // ISO 32000-1:2008, 7.10.5.1: the values left on the stack are as many as the outputs, and all numbers.
    ['true', 'calculator-type'],
    ['1 true', 'calculator-type'],
    ['', 'calculator-dimension'],
  ])('rejects %j when it runs as %s', (body, reason) => {
    expect(parseReason(() => calculator(`{ ${body} }`)([]))).toBe(reason);
  });

  // The input 0.9, which neither program pops, stays under the two outputs, and in the second true lies under the input.
  it.each([
    ['one value', '{ 0.25 0.5 }', [0.9]],
    ['two values, the lower not a number', '{ true exch 0.25 0.5 }', [0.9]],
  ])('gives the values on top of the stack where a program leaves %s more than its outputs', (_, body, input) => {
    expect(calculator(body, 1, 2)(input)).toStrictEqual([0.25, 0.5]);
  });

  it('rejects an input array of the wrong length', () => {
    const evaluate = calculator('{ }', 1);
    expect(parseReason(() => evaluate([]))).toBe('calculator-dimension');
    expect(parseReason(() => evaluate([1, 2]))).toBe('calculator-dimension');
  });
});

describe('properties', () => {
  const int32 = fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 });

  it('agrees with 32-bit and, or and xor', async () => {
    await fc.assert(
      fc.property(int32, int32, (a, b) => {
        const operands = `${String(a)} ${String(b)}`;
        expect(['and', 'or', 'xor'].map(operator => calculator(`{ ${operands} ${operator} }`)([])[0])).toStrictEqual([a & b, a | b, a ^ b]);
      }),
    );
  });

  it('agrees with a zero-filling 32-bit shift in bitshift', async () => {
    await fc.assert(
      fc.property(int32, fc.integer({ min: -40, max: 40 }), (a, shift) => {
        const expected = shift >= 32 || shift <= -32 ? 0 : shift >= 0 ? (a << shift) | 0 : (a >>> -shift) | 0;
        expect(calculator(`{ ${String(a)} ${String(shift)} bitshift }`)([])).toStrictEqual([expected]);
      }),
    );
  });

  it('rolls the top n values cyclically by j positions toward the top', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 10 }), fc.integer({ min: -25, max: 25 }), (values, shift) => {
        const count = values.length;
        const expected = values.map((_, index) => values[(((index - shift) % count) + count) % count]);
        expect(calculator(`{ ${values.map(String).join(' ')} ${String(count)} ${String(shift)} roll }`, 0, count)([])).toStrictEqual(expected);
      }),
    );
  });
});

it('limits the calculator operand stack including the initial inputs', () => {
  const inputs = Array.from({ length: 100 }, (_, index) => index / 100);
  expect(calculator('{}', 100, 100)(inputs)).toStrictEqual(inputs);
  const evaluate = calculator('{}', 101, 101);
  const overflow = () => evaluate([...inputs, 1]);
  expect(overflow).toThrow(ResourceLimitError);
  expect(overflow).toThrow(expect.objectContaining({ reason: 'calculator-stack-values' }));
});
