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
});
