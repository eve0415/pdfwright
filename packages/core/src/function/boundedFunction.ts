import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CalculatorWord } from './calculatorFunction.ts';
import type { EntryReader, FunctionResolver } from './pdfFunction.ts';

import { deterministicPow } from '../number/deterministicMath.ts';
import { repeatsKeys } from '../object/pdfDictionaryEntries.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { calculatorNumber } from '../parse/numberSpelling.ts';

import { readCalculatorProgram } from './calculatorFunction.ts';
import { chargingRereads, entryReader, numberArray, numeric } from './pdfFunction.ts';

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

/** The inputs and outputs of a function whose every part, reached by an input or not, is in the regular class, and its Domain. */
export interface FunctionShape {
  readonly inputs: number;
  readonly outputs: number;
  readonly domain: ReadonlyArray<number>;
}

/** A function evaluated on bounds: undefined for a function or an input outside the regular class that `createBoundedFunctionReader` describes. */
export interface BoundedFunction {
  (input: ReadonlyArray<Bounded>): ReadonlyArray<Bounded> | undefined;
  /** Undefined for a function outside the regular class, which gives undefined for every input. */
  readonly shape: FunctionShape | undefined;
}

type Evaluate = (input: ReadonlyArray<Bounded>) => ReadonlyArray<Bounded> | undefined;

/** A function's evaluation on bounds and the number of its outputs, or undefined for a function outside the regular class. */
interface Regular {
  readonly evaluate: Evaluate;
  readonly outputs: number;
}

// Table C.1: the largest real and the 32-bit integer range.
const REAL_MAXIMUM = 3.4028234663852886e38;
const INTEGER_MINIMUM = -(2 ** 31);
const INTEGER_MAXIMUM = 2 ** 31 - 1;
// One rounding to single precision moves a value by at most 2^-24 of it, and the double arithmetic that computes the bounds by far less.
const ROUNDING = 2 ** -23;
// A result below the smallest normal single-precision number may be flushed to 0.
const UNDERFLOW = 2 ** -126;
// pow, which a type 2 function uses, is taken to be within 2^-16 of its value, relatively or absolutely, in every renderer's library.
const LIBRARY = 2 ** -16;

const NEVER: BoundedFunction = Object.assign((): undefined => undefined, { shape: undefined });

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

// Whether every reading of a value lies within limits written as reals, which a renderer may read to single precision, so that clipping to them changes nothing in any renderer, also one that clips where 7.10 says to and one that does not.
const within = (value: Bounded, low: number, high: number): boolean => {
  const from = boundedReal(low);
  const to = boundedReal(high);
  return from !== undefined && to !== undefined && value.low >= from.high && value.high <= to.low;
};

// x^N for a type 2 function: exact where C, Annex F defines pow so (x^0 = 1, 1^N = 1, 0^N = 0 for N > 0) and for N = 1, and else within LIBRARY of the values at the corners, for x not negative, where pow is monotone in each.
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
  if (base.low < 0) {
    return undefined;
  }
  const corners = [
    deterministicPow(base.low, exponent.low),
    deterministicPow(base.low, exponent.high),
    deterministicPow(base.high, exponent.low),
    deterministicPow(base.high, exponent.high),
  ];
  const low = Math.min(...corners);
  const high = Math.max(...corners);
  return real(low - Math.abs(low) * LIBRARY - LIBRARY, high + Math.abs(high) * LIBRARY + LIBRARY);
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

// The operators of a type 4 program the regular class admits: arithmetic without branches, comparisons or transcendental functions, and stack operations, those that take a count only after a count written as an integer.
const ARITHMETIC = new Set(['add', 'sub', 'mul', 'div']);
const COUNTED = new Set(['copy', 'index', 'roll']);

// A number written as a plain decimal, without exponent or plus sign, that Ghostscript 10.05.1 reads as its value (`calculatorNumber`), below 2^31 in magnitude, and an integer one exactly representable in single precision: Ghostscript and Poppler 25.03 read other forms differently (7.10.5.1 refers to the PostScript syntax, which allows them).
const plainNumber = (word: string): Bounded | undefined => {
  const value = calculatorNumber(word);
  if (value === undefined) {
    return undefined;
  }
  if (!(Math.abs(value) < 2 ** 31)) {
    return undefined;
  }
  if (/^-?\d+$/u.test(word)) {
    return Math.abs(value) <= 2 ** 24 ? point(value, true) : undefined;
  }
  return boundedReal(value);
};

const SIMPLE = new Set(['neg', 'abs', 'cvr', 'pop', 'dup', 'exch']);
const isInteger = (word: CalculatorWord | undefined): boolean => typeof word === 'string' && plainNumber(word)?.integer === true;

