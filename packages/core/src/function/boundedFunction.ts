import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CalculatorWord } from './calculatorFunction.ts';
import type { EntryReader, FunctionResolver } from './pdfFunction.ts';

import { repeatsKeys } from '../object/pdfDictionaryEntries.ts';

import { calculatorNumber, readCalculatorProgram } from './calculatorFunction.ts';
import {
  deterministicAtanDegrees,
  deterministicCosDegrees,
  deterministicExp,
  deterministicLog,
  deterministicLog10,
  deterministicSinDegrees,
} from './deterministicMath.ts';
import { entryReader, numberArray, numeric } from './pdfFunction.ts';

/**
 * Bounds on a number as renderers compute it: every arithmetic that rounds each operation of ISO 32000-1:2008, 7.10 to single precision or finer, as Annex C, Table C.1 allows real numbers of "5 significant decimal digits", gives a value from `low` to `high`, and a PostScript integer stays within the 32 bits of Table C.1.
 * Where `low` equals `high`, every such arithmetic gives that value exactly.
 */
export interface Bounded {
  readonly low: number;
  readonly high: number;
  /** Whether the value is a PostScript integer (7.10.5.1). */
  readonly integer: boolean;
}

/** A function evaluated on bounds: undefined where renderers can take different branches, overflow differently or fail. */
export type BoundedFunction = (input: ReadonlyArray<Bounded>) => ReadonlyArray<Bounded> | undefined;

// Table C.1: the largest real and the 32-bit integer range.
const REAL_MAXIMUM = 3.4028234663852886e38;
const INTEGER_MINIMUM = -(2 ** 31);
const INTEGER_MAXIMUM = 2 ** 31 - 1;
// One rounding to single precision moves a value by at most 2^-24 of it, and the double arithmetic that computes the bounds by far less.
const ROUNDING = 2 ** -23;
// A result below the smallest normal single-precision number may be flushed to 0.
const UNDERFLOW = 2 ** -126;
// sin, cos, atan, exp, ln and log are taken to be within 2^-16 of their value, relatively or absolutely, in every renderer's library.
const LIBRARY = 2 ** -16;

const NEVER: BoundedFunction = () => undefined;

const point = (value: number, integer = false): Bounded => ({ low: value, high: value, integer });

const isPoint = (value: Bounded): boolean => value.low === value.high;

const real = (low: number, high: number): Bounded | undefined =>
  Number.isFinite(low) && Number.isFinite(high) && Math.max(-low, high) <= REAL_MAXIMUM ? { low, high, integer: false } : undefined;

// The bounds holding every rounding of a result from `low` to `high`.
const widened = (low: number, high: number): Bounded | undefined =>
  real(low - Math.abs(low) * ROUNDING - UNDERFLOW, high + Math.abs(high) * ROUNDING + UNDERFLOW);

// A result computed exactly in double precision, which is the same in every arithmetic when single precision holds it.
const exact = (value: number, isExact: boolean): Bounded | undefined => (isExact && Math.fround(value) === value ? point(value) : widened(value, value));

/** A real number written in a function or in content, which a renderer may read to single precision. */
export const boundedReal = (value: number): Bounded | undefined => exact(value, true);

// An integer read as a real: exact where single precision holds it.
const asReal = (value: Bounded): Bounded | undefined => {
  if (!value.integer) {
    return value;
  }
  return isPoint(value) ? exact(value.low, true) : widened(value.low, value.high);
};

const integer = (value: number): Bounded | undefined => (value >= INTEGER_MINIMUM && value <= INTEGER_MAXIMUM ? point(value, true) : undefined);

const hull = (left: Bounded, right: Bounded): Bounded => ({
  low: Math.min(left.low, right.low),
  high: Math.max(left.high, right.high),
  integer: left.integer && right.integer,
});

