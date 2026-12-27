import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { functionText } from './functionText.ts';

const exponential = (end: number): PdfDirectObject =>
  pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('FunctionType').bytes, pdfInteger(2)],
      [pdfName('C1').bytes, pdfArray([pdfReal(end)])],
    ]),
  );

describe('functionText', () => {
  it('is the text of a function dictionary, an array of functions or a reference', () => {
    const values = [exponential(0.5), pdfArray([exponential(0.25), pdfReference(6, 0)]), pdfReference(6, 1)];
    expect(values.map(value => inOperation(() => functionText(value)).replaceAll(/\s+/gu, ' '))).toStrictEqual([
      '<</FunctionType 2/C1[0.5]>>',
      '[<</FunctionType 2/C1[0.25]>> 6 0 R]',
      '6 1 R',
    ]);
  });

  it('tells apart functions whose numbers differ past the tenth fractional digit', () => {
    const [left, right] = [0.5, 0.5000000000001].map(end => inOperation(() => functionText(exponential(end))));
    expect(left).not.toBe(right);
  });

  it('charges each byte of the text', () => {
    const [text, used] = inOperation(() => [functionText(exponential(0.5)), currentMeter().used] as const);
    expect(used).toBe(text.length);
  });
});
