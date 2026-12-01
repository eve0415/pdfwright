import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { processedBytesBudget } from '../error/workBudget.ts';
import { mm } from '../length/length.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { deepEqual } from './deepEqual.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from './pdfObject.ts';
import { valueDigest } from './valueDigest.ts';

const digest = (value: PdfObject): number => valueDigest(value, processedBytesBudget(Number.MAX_SAFE_INTEGER));

const parse = (text: string): PdfDirectObject =>
  parseObject(
    new Lexer({ bytes: latin1Bytes(text), base: 0, final: true }, 0, {
      warn: (): void => {
        // Warnings are not under test here.
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      names: new Map(),
    }),
    256,
  );

const stream = (data: string): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(data.length)]]),
  data: latin1Bytes(data),
});

describe('value digests', () => {
  it.each([
    ['key order', '<</A 1/B (x)>>', '<</B (x)/A 1>>'],
    ['an overwritten key', '<</A 2/B 1/A 1>>', '<</B 1/A 1>>'],
    ['a null entry', '<</A 1/B null>>', '<</A 1>>'],
    ['the spelling of a real', '1.0', '1.00'],
    ['white space in a hexadecimal string', '<41>', '<4 1>'],
    ['an escape in a name', '/A', '/#41'],
    ['nested dictionaries in another order', '[<</A [1 2]/B <</C null/D /E>>>>]', '[<</B <</D /E>>/A [1 2]>>]'],
  ])('gives values that differ only in %s equal digests', (_, left, right) => {
    const [first, second] = [parse(left), parse(right)];
    expect([deepEqual(first, second, 'strict'), digest(first) === digest(second)]).toStrictEqual([true, true]);
  });

  it.each([
    ['0 and -0', pdfReal(0), pdfReal(-0)],
    ['an exact length and its nearest double', pdfReal(mm(10)), pdfReal(Number(mm(10).numerator) / Number(mm(10).denominator))],
  ])('gives the equal reals %s equal digests', (_, left, right) => {
    expect([deepEqual(left, right, 'strict'), digest(left) === digest(right)]).toStrictEqual([true, true]);
  });

  it.each([
    ['an integer and a real', parse('1'), parse('1.0')],
    ['a literal and a hexadecimal string', parse('(A)'), parse('<41>')],
    ['a name and an invalid token', parse('/1.2.3'), parse('1.2.3')],
    ['references with other generations', parse('1 0 R'), parse('1 1 R')],
    ['dictionaries that swap their values', parse('<</A 1/B 2>>'), parse('<</A 2/B 1>>')],
    ['arrays in another order', parse('[1 2]'), parse('[2 1]')],
    ['an array and a dictionary', pdfArray([]), pdfDictionary()],
    ['strings of other lengths', pdfString(Uint8Array.of(0)), pdfString(Uint8Array.of(0, 0))],
    ['streams with other data', stream('ab'), stream('ba')],
  ])('gives %s different digests', (_, left, right) => {
    expect([deepEqual(left, right, 'strict'), digest(left) === digest(right)]).toStrictEqual([false, false]);
  });

  it('charges the meter the bytes of stream data and nothing else', () => {
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    valueDigest(parse('<</A (string) /B [/Name 1 2.5]>>'), meter);
    const afterDirect = meter.used;
    valueDigest(stream('0123456789'), meter);
    expect([afterDirect, meter.used]).toStrictEqual([0, 10]);
  });
});

describe('properties', () => {
  // Values drawn from two choices per kind, so that two independent draws are often equal or differ in one place.
  const { value } = fc.letrec<{ value: PdfDirectObject; array: PdfDirectObject; dictionaryValue: PdfDirectObject }>(tie => ({
    value: fc.oneof(
      { depthSize: 'small' },
      fc.constantFrom<PdfDirectObject>(
        { kind: 'null' },
        { kind: 'boolean', value: false },
        pdfInteger(1),
        pdfInteger(2),
        pdfReal(1),
        pdfReal(-0),
        pdfReal(0),
        pdfName('A'),
        pdfName('B'),
        pdfString(Uint8Array.of(1)),
        pdfString(Uint8Array.of(1), 'hex'),
        pdfReference(1, 0),
        pdfReference(2, 0),
        { kind: 'invalid', bytes: Uint8Array.of(0x41), reason: 'malformed-number' },
      ),
      tie('array'),
      tie('dictionaryValue'),
    ),
    array: fc.array(tie('value'), { maxLength: 2 }).map(items => pdfArray(items)),
    dictionaryValue: fc
      .array(fc.tuple(fc.constantFrom('A', 'B', 'C'), tie('value')), { maxLength: 3 })
      .map(entries => pdfDictionary(new PdfDictionaryEntries(entries.map(([key, item]) => [pdfName(key).bytes, item])))),
  }));

  it('gives values that deepEqual finds equal equal digests', () => {
    fc.assert(
      fc.property(value, value, (left, right) => {
        expect(deepEqual(left, right, 'strict') && digest(left) !== digest(right)).toBe(false);
      }),
    );
  });
});