const add = (left: Bounded, right: Bounded, sign = 1): Bounded | undefined => {
  if (left.integer && right.integer && isPoint(left) && isPoint(right)) {
    return integer(left.low + sign * right.low);
  }
  const a = asReal(left);
  const b = asReal(right);
  if (a === undefined || b === undefined) {
    return undefined;
  }
  const [bLow, bHigh] = sign > 0 ? [b.low, b.high] : [-b.high, -b.low];
  if (isPoint(a) && bLow === bHigh) {
    // Knuth's two-sum: the rounding error of the double sum, 0 only for an exact one.
    const sum = a.low + bLow;
    const part = sum - a.low;
    return exact(sum, a.low - (sum - part) + (bLow - part) === 0);
  }
  return widened(a.low + bLow, a.high + bHigh);
};

const multiply = (left: Bounded, right: Bounded): Bounded | undefined => {
  if (left.integer && right.integer && isPoint(left) && isPoint(right)) {
    return integer(left.low * right.low);
  }
  const a = asReal(left);
  const b = asReal(right);
  if (a === undefined || b === undefined) {
    return undefined;
  }
  const corners = [a.low * b.low, a.low * b.high, a.high * b.low, a.high * b.high];
  const low = Math.min(...corners);
  const high = Math.max(...corners);
  // Two single-precision values multiply exactly in double precision; anything times an exact 0 is 0.
  if ((isPoint(a) && isPoint(b)) || (low === 0 && high === 0)) {
    return exact(low, true);
  }
  return widened(low, high);
};

const divide = (left: Bounded, right: Bounded): Bounded | undefined => {
  const a = asReal(left);
  const b = asReal(right);
  if (a === undefined || b === undefined || (b.low <= 0 && b.high >= 0)) {
    return undefined;
  }
  if (isPoint(a) && isPoint(b)) {
    const quotient = a.low / b.low;
    return exact(quotient, Math.fround(quotient) === quotient && quotient * b.low === a.low);
  }
  const corners = [a.low / b.low, a.low / b.high, a.high / b.low, a.high / b.high];
  return widened(Math.min(...corners), Math.max(...corners));
};

const negate = (value: Bounded): Bounded | undefined =>
  value.integer && value.low === INTEGER_MINIMUM ? undefined : { low: -value.high, high: -value.low, integer: value.integer };

// A value clipped to limits written as reals, which a renderer may read to single precision: where the value is past a limit, every reading of that limit.
const clip = (value: Bounded, low: number, high: number): Bounded => {
  const from = boundedReal(low) ?? point(low);
  const to = boundedReal(high) ?? point(high);
  return {
    low: Math.min(Math.max(value.low, from.low), to.low),
    high: Math.min(Math.max(value.high, from.high), to.high),
    integer: value.integer,
  };
};

// A real result of an operation that renderers' libraries compute to LIBRARY.
const approximate = (value: number): Bounded | undefined => real(value - Math.abs(value) * LIBRARY - LIBRARY, value + Math.abs(value) * LIBRARY + LIBRARY);

// x^N for exp and a type 2 function: exact where C, Annex F defines pow so (x^0 = 1, 1^N = 1, 0^N = 0 for N > 0) and for N = 1, and else within LIBRARY of the values at the corners, where x is not negative and pow is monotone in each.
const power = (base: Bounded, exponent: Bounded): Bounded | undefined => {
  if ((isPoint(exponent) && exponent.low === 0) || (isPoint(base) && base.low === 1)) {
    return point(1);
  }
  if (isPoint(exponent) && exponent.low === 1) {
    return asReal(base);
  }
  if (isPoint(base) && base.low === 0 && exponent.low > 0) {
    return point(0);
  }
  if (base.low < 0 && !(isPoint(base) && isPoint(exponent))) {
    return undefined;
  }
  const corners = [
    deterministicExp(base.low, exponent.low),
    deterministicExp(base.low, exponent.high),
    deterministicExp(base.high, exponent.low),
    deterministicExp(base.high, exponent.high),
  ];
  const low = Math.min(...corners);
  const high = Math.max(...corners);
  return real(low - Math.abs(low) * LIBRARY - LIBRARY, high + Math.abs(high) * LIBRARY + LIBRARY);
};

