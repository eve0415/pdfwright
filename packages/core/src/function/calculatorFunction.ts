import type { ParseReason } from '../error/parseError.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import {
  deterministicAtanDegrees,
  deterministicCosDegrees,
  deterministicExp,
  deterministicLog,
  deterministicLog10,
  deterministicSinDegrees,
} from '../number/deterministicMath.ts';
import { latin1 } from '../object/objectValues.ts';
import { isWhitespace } from '../parse/characterClass.ts';

interface Procedure {
  readonly kind: 'procedure';
  readonly tokens: ReadonlyArray<Token>;
}
type Value = number | boolean | Procedure;
type Token = Value | string;

const error = (message: string, reason: ParseReason): ParseError => new ParseError(`calculator function: ${message}`, 0, reason);

/** A word of a calculator program, or the words a pair of braces delimits. */
export type CalculatorWord = string | { readonly kind: 'procedure'; readonly words: ReadonlyArray<CalculatorWord> };

const literal = (word: string): Token => {
  if (word === 'true' || word === 'false') {
    return word === 'true';
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/u.test(word)) {
    return Number(word);
  }
  return word;
};

// 7.10.5.1: braces "shall delimit expressions that are executed conditionally by the if and ifelse operators", "boolean { expression } if" and "boolean { expression1 } { expression2 } ifelse", and "no 'procedure objects' shall be involved"; braces anywhere else are not a calculator function, and renderers run them differently.
const conditionalsOnly = (words: ReadonlyArray<CalculatorWord>): void => {
  for (const [index, word] of words.entries()) {
    if (typeof word === 'string') {
      continue;
    }
    const next = words[index + 1];
    const previous = words[index - 1];
    const firstOfIfelse = typeof next === 'object' && words[index + 2] === 'ifelse' && typeof previous !== 'object';
    const secondOfIfelse = next === 'ifelse' && typeof previous === 'object' && typeof words[index - 2] !== 'object';
    if (next !== 'if' && !firstOfIfelse && !secondOfIfelse) {
      throw error('a procedure that if or ifelse does not take', 'calculator-syntax');
    }
    conditionalsOnly(word.words);
  }
};

const MAX_WORDS = 10_000;

// Braces stand alone, and any other word runs to white space, a comment, which runs to the end of its line, or a brace.
const endsWord = (byte: number): boolean => byte === 0x7b || byte === 0x7d || byte === 0x25 || isWhitespace(byte);

// The braces and words of a program in order, comments removed; ResourceLimitError at the word past MAX_WORDS, so that no more are made than the limit allows, however long the data is.
const programWords = (data: Uint8Array): ReadonlyArray<string> => {
  const words: Array<string> = [];
  let position = 0;
  while (position < data.length) {
    const byte = data[position] ?? 0;
    const start = position;
    position++;
    if (isWhitespace(byte)) {
      continue;
    }
    if (byte === 0x25) {
      while (position < data.length && data[position] !== 0x0a && data[position] !== 0x0d) {
        position++;
      }
      continue;
    }
    while (!endsWord(byte) && position < data.length && !endsWord(data[position] ?? 0)) {
      position++;
    }
    if (words.length === MAX_WORDS) {
      throw new ResourceLimitError('calculator-tokens', 'calculator function has too many tokens');
    }
    words.push(latin1(data.subarray(start, position)));
  }
  return words;
};

/**
 * The words of a calculator program inside its outer braces (ISO 32000-1:2008, 7.10.5.1), comments removed; ParseError for a program outside the type 4 syntax, braces among them that do not delimit the expressions of if and ifelse, and ResourceLimitError for more than 10,000 words or braces nested deeper than 16.
 */
