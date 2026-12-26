import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ContentOperand } from '../parse/contentOperations.ts';

import { numberOf } from '../object/objectValues.ts';

/** What one operand of an operator must be. */
type OperandKind = 'number' | 'name' | 'string' | 'array' | 'properties';

const N = 'number';

// ISO 32000-1:2008, Annex A, Table A.1 gives every operator and its operands; the operators with a variable operand count (SC, SCN, sc, scn) are checked where they are executed.
const SIGNATURES: ReadonlyMap<string, ReadonlyArray<OperandKind>> = new Map<string, ReadonlyArray<OperandKind>>([
  ['b', []],
  ['B', []],
  ['b*', []],
  ['B*', []],
  ['BDC', ['name', 'properties']],
  ['BMC', ['name']],
  ['BT', []],
  ['BX', []],
  ['c', [N, N, N, N, N, N]],
  ['cm', [N, N, N, N, N, N]],
  ['CS', ['name']],
  ['cs', ['name']],
  ['d', ['array', N]],
  ['d0', [N, N]],
  ['d1', [N, N, N, N, N, N]],
  ['Do', ['name']],
  ['DP', ['name', 'properties']],
  ['EMC', []],
  ['ET', []],
  ['EX', []],
  ['f', []],
  ['F', []],
  ['f*', []],
  ['G', [N]],
  ['g', [N]],
  ['gs', ['name']],
  ['h', []],
  ['i', [N]],
  ['j', [N]],
  ['J', [N]],
  ['K', [N, N, N, N]],
  ['k', [N, N, N, N]],
  ['l', [N, N]],
  ['m', [N, N]],
  ['M', [N]],
  ['MP', ['name']],
  ['n', []],
  ['q', []],
  ['Q', []],
  ['re', [N, N, N, N]],
  ['RG', [N, N, N]],
  ['rg', [N, N, N]],
  ['ri', ['name']],
  ['s', []],
  ['S', []],
  ['sh', ['name']],
  ['T*', []],
  ['Tc', [N]],
  ['Td', [N, N]],
  ['TD', [N, N]],
  ['Tf', ['name', N]],
  ['Tj', ['string']],
  ['TJ', ['array']],
  ['TL', [N]],
  ['Tm', [N, N, N, N, N, N]],
  ['Tr', [N]],
  ['Ts', [N]],
  ['Tw', [N]],
  ['Tz', [N]],
  ['v', [N, N, N, N]],
  ['w', [N]],
  ['W', []],
  ['W*', []],
  ['y', [N, N, N, N]],
  ["'", ['string']],
  ['"', [N, N, 'string']],
]);

const VARIABLE = new Set(['SC', 'SCN', 'sc', 'scn', 'BI']);

const matches = (operand: PdfDirectObject, kind: OperandKind): boolean => {
  if (kind === 'number') {
    return numberOf(operand) !== undefined;
  }
  if (kind === 'properties') {
    return operand.kind === 'name' || operand.kind === 'dictionary';
  }
  return operand.kind === kind;
};

/** The operands an operator takes, and how many operands before them it leaves unused. */
export type Operands =
  | { readonly kind: 'known'; readonly values: ReadonlyArray<PdfDirectObject>; readonly surplus: number }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'bad' };

/** Storage for callers that use the checked operands only until their next check. */
export interface OperandStorage {
  readonly kind: 'known';
  values: ReadonlyArray<PdfDirectObject>;
  surplus: number;
}

const UNKNOWN: Operands = { kind: 'unknown' };
const BAD: Operands = { kind: 'bad' };

const matchesSignature = (
  operands: ReadonlyArray<ContentOperand>,
  signature: ReadonlyArray<OperandKind> | undefined,
): operands is ReadonlyArray<PdfDirectObject> => {
  for (let index = 0; index < operands.length; index++) {
    const operand = operands[index];
    const kind = signature?.[index];
    if (operand === undefined || operand.kind === 'stray-delimiter' || (kind !== undefined && !matches(operand, kind))) {
      return false;
    }
  }
  return true;
};

/**
 * Checks an operation's operands against the operator's signature: the last operands before the operator are the ones it takes, as the Type 3 procedure reader also reads them, and too few or a value of the wrong type is bad.
 * Operators with a variable number of operands come back with all of them.
 */
export const checkOperands = (operator: string, operands: ReadonlyArray<ContentOperand>, storage?: OperandStorage): Operands => {
  const signature = SIGNATURES.get(operator);
  if (signature === undefined) {
    if (!VARIABLE.has(operator)) {
      return UNKNOWN;
    }
  } else if (operands.length < signature.length) {
    return BAD;
  }
  const surplus = signature === undefined ? 0 : operands.length - signature.length;
  const values = surplus === 0 ? operands : operands.slice(surplus);
  if (!matchesSignature(values, signature)) {
    return BAD;
  }
  if (storage === undefined) {
    return { kind: 'known', values: surplus === 0 ? values.slice() : values, surplus };
  }
  const result = storage;
  result.values = values;
  result.surplus = surplus;
  return result;
};

/**
 * Whether a number is one of the text rendering modes, the integers 0 to 7 (ISO 32000-1:2008, 9.3.6, Table 106); a Tr with any other number leaves the mode in force.
 * A real of such a value, as in 3.0, is read as that mode, as Ghostscript 10.05.1 and MuPDF 1.25.1 read it; Ghostscript keeps the mode in force at any other number, which the others read in different ways.
 */
export const isTextRenderingMode = (value: number): boolean => Number.isInteger(value) && value >= 0 && value <= 7;

/** The text-showing operators of ISO 32000-1:2008, 9.4.3, Table 109. */
export const TEXT_SHOWING: ReadonlySet<string> = new Set(['Tj', 'TJ', "'", '"']);

/** ISO 32000-1:2008, 9.3.6, Table 106: text rendering modes 0, 2, 4 and 6 fill glyphs. */
export const FILLING_MODES: ReadonlySet<number> = new Set([0, 2, 4, 6]);

/** Table 106: text rendering modes 1, 2, 5 and 6 stroke glyphs; 3 and 7 paint nothing. */
export const STROKING_MODES: ReadonlySet<number> = new Set([1, 2, 5, 6]);