// t0 + (x - s0) × (t1 - t0) / (s1 - s0), the interpolation of 7.10; t0 where s0 is s1.
const interpolate = (value: Bounded, from: readonly [Bounded, Bounded], to: readonly [Bounded, Bounded]): Bounded | undefined => {
  const width = add(from[1], from[0], -1);
  if (width === undefined) {
    return undefined;
  }
  if (isPoint(width) && width.low === 0) {
    return to[0];
  }
  const offset = add(value, from[0], -1);
  const span = add(to[1], to[0], -1);
  const scaled = offset === undefined || span === undefined ? undefined : multiply(offset, span);
  const ratio = scaled === undefined ? undefined : divide(scaled, width);
  return ratio === undefined ? undefined : add(to[0], ratio);
};

// Ghostscript 10.05.1 reads a number of 2^31 or more in magnitude in a function dictionary otherwise than its value.
const readable = (values: ReadonlyArray<number>): boolean => values.every(value => Math.abs(value) < 2 ** 31);

const boundedAll = (values: ReadonlyArray<number>): Array<Bounded> | undefined => {
  if (!readable(values)) {
    return undefined;
  }
  const bounded = values.map(value => boundedReal(value));
  return bounded.every(value => value !== undefined) ? bounded : undefined;
};

// The bounds of the values on a calculator stack: a number, a boolean, a procedure, or a value renderers may give differently.
type StackValue =
  | { readonly kind: 'number'; readonly value: Bounded }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'procedure'; readonly words: ReadonlyArray<CalculatorWord> }
  | { readonly kind: 'differs' };

const DIFFERS: StackValue = { kind: 'differs' };

const numberValue = (value: Bounded | undefined): StackValue => (value === undefined ? DIFFERS : { kind: 'number', value });

const booleanValue = (value: boolean | undefined): StackValue => (value === undefined ? DIFFERS : { kind: 'boolean', value });

// Whether left < right in every arithmetic, undefined where they may differ.
const less = (left: Bounded, right: Bounded): boolean | undefined => {
  if (left.high < right.low) {
    return true;
  }
  return left.low >= right.high ? false : undefined;
};

const equal = (left: Bounded, right: Bounded): boolean | undefined => {
  if (isPoint(left) && isPoint(right)) {
    return left.low === right.low;
  }
  return left.high < right.low || right.high < left.low ? false : undefined;
};

const COMPARISONS: ReadonlyMap<string, (left: Bounded, right: Bounded) => boolean | undefined> = new Map([
  ['lt', less],
  ['gt', (left: Bounded, right: Bounded) => less(right, left)],
  [
    'le',
    (left: Bounded, right: Bounded) => {
      const greater = less(right, left);
      return greater === undefined ? undefined : !greater;
    },
  ],
  [
    'ge',
    (left: Bounded, right: Bounded) => {
      const smaller = less(left, right);
      return smaller === undefined ? undefined : !smaller;
    },
  ],
]);

// PostScript round takes a half up (toward positive infinity), C's round away from 0, and renderers use either.
const roundBoth = (value: number): readonly [number, number] => {
  const up = Math.floor(value + 0.5);
  const away = Math.sign(value) * Math.floor(Math.abs(value) + 0.5);
  return [Math.min(up, away), Math.max(up, away)];
};

// An integer a rounding operator gives, undefined where renderers can give different ones.
const rounded = (operator: string, value: Bounded): Bounded | undefined => {
  if (value.integer) {
    return value;
  }
  let low: number;
  let high: number;
  if (operator === 'round') {
    [low] = roundBoth(value.low);
    [, high] = roundBoth(value.high);
  } else {
    const apply = operator === 'floor' ? Math.floor : operator === 'ceiling' ? Math.ceil : Math.trunc;
    low = apply(value.low);
    high = apply(value.high);
  }
  return low === high ? point(low) : undefined;
};