export const readCalculatorProgram = (data: Uint8Array): ReadonlyArray<CalculatorWord> => {
  // ISO 32000-1:2008, 7.10.5.1: calculator code is enclosed in braces; conditional expressions use nested braces.
  const frames: Array<Array<CalculatorWord>> = [[]];
  for (const word of programWords(data)) {
    if (word === '{') {
      if (frames.length > 16) {
        throw new ResourceLimitError('calculator-procedure-depth', 'calculator function nesting exceeds 16');
      }
      frames.push([]);
    } else if (word === '}') {
      const closed = frames.pop();
      if (closed === undefined || frames.length === 0) {
        throw error('unmatched brace', 'calculator-syntax');
      }
      frames.at(-1)?.push({ kind: 'procedure', words: closed });
    } else {
      frames.at(-1)?.push(word);
    }
  }
  if (frames.length !== 1) {
    throw error('unclosed brace', 'calculator-syntax');
  }
  const [outer] = frames;
  if (outer?.length !== 1) {
    throw error('expected one outer procedure', 'calculator-syntax');
  }
  const [first] = outer;
  if (typeof first !== 'object') {
    throw error('expected outer braces', 'calculator-syntax');
  }
  conditionalsOnly(first.words);
  return first.words;
};

const tokensOf = (words: ReadonlyArray<CalculatorWord>): Array<Token> =>
  words.map(word => (typeof word === 'string' ? literal(word) : { kind: 'procedure', tokens: tokensOf(word.words) }));

const pop = (stack: Array<Value>): Value => {
  const value = stack.pop();
  if (value === undefined) {
    throw error('stack underflow', 'calculator-stack-underflow');
  }
  return value;
};

const number = (stack: Array<Value>): number => {
  const value = pop(stack);
  if (typeof value !== 'number') {
    throw error('expected number', 'calculator-type');
  }
  return value;
};

const boolean = (stack: Array<Value>): boolean => {
  const value = pop(stack);
  if (typeof value !== 'boolean') {
    throw error('expected boolean', 'calculator-type');
  }
  return value;
};

const procedure = (stack: Array<Value>): Procedure => {
  const value = pop(stack);
  if (typeof value !== 'object') {
    throw error('expected procedure', 'calculator-type');
  }
  return value;
};

const int = (value: number): number => {
  if (!Number.isFinite(value)) {
    throw error('non-finite integer', 'calculator-undefined-result');
  }
  return Math.trunc(value);
};

// ECMA-262 converts an integer to 32 bits modulo 2^32, so the shifts and `|` give the unsigned and signed readings of a pattern exactly.
const unsigned32 = (value: number): number => int(value) >>> 0;
const signed32 = (pattern: number): number => pattern | 0;

const unary = (operator: string, value: number): number | undefined => {
  switch (operator) {
    case 'abs': {
      return Math.abs(value);
    }
    case 'ceiling': {
      return Math.ceil(value);
    }
    case 'cvi':
    case 'truncate': {
      return Math.trunc(value);
    }
    case 'cvr': {
      return value;
    }
    case 'floor': {
      return Math.floor(value);
    }
    case 'neg': {
      return -value;
    }
    case 'round': {
      // ISO 32000-1:2008, 7.10.5 and Annex B defer to PostScript round, the nearest integer with half ties toward positive infinity, which Math.round gives exactly for every double.
      return Math.round(value);
    }
    case 'sqrt': {
      return Math.sqrt(value);
    }
    case 'sin': {
      return deterministicSinDegrees(value);
    }
    case 'cos': {
      return deterministicCosDegrees(value);
    }
    case 'ln': {
      return deterministicLog(value);
    }
    case 'log': {
      return deterministicLog10(value);
    }
    default: {
      return undefined;
    }
  }
};

const binary = (operator: string, left: number, right: number): number | boolean | undefined => {
  switch (operator) {
    case 'add': {
      return left + right;
    }
    case 'sub': {
      return left - right;
    }
    case 'mul': {
      return left * right;
    }
    case 'div': {
      return left / right;
    }
    case 'idiv': {
      return int(left / right);
    }
    case 'mod': {
      return int(left) % int(right);
    }
    case 'exp': {
      return deterministicExp(left, right);
    }
    case 'atan': {
      return deterministicAtanDegrees(left, right);
    }
    case 'lt': {
      return left < right;
    }
    case 'le': {
      return left <= right;
    }
    case 'gt': {
      return left > right;
    }
    case 'ge': {
      return left >= right;
    }
    default: {
      return undefined;
    }
  }
};

