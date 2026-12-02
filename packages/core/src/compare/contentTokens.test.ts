import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';

import { canonical } from './contentTokens.ts';

const key = pdfName('K').bytes;

describe('canonical operands', () => {
  it.each([
    { kind: 'array', wrap: (value: PdfDirectObject) => pdfArray([value]), open: '[', close: ']' },
    { kind: 'dictionary', wrap: (value: PdfDirectObject) => pdfDictionary(new PdfDictionaryEntries([[key, value]])), open: '<</4b ', close: '>>' },
  ])('writes 100,000 nested $kind operands', ({ wrap, open, close }) => {
    const depth = 100_000;
    let first: PdfDirectObject = pdfInteger(7);
    let second: PdfDirectObject = pdfName('Z');
    for (let level = 0; level < depth; level++) {
      first = wrap(first);
      second = wrap(second);
    }
    expect([canonical(first), canonical(second)]).toStrictEqual([
      `${open.repeat(depth)}n7${close.repeat(depth)}`,
      `${open.repeat(depth)}/5a${close.repeat(depth)}`,
    ]);
  });

  it.each(['array', 'dictionary'])('refuses a cyclic %s operand', kind => {
    const array = pdfArray([]);
    array.items.push(pdfArray(array.items));
    const dictionary = pdfDictionary();
    dictionary.entries.set(key, pdfDictionary(dictionary.entries));
    const write = () => canonical(kind === 'array' ? array : dictionary);
    expect(write).toThrow(InvalidArgumentError);
    expect(write).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
  });

  it('keeps array item order on both sides of the stack switch', () => {
    const operand = pdfArray([pdfInteger(7), pdfName('Z'), pdfInteger(19)]);
    let value: PdfDirectObject = operand;
    const results: Array<string> = [];
    for (let level = 1; level <= 256; level++) {
      value = pdfArray([value]);
      if (level >= 255) {
        results.push(canonical(value));
      }
    }
    expect(results).toStrictEqual([255, 256].map(depth => `${'['.repeat(depth)}[n7 /5a n19]${']'.repeat(depth)}`));
  });

  it('sorts deep dictionary keys regardless of insertion order', () => {
    const a = pdfName('A').bytes;
    const ab = pdfName('AB').bytes;
    const first = pdfDictionary(
      new PdfDictionaryEntries([
        [ab, pdfInteger(19)],
        [a, pdfInteger(7)],
      ]),
    );
    const second = pdfDictionary(
      new PdfDictionaryEntries([
        [a, pdfInteger(7)],
        [ab, pdfInteger(19)],
      ]),
    );
    const text = `${'['.repeat(257)}<</41 n7 /4142 n19>>${']'.repeat(257)}`;
    expect([canonical(nest(first)), canonical(nest(second))]).toStrictEqual([text, text]);
  });

  it('writes a deep shared container at both of its parents', () => {
    const shared = pdfArray([pdfInteger(7), pdfName('Z')]);
    const value = pdfArray([pdfArray([shared, pdfInteger(1)]), pdfArray([pdfInteger(2), shared])]);
    expect(canonical(nest(value))).toBe(`${'['.repeat(257)}[[[n7 /5a] n1] [n2 [n7 /5a]]]${']'.repeat(257)}`);
  });

  it('uses its own stack when started past the recursion depth', () => {
    let value: PdfDirectObject = pdfInteger(7);
    const pairs = 10_000;
    for (let level = 0; level < pairs; level++) {
      value = pdfArray([pdfDictionary(new PdfDictionaryEntries([[key, value]])), pdfInteger(19)]);
    }
    const text = `${'[<</4b '.repeat(pairs)}n7${'>> n19]'.repeat(pairs)}`;
    expect([canonical(value, 256), canonical(value, 257)]).toStrictEqual([text, text]);
  });
});

const nest = (leaf: PdfDirectObject): PdfDirectObject => {
  let value = leaf;
  for (let level = 0; level < 257; level++) {
    value = pdfArray([value]);
  }
  return value;
};
