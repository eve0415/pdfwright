import type { BoxName, EffectiveBox, PlacementBoxes } from './loadedPage.ts';
import type { PageGeometry } from './pageGeometry.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { withDocumentOperation } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { pageGeometry, readPageGeometry } from './pageGeometry.ts';

type Rect = EffectiveBox['rect'];

const MEDIA: Rect = [0, 0, 140, 100];
const boxOf = (rect: Rect): EffectiveBox => ({ rect, explicit: true });
const boxes = (box: Rect, extra: { readonly rotate?: number; readonly userUnit?: number; readonly mediaBox?: Rect } = {}): PlacementBoxes => ({
  box: boxOf(box),
  mediaBox: boxOf(extra.mediaBox ?? MEDIA),
  rotate: extra.rotate ?? 0,
  userUnit: extra.userUnit ?? 1,
});

describe('pageGeometry', () => {
  it.each([
    [0, 0, [2.5, 0, 0, 2.5, -25, -42.5], [200, 105]],
    [90, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
    [180, 180, [-2.5, 0, 0, -2.5, 225, 147.5], [200, 105]],
    [270, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
    [-90, 270, [0, 2.5, -2.5, 0, 147.5, -25], [105, 200]],
    [-270, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
    [360, 0, [2.5, 0, 0, 2.5, -25, -42.5], [200, 105]],
    [450, 90, [0, -2.5, 2.5, 0, -42.5, 225], [105, 200]],
  ] as const)('maps an offset box with a unit of 2.5 and Rotate %s to Rotate %s', (rotate, normalized, matrix, size) => {
    expect(pageGeometry(boxes([10, 17, 90, 59], { rotate, userUnit: 2.5 }), 'CropBox')).toStrictEqual({
      bbox: [10, 17, 90, 59],
      rotate: normalized,
      userUnit: 2.5,
      width: size[0],
      height: size[1],
      matrix,
    } satisfies PageGeometry);
  });

  it('scales the size and the matrix by a UserUnit of 2 and by nothing at 1', () => {
    expect(pageGeometry(boxes([10, 17, 90, 59], { userUnit: 2 }), 'CropBox')).toStrictEqual({
      bbox: [10, 17, 90, 59],
      rotate: 0,
      userUnit: 2,
      width: 160,
      height: 84,
      matrix: [2, 0, 0, 2, -20, -34],
    } satisfies PageGeometry);
    expect(pageGeometry(boxes([10, 17, 90, 59]), 'CropBox')).toStrictEqual({
      bbox: [10, 17, 90, 59],
      rotate: 0,
      userUnit: 1,
      width: 80,
      height: 42,
      matrix: [1, 0, 0, 1, -10, -17],
    } satisfies PageGeometry);
  });

  it.each([
    [0, [1, 0, 0, 1, 0, 0]],
    [90, [0, -1, 1, 0, 0, 80]],
    [180, [-1, 0, 0, -1, 80, 42]],
    [270, [0, 1, -1, 0, 42, 0]],
  ] as const)('writes no negative zero into the matrix of a box at the origin turned %s', (rotate, matrix) => {
    expect(pageGeometry(boxes([0, 0, 80, 42], { rotate, userUnit: 1 }), 'CropBox').matrix).toStrictEqual(matrix);
  });

  it.each([
    ['inside the MediaBox', [10, 17, 90, 59], [10, 17, 90, 59]],
    ['past the left and bottom edges', [-5, -6, 90, 59], [0, 0, 90, 59]],
    ['past the right and top edges', [10, 17, 150, 120], [10, 17, 140, 100]],
    ['past all four edges', [-5, -6, 150, 120], [0, 0, 140, 100]],
    ['past one edge only', [10, 17, 90, 120], [10, 17, 90, 100]],
  ] as const)('intersects a box %s with the MediaBox', (_, box, bbox) => {
    const geometry = pageGeometry(boxes(box), 'TrimBox');
    expect([geometry.bbox, geometry.width, geometry.height]).toStrictEqual([bbox, bbox[2] - bbox[0], bbox[3] - bbox[1]]);
    expect(geometry.matrix).toStrictEqual([1, 0, 0, 1, bbox[0] === 0 ? 0 : -bbox[0], bbox[1] === 0 ? 0 : -bbox[1]]);
  });

  it('intersects with a MediaBox that does not start at the origin', () => {
    const geometry = pageGeometry(boxes([0, 0, 200, 200], { mediaBox: [20, 30, 120, 90] }), 'CropBox');
    expect([geometry.bbox, geometry.width, geometry.height]).toStrictEqual([[20, 30, 120, 90], 100, 60]);
  });

  describe('a box with little area', () => {
    it.each([
      ['no width', [10, 17, 10, 59]],
      ['no height', [10, 17, 90, 17]],
      ['a negative width', [90, 17, 10, 59]],
      ['a negative height', [10, 59, 90, 17]],
      ['edges that only meet the MediaBox on the right', [140, 0, 200, 100]],
      ['edges that only meet the MediaBox at the top', [0, 100, 140, 150]],
      ['edges that only meet the MediaBox on the left', [-60, 0, 0, 100]],
      ['edges that only meet the MediaBox at the bottom', [0, -50, 140, 0]],
      ['no overlap with the MediaBox', [150, 1, 200, 90]],
    ] as const)('refuses a box with %s', (_, box) => {
      const refuse = (): PageGeometry => pageGeometry(boxes(box), 'BleedBox');
      expect(refuse).toThrow(ValidationError);
      expect(refuse).toThrow(expect.objectContaining({ reason: 'page-box-empty' }));
      expect(refuse).toThrow(/BleedBox/u);
    });

    it.each([
      ['width', [10, 17, 10.5, 59], [10, 17, 10.5, 59], 0.5, 42],
      ['height', [10, 17, 90, 17.5], [10, 17, 90, 17.5], 80, 0.5],
      ['width at the right edge', [139.5, 0, 200, 100], [139.5, 0, 140, 100], 0.5, 100],
      ['height at the top edge', [0, 99.5, 140, 150], [0, 99.5, 140, 100], 140, 0.5],
      ['width at the left edge', [-60, 0, 0.5, 100], [0, 0, 0.5, 100], 0.5, 100],
      ['height at the bottom edge', [0, -50, 140, 0.5], [0, 0, 140, 0.5], 140, 0.5],
    ] as const)('accepts a box with a sliver of %s', (_, box, bbox, width, height) => {
      const geometry = pageGeometry(boxes(box), 'CropBox');
      expect([geometry.bbox, geometry.width, geometry.height]).toStrictEqual([bbox, width, height]);
    });
  });

  describe('Rotate', () => {
    it.each([1, 45, 46, 89, 91, 90.5, 180.25, -45, 360.5, Number.NaN, Infinity])('refuses Rotate %s', rotate => {
      const refuse = (): PageGeometry => pageGeometry(boxes([10, 17, 90, 59], { rotate }), 'CropBox');
      expect(refuse).toThrow(ParseError);
      expect(refuse).toThrow(expect.objectContaining({ offset: 0 }));
      expect(refuse).toThrow(/Rotate/u);
    });
  });

  describe('UserUnit', () => {
    it.each([0, -1, -0.5, Number.NaN, Infinity, Number.MAX_VALUE])('refuses a UserUnit of %s', userUnit => {
      const refuse = (): PageGeometry => pageGeometry(boxes([10, 17, 90, 59], { userUnit }), 'CropBox');
      expect(refuse).toThrow(ParseError);
      expect(refuse).toThrow(expect.objectContaining({ offset: 0 }));
      expect(refuse).toThrow(/UserUnit/u);
    });

    it('accepts a UserUnit below 1', () => {
      const geometry = pageGeometry(boxes([10, 17, 90, 59], { userUnit: 0.25 }), 'CropBox');
      expect([geometry.width, geometry.height]).toStrictEqual([20, 10.5]);
    });
  });

  it('refuses an empty box before it looks at Rotate', () => {
    expect(() => pageGeometry(boxes([10, 17, 10, 59], { rotate: 46, userUnit: 0 }), 'CropBox')).toThrow(ValidationError);
  });
});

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

const read = (bytes: Uint8Array, box: BoxName, pageIndex = 0): PageGeometry => {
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
    } satisfies PageGeometry);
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