const logic = (operator: string, left: Value, right: Value): Value => {
  if (typeof left === 'boolean' && typeof right === 'boolean') {
    if (operator === 'and') {
      return left && right;
    }
    if (operator === 'or') {
      return left || right;
    }
    return left !== right;
  }
  if (typeof left !== 'number' || typeof right !== 'number') {
    throw error('invalid boolean operands', 'calculator-type');
  }
  let a = unsigned32(left);
  let b = unsigned32(right);
  let result = 0;
  let place = 1;
  for (let index = 0; index < 32; index++) {
    const first = a % 2 === 1;
    const second = b % 2 === 1;
    let set = first !== second;
    if (operator === 'and') {
      set = first && second;
    } else if (operator === 'or') {
      set = first || second;
    }
    if (set) {
      result += place;
    }
    a = Math.floor(a / 2);
    b = Math.floor(b / 2);
    place *= 2;
  }
  return signed32(result);
};

const stackOperation = (operator: string, stack: Array<Value>): boolean => {
  if (operator === 'pop') {
    pop(stack);
    return true;
  }
  if (operator === 'dup') {
    const value = pop(stack);
    stack.push(value, value);
    return true;
  }
  if (operator === 'exch') {
    const right = pop(stack);
    const left = pop(stack);
    stack.push(right, left);
    return true;
  }
  if (operator === 'copy') {
    const count = int(number(stack));
    if (count < 0 || count > stack.length) {
      throw error('invalid copy count', count < 0 ? 'calculator-range' : 'calculator-stack-underflow');
    }
    if (count > 0) {
      stack.push(...stack.slice(-count));
    }
    return true;
  }
  if (operator === 'index') {
    const index = int(number(stack));
    if (index < 0 || index >= stack.length) {
      throw error('invalid index', index < 0 ? 'calculator-range' : 'calculator-stack-underflow');
    }
    stack.push(stack[stack.length - index - 1] ?? 0);
    return true;
  }
  if (operator === 'roll') {
    const shift = int(number(stack));
    const count = int(number(stack));
    if (count < 0 || count > stack.length) {
      throw error('invalid roll count', count < 0 ? 'calculator-range' : 'calculator-stack-underflow');
    }
    if (count > 0) {
      const items = stack.splice(-count);
      const offset = ((shift % count) + count) % count;
      stack.push(...items.slice(count - offset), ...items.slice(0, count - offset));
    }
    return true;
  }
  return false;
};

const controlOperation = (operator: string, stack: Array<Value>, run: (tokens: ReadonlyArray<Token>) => void): boolean => {
  if (operator !== 'if' && operator !== 'ifelse') {
    return false;
  }
  const falseBranch = operator === 'ifelse' ? procedure(stack) : undefined;
  const trueBranch = procedure(stack);
  const condition = boolean(stack);
  if (condition) {
    run(trueBranch.tokens);
  } else if (falseBranch !== undefined) {
    run(falseBranch.tokens);
  }
  return true;
};

const logicalOperation = (operator: string, stack: Array<Value>): boolean => {
  if (operator === 'not') {
    const value = pop(stack);
    if (typeof value === 'boolean') {
      stack.push(!value);
    } else if (typeof value === 'number') {
      stack.push(-int(value) - 1);
    } else {
      throw error('invalid not operand', 'calculator-type');
    }
    return true;
  }
  if (operator === 'and' || operator === 'or' || operator === 'xor') {
    const right = pop(stack);
    stack.push(logic(operator, pop(stack), right));
    return true;
  }
  if (operator === 'bitshift') {
    // ISO 32000-1:2008, 7.10.5.1 defers to the PostScript bitshift operator: the 32-bit pattern shifts with zero fill, so a right shift does not keep the sign bit and bits shifted past 32 are lost.
    const shift = int(number(stack));
    const pattern = unsigned32(number(stack));
    if (Math.abs(shift) >= 32) {
      stack.push(0);
    } else {
      stack.push(shift >= 0 ? pattern << shift : signed32(pattern >>> -shift));
    }
    return true;
  }
  return false;
};