const unaryReal = (operator: string, value: Bounded): Bounded | undefined => {
  const a = asReal(value);
  if (a === undefined) {
    return undefined;
  }
  if (operator === 'sqrt') {
    if (a.low < 0) {
      return undefined;
    }
    if (isPoint(a)) {
      const root = Math.sqrt(a.low);
      return exact(root, root * root === a.low);
    }
    return widened(Math.sqrt(a.low), Math.sqrt(a.high));
  }
  // sin 0, cos 0, ln 1 and log 1 are exact in C, Annex F; otherwise the value of one input is approximate.
  if (!isPoint(a)) {
    return undefined;
  }
  if (operator === 'sin' || operator === 'cos') {
    if (a.low === 0) {
      return point(operator === 'sin' ? 0 : 1);
    }
    const near = approximate(operator === 'sin' ? deterministicSinDegrees(a.low) : deterministicCosDegrees(a.low));
    return near === undefined ? undefined : clip(near, -1, 1);
  }
  if (a.low === 1) {
    return point(0);
  }
  return approximate(operator === 'ln' ? deterministicLog(a.low) : deterministicLog10(a.low));
};

const unary = (operator: string, value: Bounded): Bounded | undefined => {
  switch (operator) {
    case 'abs': {
      if (value.low >= 0) {
        return value;
      }
      if (value.high <= 0) {
        return negate(value);
      }
      return value.integer && value.low === INTEGER_MINIMUM ? undefined : { low: 0, high: Math.max(-value.low, value.high), integer: value.integer };
    }
    case 'neg': {
      return negate(value);
    }
    case 'ceiling':
    case 'floor':
    case 'round':
    case 'truncate': {
      return rounded(operator, value);
    }
    case 'cvi': {
      const truncated = Math.trunc(value.low);
      return truncated === Math.trunc(value.high) ? integer(truncated) : undefined;
    }
    case 'cvr': {
      return asReal(value);
    }
    default: {
      return unaryReal(operator, value);
    }
  }
};

const UNARY = new Set(['abs', 'ceiling', 'cvi', 'cvr', 'floor', 'neg', 'round', 'sqrt', 'sin', 'cos', 'ln', 'log', 'truncate']);

// Integer operators on one value each renderer reads alike: and, or, xor, idiv, mod and bitshift on 32-bit integers, bitshift by fewer than 32 places.
const integerBinary = (operator: string, left: number, right: number): number | undefined => {
  switch (operator) {
    case 'and': {
      return left & right;
    }
    case 'or': {
      return left | right;
    }
    case 'xor': {
      return left ^ right;
    }
    case 'idiv': {
      return right === 0 ? undefined : Math.trunc(left / right);
    }
    case 'mod': {
      return right === 0 ? undefined : left % right;
    }
    case 'bitshift': {
      if (Math.abs(right) >= 32) {
        return undefined;
      }
      return right >= 0 ? left << right : left >>> -right;
    }
    default: {
      return undefined;
    }
  }
};

const binaryNumber = (operator: string, left: Bounded, right: Bounded): StackValue => {
  const comparison = COMPARISONS.get(operator);
  if (comparison !== undefined) {
    return booleanValue(comparison(left, right));
  }
  switch (operator) {
    case 'add': {
      return numberValue(add(left, right));
    }
    case 'sub': {
      return numberValue(add(left, right, -1));
    }
    case 'mul': {
      return numberValue(multiply(left, right));
    }
    case 'div': {
      return numberValue(divide(left, right));
    }
    case 'exp': {
      return numberValue(power(left, right));
    }
    case 'atan': {
      if (!isPoint(left) || !isPoint(right)) {
        return DIFFERS;
      }
      // An angle near 0 can come out near 360 in another library.
      const angle = approximate(deterministicAtanDegrees(left.low, right.low));
      return numberValue(angle !== undefined && angle.low > 0 && angle.high < 360 ? angle : undefined);
    }
    default: {
      if (!left.integer || !right.integer || !isPoint(left) || !isPoint(right)) {
        return DIFFERS;
      }
      const result = integerBinary(operator, left.low, right.low);
      return numberValue(result === undefined ? undefined : integer(result));
    }
  }
};

const BINARY = new Set(['add', 'sub', 'mul', 'div', 'exp', 'atan', 'lt', 'le', 'gt', 'ge', 'and', 'or', 'xor', 'idiv', 'mod', 'bitshift']);

