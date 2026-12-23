import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { mm } from '../length/length.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { deepEqual } from './deepEqual.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from './pdfObject.ts';
import { valueDigest } from './valueDigest.ts';

const digest = (value: PdfObject): number => valueDigest(value);

const parse = (text: string): PdfDirectObject =>
  parseObject(
    new Lexer({ bytes: latin1Bytes(text), base: 0, final: true }, 0, {
      warn: (): void => {
        // Warnings are not under test here.
      },
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    }),
    256,
  );

// A stream whose dictionary is the same whatever its data.
const stream = (data: string): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfName('FlateDecode')]]),
  data: latin1Bytes(data),
});

const sharedArrayChain = (leaf: number): PdfDirectObject => {
  const shared = pdfArray([pdfInteger(leaf), pdfInteger(3)]);
  let value: PdfDirectObject = pdfArray([pdfArray([shared, pdfInteger(1)]), pdfArray([pdfInteger(2), shared])]);
  for (let level = 0; level < 257; level++) {
    value = pdfArray([value]);
  }
  return value;
};

describe('value digests', () => {
  it.each([
    { kind: 'array', wrap: (value: PdfDirectObject) => pdfArray([value]), expected: [139_833_339, 153_387_905] },
    {
      kind: 'dictionary',
      wrap: (value: PdfDirectObject) => pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, value]])),
      expected: [1_407_776_486, 927_185_154],
    },
  ])('digests 100,000 nested $kind values', ({ wrap, expected }) => {
    let first: PdfDirectObject = pdfInteger(7);
    let second: PdfDirectObject = pdfInteger(19);
    for (let level = 0; level < 100_000; level++) {
      first = wrap(first);
      second = wrap(second);
    }
    expect([digest(first), digest(second)]).toStrictEqual(expected);
  });

  it.each(['array', 'dictionary'])('refuses a cyclic %s digest', kind => {
    const array = pdfArray([]);
    array.items.push(pdfArray(array.items));
    const dictionary = pdfDictionary();
    dictionary.entries.set(pdfName('K').bytes, pdfDictionary(dictionary.entries));
    const hash = () => digest(kind === 'array' ? array : dictionary);
    expect(hash).toThrow(InvalidArgumentError);
    expect(hash).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
  });

  it('digests mixed chains with either container kind at the stack switch', () => {
    const key = pdfName('K').bytes;
    const chain = (leaf: number, parity: number): PdfDirectObject => {
      let value: PdfDirectObject = pdfInteger(leaf);
      for (let level = 19_999; level >= 0; level--) {
        value = (level + parity) % 2 === 0 ? pdfArray([value, pdfInteger(3)]) : pdfDictionary(new PdfDictionaryEntries([[key, value]]));
      }
      return value;
    };
    expect([digest(chain(7, 0)), digest(chain(7, 1)), digest(chain(19, 0)), digest(chain(19, 1))]).toStrictEqual([
      4_152_038_134, 36_712_958, 3_188_834_478, 1_613_429_206,
    ]);
  });

  it('digests a deep shared container at both of its parents', () => {
    expect([digest(sharedArrayChain(7)), digest(sharedArrayChain(19))]).toStrictEqual([3_352_336_424, 72_416_279]);
  });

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
    ['streams with data of other lengths', stream('ab'), stream('abc')],
  ])('gives %s different digests', (_, left, right) => {
    expect([deepEqual(left, right, 'strict'), digest(left) === digest(right)]).toStrictEqual([false, false]);
  });

  it('gives streams whose data differs only in its bytes equal digests, leaving their data to be compared', () => {
    expect([deepEqual(stream('ab'), stream('ba'), 'strict'), digest(stream('ab')) === digest(stream('ba'))]).toStrictEqual([false, true]);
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

  it('gives values that deepEqual finds equal equal digests', async () => {
    await fc.assert(
      fc.property(value, value, (left, right) => {
        expect(deepEqual(left, right, 'strict') && digest(left) !== digest(right)).toBe(false);
      }),
    );
  });
});