const arithmeticOperation = (operator: string, stack: Array<Value>): boolean => {
  if (['abs', 'ceiling', 'cvi', 'cvr', 'floor', 'neg', 'round', 'sqrt', 'sin', 'cos', 'ln', 'log', 'truncate'].includes(operator)) {
    const result = unary(operator, number(stack));
    // PostScript Language Reference, third edition: sqrt, ln and log raise rangecheck, the only unary operators here whose result can be non-finite.
    if (result === undefined || !Number.isFinite(result)) {
      throw error('invalid arithmetic result', 'calculator-range');
    }
    stack.push(result);
    return true;
  }
  if (operator === 'eq' || operator === 'ne') {
    // ISO 32000-1:2008, 7.10.5 and Annex B allow any operands for PostScript eq and ne.
    const right = pop(stack);
    const left = pop(stack);
    stack.push(operator === 'eq' ? left === right : left !== right);
    return true;
  }
  if (['add', 'sub', 'mul', 'div', 'idiv', 'mod', 'exp', 'atan', 'lt', 'le', 'gt', 'ge'].includes(operator)) {
    const right = number(stack);
    const result = binary(operator, number(stack), right);
    // PostScript Language Reference, third edition: add, sub, mul, div, idiv, mod and exp raise undefinedresult.
    if (result === undefined || (typeof result === 'number' && !Number.isFinite(result))) {
      throw error('invalid arithmetic result', 'calculator-undefined-result');
    }
    stack.push(result);
    return true;
  }
  return false;
};

// ISO 32000-1:2008, 7.10.5.1: input values form the initial stack, and a stack with capacity 100 suffices.
const checkStackLength = (length: number): void => {
  if (length > 100) {
    throw new ResourceLimitError('calculator-stack-values', 'calculator stack exceeds 100 values');
  }
};

// Braces delimit only the expressions of if and ifelse, each run at most once where it stands, so a run executes no more tokens than the program has and nests no deeper than its braces, both limited when it is read.
const execute = (tokens: ReadonlyArray<Token>, stack: Array<Value>): void => {
  const run = (body: ReadonlyArray<Token>): void => {
    for (const token of body) {
      if (typeof token !== 'string') {
        stack.push(token);
      } else if (
        !controlOperation(token, stack, run) &&
        !stackOperation(token, stack) &&
        !logicalOperation(token, stack) &&
        !arithmeticOperation(token, stack)
      ) {
        // ISO 32000-1:2008, 7.10.5.1: the language has no names, so a word that is not an operator is a syntax error.
        throw error(`unknown operator ${token}`, 'calculator-syntax');
      }
      checkStackLength(stack.length);
    }
  };
  run(tokens);
};

export const createCalculatorFunction = (data: Uint8Array, inputs: number, outputs: number): ((values: ReadonlyArray<number>) => Array<number>) => {
  const tokens = tokensOf(readCalculatorProgram(data));
  return values => {
    if (values.length !== inputs) {
      throw error('input dimension mismatch', 'calculator-dimension');
    }
    checkStackLength(values.length);
    const stack: Array<Value> = [...values];
    execute(tokens, stack);
    // ISO 32000-1:2008, 7.10.5.1: the values left on the stack are the outputs, as many as Range gives and all numbers. A program that leaves more, such as one that does not pop its input, is malformed, and Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 take the values on top.
    if (stack.length < outputs) {
      throw error('output dimension mismatch', 'calculator-dimension');
    }
    return stack.slice(stack.length - outputs).map(value => {
      if (typeof value !== 'number') {
        throw error('non-number output', 'calculator-type');
      }
      return value;
    });
  };
};