// Runs a calculator program on bounds, as calculatorFunction runs it on numbers; false where renderers can differ: a branch on a condition they can compute differently, a stack operation whose count they can, or an operand of a type they may not accept.
const runBounded = (words: ReadonlyArray<CalculatorWord>, stack: Array<StackValue>): boolean => {
  for (const word of words) {
    if (typeof word !== 'string') {
      stack.push({ kind: 'procedure', words: word.words });
      continue;
    }
    if (word === 'true' || word === 'false') {
      stack.push({ kind: 'boolean', value: word === 'true' });
      continue;
    }
    const written = calculatorNumber(word);
    if (written !== undefined) {
      stack.push(numberValue(written.integer ? integer(written.value) : boundedReal(written.value)));
      continue;
    }
    if (!operate(word, stack)) {
      return false;
    }
  }
  return true;
};

// A count operand of copy, index and roll: an integer every renderer reads alike.
const countOf = (value: StackValue | undefined): number | undefined =>
  value?.kind === 'number' && value.value.integer && isPoint(value.value) ? value.value.low : undefined;

const stackOperation = (operator: string, stack: Array<StackValue>): boolean | undefined => {
  switch (operator) {
    case 'pop': {
      return stack.pop() !== undefined;
    }
    case 'dup': {
      const top = stack.at(-1);
      if (top !== undefined) {
        stack.push(top);
      }
      return top !== undefined;
    }
    case 'exch': {
      const right = stack.pop();
      const left = stack.pop();
      if (left === undefined || right === undefined) {
        return false;
      }
      stack.push(right, left);
      return true;
    }
    case 'copy': {
      const count = countOf(stack.pop());
      if (count === undefined || count < 0 || count > stack.length) {
        return false;
      }
      stack.push(...stack.slice(stack.length - count));
      return true;
    }
    case 'index': {
      const index = countOf(stack.pop());
      const value = index === undefined || index < 0 ? undefined : stack[stack.length - index - 1];
      if (value === undefined) {
        return false;
      }
      stack.push(value);
      return true;
    }
    case 'roll': {
      const shift = countOf(stack.pop());
      const count = countOf(stack.pop());
      if (shift === undefined || count === undefined || count < 0 || count > stack.length) {
        return false;
      }
      if (count > 0) {
        const items = stack.splice(-count);
        const offset = ((shift % count) + count) % count;
        stack.push(...items.slice(count - offset), ...items.slice(0, count - offset));
      }
      return true;
    }
    default: {
      return undefined;
    }
  }
};

const operate = (operator: string, stack: Array<StackValue>): boolean => {
  const moved = stackOperation(operator, stack);
  if (moved !== undefined) {
    return moved;
  }
  if (operator === 'if' || operator === 'ifelse') {
    const otherwise = operator === 'ifelse' ? stack.pop() : undefined;
    const then = stack.pop();
    const condition = stack.pop();
    if (condition?.kind !== 'boolean' || then?.kind !== 'procedure' || (operator === 'ifelse' && otherwise?.kind !== 'procedure')) {
      return false;
    }
    if (condition.value) {
      return runBounded(then.words, stack);
    }
    return otherwise?.kind === 'procedure' ? runBounded(otherwise.words, stack) : true;
  }
  if (UNARY.has(operator) || operator === 'not') {
    const value = stack.pop();
    if (value === undefined || value.kind === 'procedure') {
      return false;
    }
    if (value.kind === 'boolean') {
      stack.push(operator === 'not' ? { kind: 'boolean', value: !value.value } : DIFFERS);
    } else if (value.kind === 'differs') {
      stack.push(DIFFERS);
    } else if (operator === 'not') {
      stack.push(value.value.integer && isPoint(value.value) ? numberValue(integer(~value.value.low)) : DIFFERS);
    } else {
      stack.push(numberValue(unary(operator, value.value)));
    }
    return true;
  }
  if (BINARY.has(operator) || operator === 'eq' || operator === 'ne') {
    const right = stack.pop();
    const left = stack.pop();
    if (left === undefined || right === undefined || left.kind === 'procedure' || right.kind === 'procedure') {
      return false;
    }
    stack.push(binary(operator, left, right));
    return true;
  }
  return false;
};

