import type { PdfDirectObject } from '../object/pdfObject.ts';

import { expect, it } from 'vitest';

import { pdfInteger, pdfName } from '../object/pdfObject.ts';

import { inlineImageKey, inlineImageParameters } from './inlineImageParameters.ts';

const NULL: PdfDirectObject = { kind: 'null' };

// ISO 32000-1:2008, 8.9.7, Table 93.
it.each([
  ['BPC', 'BitsPerComponent'],
  ['CS', 'ColorSpace'],
  ['D', 'Decode'],
  ['DP', 'DecodeParms'],
  ['F', 'Filter'],
  ['H', 'Height'],
  ['IM', 'ImageMask'],
  ['Intent', 'Intent'],
  ['I', 'Interpolate'],
  ['W', 'Width'],
])('names the key %s, and its full name, %s', (abbreviation, name) => {
  expect([inlineImageKey(pdfName(abbreviation).bytes), inlineImageKey(pdfName(name).bytes)]).toStrictEqual([name, name]);
});

it('gives the last value of each key of the table, in either spelling, and none for a null value, another key or an operand without a pair', () => {
  const pairs: ReadonlyArray<readonly [PdfDirectObject, PdfDirectObject]> = [
    [pdfName('W'), pdfInteger(1)],
    [pdfName('Height'), pdfInteger(2)],
    [pdfName('Width'), pdfInteger(3)],
    [pdfName('H'), pdfInteger(4)],
    [pdfName('BPC'), pdfInteger(8)],
    [pdfName('BitsPerComponent'), NULL],
    [pdfName('BitsPerComponents'), pdfInteger(5)],
    [pdfInteger(6), pdfInteger(7)],
  ];
  expect([...inlineImageParameters([...pairs.flat(), pdfName('F')])]).toStrictEqual([
    ['Width', pdfInteger(3)],
    ['Height', pdfInteger(4)],
  ]);
});
