import type { BoxName } from '../document/loadedPage.ts';
import type { PagePlacement } from '../document/pageGeometry.ts';

import { describe, expect, it } from 'vitest';

import { withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { readPageGeometry } from './readPageGeometry.ts';

const makePdf = (page = '', tree = ''): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]${tree}>>` },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const read = (bytes: Uint8Array, box: BoxName, pageIndex = 0): PagePlacement => {
  const document = loadDocument(bytes);
  return withDocumentOperation(document, () => readPageGeometry(document, pageIndex, box));
};

describe('readPageGeometry', () => {
  it.each([
    [0, 0, [2.5, 0, 0, 2.5, -25, -42.5], [200, 105]],
    [90, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
    [180, 180, [-2.5, 0, 0, -2.5, 225, 147.5], [200, 105]],
    [270, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
    [-90, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
  ] as const)('reads a CropBox, the UserUnit of the page and Rotate %s inherited from the page tree', (rotate, normalized, matrix, size) => {
    expect(read(makePdf('/UserUnit 2.5', `/CropBox[10 17 90 59]/Rotate ${String(rotate)}`), 'CropBox')).toStrictEqual({
      bbox: [10, 17, 90, 59],
      rotate: normalized,
      userUnit: 2.5,
      width: size[0],
      height: size[1],
      matrix,
    } satisfies PagePlacement);
  });

  it.each([
    ['MediaBox', [0, 0, 140, 100]],
    ['CropBox', [0, 9, 100, 88]],
    ['BleedBox', [3, 7, 109, 90]],
    ['TrimBox', [10, 15, 91, 76]],
    ['ArtBox', [11, 19, 81, 69]],
  ] as const)('reads the effective %s clipped to the MediaBox', (box, bbox) => {
    const bytes = makePdf('/CropBox[-5 9 100 88]/BleedBox[3 7 109 90]/TrimBox[10 15 91 76]/ArtBox[11 19 81 69]');
    expect(read(bytes, box).bbox).toStrictEqual(bbox);
  });

  it('defaults a TrimBox the page does not set to its CropBox and the CropBox to the MediaBox', () => {
    expect(read(makePdf('/CropBox[5 6 70 80]'), 'TrimBox').bbox).toStrictEqual([5, 6, 70, 80]);
    expect(read(makePdf(), 'CropBox').bbox).toStrictEqual([0, 0, 140, 100]);
  });

  it('does not read a malformed box it does not use', () => {
    expect(read(makePdf('/CropBox[10 17 90 59]/ArtBox[1 2]'), 'CropBox').bbox).toStrictEqual([10, 17, 90, 59]);
    expect(() => read(makePdf('/CropBox[10 17 90 59]/ArtBox[1 2]'), 'ArtBox')).toThrow(ParseError);
  });

  it('refuses a box with no area inside the MediaBox', () => {
    expect(() => read(makePdf('/CropBox[150 1 200 90]'), 'CropBox')).toThrow(ValidationError);
    expect(() => read(makePdf('/CropBox[150 1 200 90]'), 'CropBox')).toThrow(expect.objectContaining({ reason: 'page-box-empty' }));
  });

  it('refuses a Rotate that is not a multiple of 90 and a UserUnit that is not positive', () => {
    expect(() => read(makePdf('/Rotate 46'), 'CropBox')).toThrow(ParseError);
    expect(() => read(makePdf('/Rotate 46'), 'CropBox')).toThrow(/Rotate/u);
    expect(() => read(makePdf('/UserUnit 0'), 'CropBox')).toThrow(ParseError);
    expect(() => read(makePdf('/UserUnit 0'), 'CropBox')).toThrow(/UserUnit/u);
  });

  it.each([-1, 1, 0.5, Number.NaN, Infinity])('refuses page index %s of a one page document', pageIndex => {
    expect(() => read(makePdf(), 'CropBox', pageIndex)).toThrow(InvalidArgumentError);
  });
});