const binary = (operator: string, left: StackValue, right: StackValue): StackValue => {
  if (left.kind === 'boolean' && right.kind === 'boolean') {
    const results = new Map([
      ['and', left.value && right.value],
      ['or', left.value || right.value],
      ['xor', left.value !== right.value],
      ['eq', left.value === right.value],
      ['ne', left.value !== right.value],
    ]);
    return booleanValue(results.get(operator));
  }
  if (left.kind !== 'number' || right.kind !== 'number') {
    return DIFFERS;
  }
  if (operator === 'eq' || operator === 'ne') {
    const same = equal(left.value, right.value);
    return booleanValue(same === undefined ? undefined : same === (operator === 'eq'));
  }
  return binaryNumber(operator, left.value, right.value);
};

// A type 4 function on bounds: its program run once for each input, outputs that are numbers only.
const calculator = (data: Uint8Array): BoundedFunction => {
  // 7.2.2, Table 1 makes NUL white space, which Ghostscript 10.05.1 and Poppler 25.03 do not read as such in a calculator program.
  if (data.includes(0)) {
    return NEVER;
  }
  const words = readCalculatorProgram(data);
  return input => {
    const stack: Array<StackValue> = input.map(value => ({ kind: 'number', value }));
    if (!runBounded(words, stack)) {
      return undefined;
    }
    const outputs = stack.map(value => (value.kind === 'number' ? value.value : undefined));
    return outputs.every(value => value !== undefined) ? outputs : undefined;
  };
};

// A type 2 function on bounds (7.10.3): C0 + x^N × (C1 − C0).
const exponential = (entry: EntryReader, resolve: FunctionResolver, domain: ReadonlyArray<number>): BoundedFunction => {
  const c0 = boundedAll(entry('C0') === undefined ? [0] : numberArray(entry('C0'), 'C0', resolve));
  const c1 = boundedAll(entry('C1') === undefined ? [1] : numberArray(entry('C1'), 'C1', resolve));
  const exponent = numeric(entry('N'), 'N');
  const n = readable([exponent]) ? boundedReal(exponent) : undefined;
  if (c0 === undefined || c1 === undefined || n === undefined) {
    return NEVER;
  }
  return input => {
    const [x] = input;
    const t = x === undefined ? undefined : power(clip(x, domain[0] ?? 0, domain[1] ?? 0), n);
    if (t === undefined) {
      return undefined;
    }
    const outputs = c0.map((start, index) => {
      const end = c1[index];
      const span = end === undefined ? undefined : add(end, start, -1);
      const scaled = span === undefined ? undefined : multiply(t, span);
      return scaled === undefined ? undefined : add(start, scaled);
    });
    return outputs.every(value => value !== undefined) ? outputs : undefined;
  };
};

