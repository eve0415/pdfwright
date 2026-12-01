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
} from './deterministicMath.ts';

interface Procedure {
  readonly kind: 'procedure';
  readonly tokens: ReadonlyArray<Token>;
}
type Value = number | boolean | Procedure;
type Token = Value | string;

const error = (message: string, reason: ParseReason): ParseError => new ParseError(`calculator function: ${message}`, 0, reason);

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
const conditionalsOnly = (tokens: ReadonlyArray<Token>): void => {
  for (const [index, token] of tokens.entries()) {
    if (typeof token !== 'object') {
      continue;
    }
    const next = tokens[index + 1];
    const previous = tokens[index - 1];
    const takenByIf = next === 'if' || next === 'ifelse' || (typeof next === 'object' && tokens[index + 2] === 'ifelse');
    const secondOfIfelse = typeof previous === 'object' && next === 'ifelse';
    if (!takenByIf && !secondOfIfelse) {
      throw error('a procedure that if or ifelse does not take', 'calculator-syntax');
    }
    conditionalsOnly(token.tokens);
  }
};

const lex = (data: Uint8Array): Array<Token> => {
  // ISO 32000-1:2008, 7.10.5.1: calculator code is enclosed in braces; conditional expressions use nested braces.
  const source = new TextDecoder('latin1').decode(data).replaceAll(/%[^\r\n]*/gu, ' ');
  // ISO 32000-1:2008, 7.2.2, Table 1: only NUL, HT, LF, FF, CR and SP are white space.
  const words = source.match(/\{|\}|[^\0\t\n\f\r {}]+/gu) ?? [];
  if (words.length > 10_000) {
    throw new ResourceLimitError('calculator-tokens', 'calculator function has too many tokens');
  }
  const frames: Array<Array<Token>> = [[]];
  for (const word of words) {
    if (word === '{') {
      if (frames.length > 16) {
        throw new ResourceLimitError('calculator-procedure-nesting', 'calculator function nesting exceeds 16');
      }
      frames.push([]);
    } else if (word === '}') {
      const closed = frames.pop();
      if (closed === undefined || frames.length === 0) {
        throw error('unmatched brace', 'calculator-syntax');
      }
      frames.at(-1)?.push({ kind: 'procedure', tokens: closed });
    } else {
      frames.at(-1)?.push(literal(word));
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
  conditionalsOnly(first.tokens);
  return [...first.tokens];
};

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

const unsigned32 = (value: number): number => ((int(value) % 2 ** 32) + 2 ** 32) % 2 ** 32;
const signed32 = (pattern: number): number => (pattern >= 2 ** 31 ? pattern - 2 ** 32 : pattern);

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
      stack.push(signed32(shift >= 0 ? (pattern * 2 ** shift) % 2 ** 32 : Math.floor(pattern / 2 ** -shift)));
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

const execute = (tokens: ReadonlyArray<Token>, stack: Array<Value>): void => {
  let steps = 0;
  let depth = 0;
  const run = (body: ReadonlyArray<Token>): void => {
    if (++depth > 16) {
      throw new ResourceLimitError('calculator-execution-nesting', 'calculator execution nesting exceeds 16');
    }
    for (const token of body) {
      if (++steps > 10_000) {
        throw new ResourceLimitError('calculator-steps', 'calculator execution exceeds 10000 steps');
      }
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
      if (stack.length > 100) {
        throw new ResourceLimitError('calculator-stack', 'calculator stack exceeds 100 values');
      }
    }
    depth--;
  };
  run(tokens);
};

export const createCalculatorFunction = (data: Uint8Array, inputs: number, outputs: number): ((values: ReadonlyArray<number>) => Array<number>) => {
  const tokens = lex(data);
  return values => {
    if (values.length !== inputs) {
      throw error('input dimension mismatch', 'calculator-dimension');
    }
    const stack: Array<Value> = [...values];
    execute(tokens, stack);
    // ISO 32000-1:2008, 7.10.5.1: the values left on the stack are the outputs, as many as Range gives and all numbers.
    if (stack.length !== outputs) {
      throw error('output dimension mismatch', 'calculator-dimension');
    }
    return stack.map(value => {
      if (typeof value !== 'number') {
        throw error('non-number output', 'calculator-type');
      }
      return value;
    });
  };
};
