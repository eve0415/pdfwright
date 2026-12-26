import type { ContentOperand } from '../parse/contentOperations.ts';
import type { OperandStorage } from './operands.ts';

import { describe, expect, it } from 'vitest';

import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { checkOperands } from './operands.ts';

const integer = (value: number): ContentOperand => ({ kind: 'integer', value });
const real = (value: number): ContentOperand => ({ kind: 'real', value });
const name = (text: string): ContentOperand => ({ kind: 'name', bytes: latin1Bytes(text) });
const string = (text: string): ContentOperand => ({ kind: 'string', bytes: latin1Bytes(text), encoding: 'literal' });
const stray = (text: string): ContentOperand => ({ kind: 'stray-delimiter', bytes: latin1Bytes(text) });
const TRUE: ContentOperand = { kind: 'boolean', value: true };
const EMPTY_DICTIONARY: ContentOperand = { kind: 'dictionary', entries: new PdfDictionaryEntries() };

describe('operand checking', () => {
  it('reuses the result and borrows the operands when the operator takes all of them', () => {
    const storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };
    const first = checkOperands('rg', [integer(3), real(0.25), integer(0), integer(1)], storage);
    expect(first).toBe(storage);
    expect(first).toStrictEqual({ kind: 'known', values: [real(0.25), integer(0), integer(1)], surplus: 1 });
    const operands = [integer(4)];
    const second = checkOperands('w', operands, storage);
    expect(second).toBe(storage);
    expect(storage.values).toBe(operands);
    expect(second).toStrictEqual({ kind: 'known', values: [integer(4)], surplus: 0 });
  });

  it('takes the last operands an operator needs and counts the ones before them', () => {
    // ISO 32000-1:2008, Annex A, Table A.1: cm takes six numbers; the 5 and 4 before them are not its operands.
    expect(checkOperands('cm', [integer(4), integer(5), ...[1, 0, 0, 1, 10, 20].map(value => integer(value))])).toStrictEqual({
      kind: 'known',
      values: [1, 0, 0, 1, 10, 20].map(value => integer(value)),
      surplus: 2,
    });
  });

  it.each([
    ['/F1 10 Tf', 'known', 'Tf', [name('F1'), integer(10)]],
    ['(x) 10 Tf', 'bad', 'Tf', [string('x'), integer(10)]],
    ['0.5 1 1 rg', 'known', 'rg', [real(0.5), integer(1), integer(1)]],
    ['/A 1 1 rg', 'bad', 'rg', [name('A'), integer(1), integer(1)]],
    ['true w', 'bad', 'w', [TRUE]],
    ['/Im1 Do', 'known', 'Do', [name('Im1')]],
    ['1 Do', 'bad', 'Do', [integer(1)]],
    ['/P <<>> BDC', 'known', 'BDC', [name('P'), EMPTY_DICTIONARY]],
    ['/P /MC0 BDC', 'known', 'BDC', [name('P'), name('MC0')]],
    ['/P (x) BDC', 'bad', 'BDC', [name('P'), string('x')]],
    ['0 0 10 re', 'bad', 're', [integer(0), integer(0), integer(10)]],
  ] as const)('reads the operands of %s as %s', (_, kind, operator, operands) => {
    expect(checkOperands(operator, operands)).toStrictEqual(kind === 'known' ? { kind, values: operands, surplus: 0 } : { kind });
  });

  it.each([
    ['inside the operands taken', 'w', [integer(0), stray(']')], { kind: 'bad' }],
    ['before the operands taken', 'w', [stray(']'), integer(0)], { kind: 'known', values: [integer(0)], surplus: 1 }],
    ['anywhere in the operands of an operator with a variable count', 'sc', [stray(']'), real(0.5)], { kind: 'bad' }],
  ] as const)('reads a stray delimiter %s', (_, operator, operands, expected) => {
    expect(checkOperands(operator, operands)).toStrictEqual(expected);
  });

  it('gives an operator with a variable count all its operands, and an operator it does not know none', () => {
    expect([checkOperands('scn', [real(0.5), name('P')]), checkOperands('foo', [integer(1)])]).toStrictEqual([
      { kind: 'known', values: [real(0.5), name('P')], surplus: 0 },
      { kind: 'unknown' },
    ]);
  });
});