// A type 3 function on bounds (7.10.4). Its Bounds must follow 7.10.4, the last allowed at Domain1; at an input on a bound, the subdomain to its left, where Ghostscript 10.05.1 places it, and the one to its right, where 7.10.4 and the other renderers place it, are both possible.
const stitching = (
  entry: EntryReader,
  resolve: FunctionResolver,
  domain: ReadonlyArray<number>,
  child: (value: PdfObject) => BoundedFunction,
): BoundedFunction => {
  const functions = entry('Functions');
  const bounds = numberArray(entry('Bounds'), 'Bounds', resolve);
  if (!readable(bounds)) {
    return NEVER;
  }
  const encode = boundedAll(numberArray(entry('Encode'), 'Encode', resolve));
  const [start = 0, end = 0] = domain;
  const points = [start, ...bounds, end];
  const ordered = points.every(
    (value, index) => index === 0 || value > (points[index - 1] ?? 0) || (index === points.length - 1 && value === points[index - 1]),
  );
  if (functions?.kind !== 'array' || encode === undefined || (bounds.length > 0 && !ordered)) {
    return NEVER;
  }
  const subfunctions = functions.items.map(item => child(item));
  const last = subfunctions.length - 1;
  const segment = (x: number, closedRight: boolean): number => {
    const index = bounds.findIndex(bound => (closedRight ? x <= bound : x < bound));
    return index === -1 ? last : index;
  };
  return input => {
    const [given] = input;
    if (given === undefined) {
      return undefined;
    }
    const x = clip(given, start, end);
    const segments = [segment(x.low, false), segment(x.low, true), segment(x.high, false), segment(x.high, true)];
    const first = Math.min(...segments);
    const final = Math.max(...segments);
    let result: Array<Bounded> | undefined;
    for (let index = first; index <= final; index++) {
      const from = boundedAll([index === 0 ? start : (bounds[index - 1] ?? 0), index === last ? end : (bounds[index] ?? 0)]);
      const to = [encode[index * 2], encode[index * 2 + 1]] as const;
      const [left, right] = from ?? [];
      if (left === undefined || right === undefined || to[0] === undefined || to[1] === undefined) {
        return undefined;
      }
      const mapped = interpolate(clip(x, left.low, right.high), [left, right], [to[0], to[1]]);
      const outputs = mapped === undefined ? undefined : subfunctions[index]?.([mapped]);
      if (outputs === undefined || (result !== undefined && outputs.length !== result.length)) {
        return undefined;
      }
      // Either subfunction may give the value, so the bounds hold both; the caller tells a rounding difference from a wider one.
      result = result === undefined ? [...outputs] : result.map((value, output) => hull(value, outputs[output] ?? value));
    }
    return result;
  };
};

// A type 0 function on bounds (7.10.2), linear only. An input renderers may place in different cells of the sample table, or on a sample in one and beside it in another, gives undefined.
const sampled = (
  entry: EntryReader,
  resolve: FunctionResolver,
  data: Uint8Array,
  domain: ReadonlyArray<number>,
  range: ReadonlyArray<number>,
): BoundedFunction => {
  const sizes = numberArray(entry('Size'), 'Size', resolve);
  const bits = numeric(entry('BitsPerSample'), 'BitsPerSample');
  const order = entry('Order');
  const encode = boundedAll(entry('Encode') === undefined ? sizes.flatMap(size => [0, size - 1]) : numberArray(entry('Encode'), 'Encode', resolve));
  const decode = boundedAll(entry('Decode') === undefined ? range : numberArray(entry('Decode'), 'Decode', resolve));
  const domainBounds = boundedAll(domain);
  const maximum = boundedReal(2 ** bits - 1);
  if (
    (order !== undefined && numeric(order, 'Order') !== 1) ||
    encode === undefined ||
    decode === undefined ||
    domainBounds === undefined ||
    maximum === undefined
  ) {
    return NEVER;
  }
  const outputs = range.length / 2;
  const sample = (index: number): number => {
    let value = 0;
    for (let bit = index * bits; bit < (index + 1) * bits; bit++) {
      value = value * 2 + (Math.floor((data[Math.floor(bit / 8)] ?? 0) / 2 ** (7 - (bit % 8))) % 2);
    }
    return value;
  };
  return input => {
    const cells: Array<{ readonly floor: number; readonly upper: number; readonly weight: Bounded }> = [];
    for (const [axis, size] of sizes.entries()) {
      const given = input[axis];
      const from = [domainBounds[axis * 2], domainBounds[axis * 2 + 1]] as const;
      const to = [encode[axis * 2], encode[axis * 2 + 1]] as const;
      if (given === undefined || from[0] === undefined || from[1] === undefined || to[0] === undefined || to[1] === undefined) {
        return undefined;
      }
      const mapped = interpolate(clip(given, from[0].low, from[1].high), [from[0], from[1]], [to[0], to[1]]);
      if (mapped === undefined) {
        return undefined;
      }
      const position = clip(mapped, 0, size - 1);
      const floor = Math.floor(position.low);
      // A position that is a sample in one arithmetic and between samples in another, or in two cells, is not read alike.
      if (!isPoint(position) && Math.ceil(position.low) <= position.high) {
        return undefined;
      }
      cells.push({ floor, upper: Math.min(floor + 1, size - 1), weight: { low: position.low - floor, high: position.high - floor, integer: false } });
    }
    const result: Array<Bounded> = [];
    for (let channel = 0; channel < outputs; channel++) {
      let weighted: Bounded | undefined = point(0);
      for (let corner = 0; corner < 2 ** cells.length && weighted !== undefined; corner++) {
        let offset = 0;
        let stride = 1;
        let weight: Bounded | undefined = point(1);
        for (const [axis, cell] of cells.entries()) {
          const high = Math.floor(corner / 2 ** axis) % 2 === 1;
          offset += (high ? cell.upper : cell.floor) * stride;
          stride *= sizes[axis] ?? 1;
          const part = high ? cell.weight : add(point(1), cell.weight, -1);
          weight = weight === undefined || part === undefined ? undefined : multiply(weight, part);
        }
        const term = weight === undefined ? undefined : multiply(weight, point(sample(offset * outputs + channel), true));
        weighted = term === undefined ? undefined : add(weighted, term);
      }
      const low = decode[channel * 2];
      const high = decode[channel * 2 + 1];
      const decoded = weighted === undefined || low === undefined || high === undefined ? undefined : interpolate(weighted, [point(0), maximum], [low, high]);
      if (decoded === undefined) {
        return undefined;
      }
      result.push(decoded);
    }
    return result;
  };
};

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;