// Whether a word of a type 4 program is one the regular class admits where it stands: a number in the regular spelling, an admitted operator, and a counted one only after its counts written as integers; a procedure (branches) is not.
const admitted = (word: CalculatorWord, previous: CalculatorWord | undefined, before: CalculatorWord | undefined): boolean => {
  if (typeof word !== 'string') {
    return false;
  }
  if (plainNumber(word) !== undefined || ARITHMETIC.has(word) || SIMPLE.has(word)) {
    return true;
  }
  return COUNTED.has(word) && isInteger(previous) && (word !== 'roll' || isInteger(before));
};

// A type 4 program run on bounds, or undefined for one outside the regular class, whatever its input: a word not admitted anywhere in it, or white space other than SP, HT, LF and CR. A program in the class gives undefined for an input that leaves it a stack it does not have.
const calculator = (data: Uint8Array): Evaluate | undefined => {
  // 7.2.2, Table 1 makes NUL and FF white space, which Ghostscript 10.05.1 does not read as such in a calculator program, nor Poppler 25.03 NUL.
  if (data.includes(0x00) || data.includes(0x0c)) {
    return undefined;
  }
  const words = readCalculatorProgram(data);
  if (!words.every((word, position) => admitted(word, words[position - 1], words[position - 2]))) {
    return undefined;
  }
  const numbers = words.map(word => (typeof word === 'string' ? plainNumber(word) : undefined));
  return input => {
    const stack: Array<Bounded> = [...input];
    for (const [position, word] of words.entries()) {
      if (typeof word !== 'string') {
        return undefined;
      }
      const written = numbers[position];
      if (written !== undefined) {
        stack.push(written);
        continue;
      }
      if (!operate(word, stack)) {
        return undefined;
      }
    }
    return stack;
  };
};

const operate = (operator: string, stack: Array<Bounded>): boolean => {
  if (ARITHMETIC.has(operator)) {
    const right = stack.pop();
    const left = stack.pop();
    const result =
      left === undefined || right === undefined
        ? undefined
        : operator === 'add'
          ? add(left, right)
          : operator === 'sub'
            ? add(left, right, -1)
            : operator === 'mul'
              ? multiply(left, right)
              : divide(left, right);
    return push(stack, result);
  }
  if (operator === 'neg' || operator === 'abs' || operator === 'cvr') {
    const value = stack.pop();
    if (value === undefined) {
      return false;
    }
    if (operator === 'cvr') {
      return push(stack, asReal(value));
    }
    if (operator === 'neg' || value.high <= 0) {
      return push(stack, negate(value));
    }
    return push(stack, value.low >= 0 ? value : { low: 0, high: Math.max(-value.low, value.high), integer: value.integer });
  }
  if (operator === 'pop') {
    return stack.pop() !== undefined;
  }
  if (operator === 'dup' || operator === 'exch') {
    const top = stack.pop();
    if (top === undefined) {
      return false;
    }
    if (operator === 'dup') {
      stack.push(top, top);
      return true;
    }
    const under = stack.pop();
    if (under === undefined) {
      return false;
    }
    stack.push(top, under);
    return true;
  }
  return COUNTED.has(operator) && counted(operator, stack);
};

const push = (stack: Array<Bounded>, value: Bounded | undefined): boolean => {
  if (value === undefined) {
    return false;
  }
  stack.push(value);
  return true;
};

