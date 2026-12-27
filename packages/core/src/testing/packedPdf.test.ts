import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { objectText } from '../document/testing/inspectSaved.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';

import { packedPdf } from './packedPdf.ts';

const dictionary = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>): PdfObject =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])));

// A page tree and a number far above it, so the file is short for its highest object number: the members' stream is 301 and the cross-reference stream 302.
const OBJECTS = new Map<number, PdfObject>([
  [
    1,
    dictionary([
      ['Type', pdfName('Catalog')],
      ['Pages', pdfReference(2, 0)],
    ]),
  ],
  [
    2,
    dictionary([
      ['Type', pdfName('Pages')],
      ['Kids', pdfArray([pdfReference(3, 0)])],
      ['Count', pdfInteger(1)],
    ]),
  ],
  [
    3,
    dictionary([
      ['Type', pdfName('Page')],
      ['Parent', pdfReference(2, 0)],
      ['MediaBox', pdfArray([pdfInteger(0), pdfInteger(0), pdfReference(300, 0), pdfInteger(10)])],
    ]),
  ],
  [300, pdfInteger(10)],
]);
const ROOT = [['Root', pdfReference(1, 0)]] as const;

describe('packedPdf', () => {
  // ISO 32000-1:2008, 7.5.8.2: Size includes the cross-reference stream itself.
  it('writes a cross-reference dictionary whose size includes every generated object', () => {
    const { bytes, highest } = packedPdf(OBJECTS, ROOT, { length: 906 });
    const xref = loadDocument(bytes).get(pdfReference(highest, 0));
    expect([highest, objectText(xref)]).toStrictEqual([
      302,
      '<</Type/XRef/Size 303/Root 1 0 R/W[1 2 2]/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 5>>/Length 62>>',
    ]);
  });

  it.each(['Type', 'Size', 'Index', 'W', 'Filter', 'DecodeParms', 'Length', 'Prev'])('refuses a trailer entry %s that would replace its own', key => {
    expect(() => packedPdf(OBJECTS, [...ROOT, [key, pdfInteger(4)]], { length: 1000 })).toThrow(RangeError);
  });

  it('assembles a file whose highest object number is a third of its length', () => {
    const { bytes, highest } = packedPdf(OBJECTS, ROOT, { length: 906 });
    expect([bytes.length, highest]).toStrictEqual([906, 302]);
  });

  it('refuses a file one byte shorter, unless asked for a sparse file, which loadDocument reads', () => {
    expect(() => packedPdf(OBJECTS, ROOT, { length: 905 })).toThrow(RangeError);
    const { bytes } = packedPdf(OBJECTS, ROOT, { length: 905, sparse: 'allow' });
    expect([bytes.length, loadDocument(bytes).get(pdfReference(300, 0))]).toStrictEqual([905, pdfInteger(10)]);
  });

  it('refuses a length shorter than the file without padding', () => {
    expect(() => packedPdf(OBJECTS, ROOT, { length: 100, sparse: 'allow' })).toThrow(RangeError);
  });
});