/**
 * Builds functions on bounds from function objects that a PDF function reader has built already, sharing one resolver as it does, so that the objects are known to be functions within its limits; an object that is not gives a function that is undefined everywhere.
 * Each function clips its inputs to its Domain and its outputs to its Range, as 7.10.1 does.
 */
export const createBoundedFunctionReader = (resolve: FunctionResolver): ((value: PdfObject) => BoundedFunction) => {
  const byReference = new Map<string, BoundedFunction>();
  const read = (value: PdfObject): BoundedFunction => {
    if (value.kind !== 'reference') {
      return build(value);
    }
    const key = referenceKey(value);
    let built = byReference.get(key);
    if (built === undefined) {
      const object = resolve(value);
      built = object.kind === 'reference' ? NEVER : build(object);
      byReference.set(key, built);
    }
    return built;
  };
  const build = (object: PdfObject): BoundedFunction => {
    const dictionary: PdfDictionaryEntries | undefined =
      object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
    // 7.3.7: Ghostscript 10.05.1 reads the first of repeated keys, the others the last; Table 38: FunctionType is an integer, and Poppler 25.03 refuses a real.
    if (dictionary === undefined || repeatsKeys(dictionary) || entryReader(dictionary, resolve)('FunctionType')?.kind !== 'integer') {
      return NEVER;
    }
    const entry = entryReader(dictionary, resolve);
    const type = numeric(entry('FunctionType'), 'FunctionType');
    const domain = numberArray(entry('Domain'), 'Domain', resolve);
    const range = entry('Range') === undefined ? undefined : numberArray(entry('Range'), 'Range', resolve);
    if (!readable(domain) || !readable(range ?? [])) {
      return NEVER;
    }
    let evaluate: BoundedFunction = NEVER;
    if (type === 2) {
      evaluate = exponential(entry, resolve, domain);
    } else if (type === 3) {
      evaluate = stitching(entry, resolve, domain, read);
    } else if (object.kind === 'stream' && range !== undefined) {
      evaluate = type === 4 ? calculator(object.data) : type === 0 ? sampled(entry, resolve, object.data, domain, range) : NEVER;
    }
    return input => {
      const clipped = input.map((value, index) => clip(value, domain[index * 2] ?? 0, domain[index * 2 + 1] ?? 0));
      const output = evaluate(clipped);
      if (output === undefined || range === undefined) {
        return output;
      }
      return output.map((value, index) => clip(value, range[index * 2] ?? 0, range[index * 2 + 1] ?? 0));
    };
  };
  return read;
};