// copy, index and roll with counts written as integers, which every renderer reads alike.
const counted = (operator: string, stack: Array<Bounded>): boolean => {
  if (operator === 'roll') {
    const shift = stack.pop()?.low;
    const count = stack.pop()?.low;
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
  const count = stack.pop()?.low;
  if (count === undefined || count < 0 || count >= stack.length + (operator === 'copy' ? 1 : 0)) {
    return false;
  }
  const picked = operator === 'copy' ? stack.slice(stack.length - count) : [stack[stack.length - count - 1]];
  return picked.every(value => push(stack, value));
};

// A type 2 function on bounds (7.10.3): C0 + x^N × (C1 − C0).
const exponential = (entry: EntryReader, resolve: FunctionResolver): Regular | undefined => {
  const c0 = boundedAll(entry('C0') === undefined ? [0] : numberArray(entry('C0'), 'C0', resolve));
  const c1 = boundedAll(entry('C1') === undefined ? [1] : numberArray(entry('C1'), 'C1', resolve));
  const exponent = numeric(entry('N'), 'N');
  const n = readable([exponent]) ? boundedReal(exponent) : undefined;
  if (c0 === undefined || c1?.length !== c0.length || n === undefined) {
    return undefined;
  }
  const evaluate: Evaluate = input => {
    const [x] = input;
    const t = x === undefined ? undefined : power(x, n);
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
  return { evaluate, outputs: c0.length };
};

// A type 3 function on bounds (7.10.4), in the regular class only with Bounds in increasing order strictly inside the Domain and an Encode that maps each subdomain onto itself, so that no interpolation is computed, and for an input strictly inside one subdomain: Ghostscript 10.05.1 places an input on a bound in the subdomain to its left, 7.10.4 and the other renderers in the one to its right.
// Every subfunction, reached by the input or not, is in the class, is "1-input" with "the same output dimensionality" as the others, and has a Domain holding its subdomain, as "the domain of each function" must hold "the corresponding pair of values in Encode": Ghostscript 10.05.1 and Poppler 25.03 refuse the whole function for a subfunction that is not.
const stitching = (
  entry: EntryReader,
  resolve: FunctionResolver,
  domain: ReadonlyArray<number>,
  child: (value: PdfObject) => BoundedFunction,
): Regular | undefined => {
  const functions = entry('Functions');
  const bounds = numberArray(entry('Bounds'), 'Bounds', resolve);
  const encode = numberArray(entry('Encode'), 'Encode', resolve);
  const [start = 0, end = 0] = domain;
  const ends = [start, ...bounds, end];
  const ordered = ends.every((value, index) => index === 0 || value > (ends[index - 1] ?? 0));
  const identity = ends.slice(1).every((value, index) => encode[index * 2] === ends[index] && encode[index * 2 + 1] === value);
  if (
    functions?.kind !== 'array' ||
    functions.items.length !== bounds.length + 1 ||
    !readable(ends) ||
    !ordered ||
    !identity ||
    encode.length !== bounds.length * 2 + 2
  ) {
    return undefined;
  }
  const subfunctions = functions.items.map(item => child(item));
  const outputs = subfunctions[0]?.shape?.outputs;
  const valid = subfunctions.every((subfunction, index) => {
    const { shape } = subfunction;
    const [from = 0, to = 0] = shape?.domain ?? [];
    return shape?.inputs === 1 && shape.outputs === outputs && from <= (ends[index] ?? 0) && to >= (ends[index + 1] ?? 0);
  });
  if (outputs === undefined || !valid) {
    return undefined;
  }
  const evaluate: Evaluate = input => {
    const [x] = input;
    if (x === undefined) {
      return undefined;
    }
    // The first subdomain is closed at Domain0 and the last at Domain1, which the input is within; each bound is a limit the input must be strictly on one side of.
    const index = bounds.findIndex(bound => x.high < (boundedReal(bound)?.low ?? bound));
    const segment = index === -1 ? bounds.length : index;
    const lower = segment === 0 ? undefined : boundedReal(bounds[segment - 1] ?? 0);
    if (lower !== undefined && !(x.low > lower.high)) {
      return undefined;
    }
    return subfunctions[segment]?.([x]);
  };
  return { evaluate, outputs };
};

// Whether a value is written as an integer, or each item of an array is: Table 39 makes Size, BitsPerSample and Order integers, and Ghostscript 10.05.1 or Poppler 25.03 refuse a function that writes Size or BitsPerSample as a real.
const writtenAsIntegers = (value: PdfObject | undefined, resolve: FunctionResolver): boolean =>
  value?.kind === 'array'
    ? value.items.every(item => (item.kind === 'reference' ? resolve(item) : item).kind === 'integer')
    : value === undefined || value.kind === 'integer';

// A type 0 function on bounds (7.10.2), in the regular class only with Domain [0 1], the default Encode and a Decode of [0 1] for each output, with Size, BitsPerSample and Order written as integers, at inputs of exactly 0 or 1, which are its first and last samples in every order of computing the sample position.
const sampled = (
  entry: EntryReader,
  resolve: FunctionResolver,
  data: Uint8Array,
  domain: ReadonlyArray<number>,
  range: ReadonlyArray<number>,
): Evaluate | undefined => {
  const sizes = numberArray(entry('Size'), 'Size', resolve);
  const bits = numeric(entry('BitsPerSample'), 'BitsPerSample');
  const order = entry('Order');
  const encode = entry('Encode') === undefined ? undefined : numberArray(entry('Encode'), 'Encode', resolve);
  const decode = entry('Decode') === undefined ? range : numberArray(entry('Decode'), 'Decode', resolve);
  const unitDomain = domain.every((value, index) => value === index % 2);
  const defaultEncode = encode === undefined || encode.every((value, index) => value === (index % 2 === 0 ? 0 : (sizes[(index - 1) / 2] ?? 1) - 1));
  const unitDecode = decode.every((value, index) => value === index % 2);
  const maximum = boundedReal(2 ** bits - 1);
  const integers = ['Size', 'BitsPerSample', 'Order'].every(name => writtenAsIntegers(entry(name), resolve));
  if ((order !== undefined && numeric(order, 'Order') !== 1) || !integers || !unitDomain || !defaultEncode || !unitDecode || maximum === undefined) {
    return undefined;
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
    let offset = 0;
    let stride = 1;
    for (const [axis, size] of sizes.entries()) {
      const given = input[axis];
      if (given === undefined || !isPoint(given) || (given.low !== 0 && given.low !== 1)) {
        return undefined;
      }
      offset += (given.low === 0 ? 0 : size - 1) * stride;
      stride *= size;
    }
    const result: Array<Bounded> = [];
    for (let channel = 0; channel < outputs; channel++) {
      const value = divide(point(sample(offset * outputs + channel), true), maximum);
      if (value === undefined) {
        return undefined;
      }
      result.push(value);
    }
    return result;
  };
};

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;

/**
 * Builds functions on bounds from function objects that a PDF function reader has built already, sharing one resolver as it does; a function outside the regular class gives undefined for every input.
 * The regular class: a type 2 function; a type 4 program of numbers written as plain decimals that Ghostscript reads as their values (`calculatorNumber`) and the operators add, sub, mul, div, neg, abs, cvr, pop, dup, exch, and copy, index and roll after counts written as integers, separated by SP, HT, LF and CR; a type 0 function at the ends of a [0 1] Domain with the default Encode and a [0 1] Decode, its Size, BitsPerSample and Order written as integers; and a type 3 function whose Encode maps each subdomain onto itself, at an input strictly inside a subdomain, of functions in the class.
 * A function is in the class only when every part of it is, reached by an input or not: each subfunction of a type 3 function takes one input, gives as many outputs as the others and as the Range, and has a Domain holding its subdomain (7.10.4), since a renderer refuses the whole function for one part it cannot read.
 * Each function admits an input only where every reading of it lies within the Domain, and gives outputs only where every reading lies within the Range, so that no renderer's clipping, or its absence, changes the result.
 * Each function object is built once however many functions refer to it, directly or through an indirect array they share, and an array read again is charged for its items (`chargingRereads`).
 * The bounds are those of every arithmetic rounding each operation to single precision or finer; each function evaluated counts one byte against the operation's processed bytes.
 */
export const createBoundedFunctionReader = (resolver: FunctionResolver): ((value: PdfObject) => BoundedFunction) => {
  const resolve = chargingRereads(resolver);
  const byReference = new Map<string, BoundedFunction>();
  const shared = new WeakMap<PdfObject, BoundedFunction>();
  const read = (value: PdfObject): BoundedFunction => {
    if (value.kind !== 'reference') {
      let known = shared.get(value);
      if (known === undefined) {
        known = build(value);
        shared.set(value, known);
      }
      return known;
    }
    const key = referenceKey(value);
    let built = byReference.get(key);
    if (built === undefined) {
      const object = resolve(value);
      built = object.kind === 'reference' ? NEVER : read(object);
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
    let regular: Regular | undefined;
    if (type === 2) {
      regular = exponential(entry, resolve);
    } else if (type === 3) {
      regular = stitching(entry, resolve, domain, read);
    } else if (object.kind === 'stream' && range !== undefined && (type === 0 || type === 4)) {
      const data = heldContiguousBytes(object.data, currentMeter());
      const evaluate = type === 4 ? calculator(data) : sampled(entry, resolve, data, domain, range);
      regular = evaluate === undefined ? undefined : { evaluate, outputs: range.length / 2 };
    }
    // Table 38: Range holds a pair for each output.
    if (regular === undefined || (range !== undefined && range.length !== regular.outputs * 2)) {
      return NEVER;
    }
    const { evaluate, outputs } = regular;
    const bounded: Evaluate = input => {
      // Each function evaluated on bounds counts one byte against the operation's processed bytes.
      currentMeter().charge(1);
      if (input.length * 2 !== domain.length || !input.every((value, index) => within(value, domain[index * 2] ?? 0, domain[index * 2 + 1] ?? 0))) {
        return undefined;
      }
      const output = evaluate(input);
      if (output === undefined || range === undefined) {
        return output;
      }
      return output.length * 2 === range.length && output.every((value, index) => within(value, range[index * 2] ?? 0, range[index * 2 + 1] ?? 0))
        ? output
        : undefined;
    };
    return Object.assign(bounded, { shape: { inputs: domain.length / 2, outputs, domain } });
  };
  return read;
};
