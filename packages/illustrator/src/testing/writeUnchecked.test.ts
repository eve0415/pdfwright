import type { IllustratorDocument, Item, PathItem, Stroke, Subpath } from '../model/illustratorDocument.ts';

import { UnsupportedFeatureError, ValidationError, loadDocument, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { normalizeModel } from './normalizeModel.ts';
import { readIllustratorPdf } from './readIllustratorPdf.ts';
import { writeUnchecked } from './writeUnchecked.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });
const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
// A closed triangle whose apex joins at 90° and whose base corners join at 45°.
const outline: Subpath = {
  start: [10, 10],
  segments: [
    { kind: 'line', to: [60, 60] },
    { kind: 'line', to: [110, 10] },
  ],
};
const triangle: PathItem['geometry'] = { subpaths: [outline] };
const board = (items: ReadonlyArray<Item>): IllustratorDocument => ({
  artboards: [{ width: 120, height: 100 }],
  layers: [{ name: 'Art', items }],
  lastModified: date,
});
const styled = (style: Partial<Stroke>): IllustratorDocument => board([{ kind: 'path', geometry: triangle, stroke: { paint: black, width: 10, ...style } }]);
// The page's ArtBox and the native header's two bounding boxes of the triangle stroked with round joins and projecting caps.
const boxes = (style: Partial<Stroke>) => {
  const bytes = writeUnchecked(styled({ join: 'round', cap: 'projecting', ...style }));
  const { header } = readIllustratorPdf(bytes);
  return { art: loadDocument(bytes).page(0).boxes().ArtBox.rect, bounding: header.get('%%BoundingBox'), hiRes: header.get('%%HiResBoundingBox') };
};
const writeTinyDash = (): void => {
  writeUnchecked(styled({ dash: { array: [0.004, 0.005], phase: 0 } }), { fractionDigits: 2 });
};
const writeRoundCaps = (): void => {
  writeIllustratorPdf(styled({ cap: 'round' }));
};
const openTriangle: PathItem['geometry'] = { subpaths: [{ ...outline, closed: false }] };
const writeOpenPublicly = (): void => {
  writeIllustratorPdf(board([{ kind: 'path', geometry: openTriangle, stroke: { paint: black, width: 1 } }]));
};

describe('writing stroke styles and open subpaths behind the refusals', () => {
  it('writes the bytes writeIllustratorPdf writes for a document at the default style', () => {
    const document = styled({});
    expect(writeUnchecked(document)).toStrictEqual(writeIllustratorPdf(document));
  });

  // Each row differs from every other in the value it reads back; a dash of three lengths with a phase reads back wrong if its lengths or its phase are misplaced.
  it.each([
    { case: 'butt caps', style: { cap: 'butt', dash: { array: [4, 2], phase: 0 } } },
    { case: 'round caps', style: { cap: 'round', dash: { array: [4, 2], phase: 0 } } },
    { case: 'projecting caps', style: { cap: 'projecting', dash: { array: [4, 2], phase: 0 } } },
    { case: 'round joins', style: { join: 'round' } },
    { case: 'bevel joins', style: { join: 'bevel' } },
    { case: 'a miter limit of 1', style: { miterLimit: 1 } },
    { case: 'a miter limit of 2.5', style: { miterLimit: 2.5 } },
    { case: 'a dash with a phase', style: { dash: { array: [3, 2, 1], phase: 1.5 } } },
    { case: 'a dash of exact lengths', style: { dash: { array: [{ numerator: 1n, denominator: 3n }, 2], phase: { numerator: 1n, denominator: 8n } } } },
    { case: 'every style', style: { cap: 'projecting', join: 'round', miterLimit: 4, dash: { array: [5, 1], phase: 2 } } },
  ] as const satisfies Array<{ case: string; style: Partial<Stroke> }>)('reads back $case', ({ style }) => {
    const document = styled(style);
    expect(readIllustratorPdf(writeUnchecked(document)).document).toStrictEqual(normalizeModel(document));
  });

  it('reads back a compound path whose members share one style', () => {
    const document = board([
      {
        kind: 'path',
        geometry: {
          subpaths: [
            ...triangle.subpaths,
            {
              start: [50, 20],
              segments: [
                { kind: 'line', to: [70, 20] },
                { kind: 'line', to: [60, 30] },
              ],
            },
          ],
        },
        stroke: { paint: black, width: 2, cap: 'round', join: 'bevel', miterLimit: 3, dash: { array: [5, 1], phase: 2 } },
      },
    ]);
    expect(readIllustratorPdf(writeUnchecked(document)).document).toStrictEqual(normalizeModel(document));
  });

  // A dash with projecting caps reaches 5√2 from the path where a dash ends, beyond the 5 that the same stroke without a dash reaches (ISO 32000-1:2008, 8.4.3.3), so the ArtBox and the native header's boxes widen with it.
  it('widens the ArtBox and the native header boxes for projecting caps on a dash', () => {
    expect(boxes({})).toStrictEqual({ art: [5, 5, 115, 65], bounding: '5 5 115 65', hiRes: '5 5 115 65' });
    expect(boxes({ dash: { array: [3, 3], phase: 0 } })).toStrictEqual({
      art: [2.92893, 2.92893, 117.07107, 67.07107],
      bounding: '2 2 118 68',
      hiRes: '2.9289321881 2.9289321881 117.0710678119 67.0710678119',
    });
  });

  it('refuses a dash whose lengths all round to 0 at the page precision before writing', () => {
    expect(writeTinyDash).toThrow(ValidationError);
    expect(writeTinyDash).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
    expect(() => writeUnchecked(styled({ dash: { array: [0.004, 0.005], phase: 0 } }), { fractionDigits: 3 })).not.toThrow();
  });

  // The base corners' miter ratio is 1/sin 22.5° ≈ 2.613 (ISO 32000-1:2008, 8.4.3.5), so a limit of 2.6 that the page wrote as 3 would miter corners that the native copy and the ArtBox bevel, and one of 2.62 written as 2.6 would bevel corners they miter.
  it.each([
    { miterLimit: 2.6, fractionDigits: 0 },
    { miterLimit: 2.62, fractionDigits: 1 },
  ])('refuses a miter limit of $miterLimit that $fractionDigits fractional digits would round, before writing', ({ miterLimit, fractionDigits }) => {
    const write = (): void => {
      writeUnchecked(styled({ miterLimit }), { fractionDigits });
    };
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });
  it.each([
    { miterLimit: 3, fractionDigits: 0 },
    { miterLimit: 2.6, fractionDigits: 1 },
  ])('reads back a miter limit of $miterLimit that $fractionDigits fractional digits write exactly', ({ miterLimit, fractionDigits }) => {
    const document = styled({ miterLimit });
    expect(readIllustratorPdf(writeUnchecked(document, { fractionDigits })).document).toStrictEqual(normalizeModel(document));
  });

  // Each open subpath reads back with closed: false and without the closing line a closed one gains, so a writer that closed it, or wrote it closed, reads back different.
  it.each([
    { case: 'a stroked open subpath', item: { kind: 'path', geometry: openTriangle, stroke: { paint: black, width: 2, cap: 'round' } } },
    { case: 'a filled open subpath', item: { kind: 'path', geometry: openTriangle, fill: { paint: black } } },
    { case: 'a filled and stroked open subpath', item: { kind: 'path', geometry: openTriangle, fill: { paint: black }, stroke: { paint: black, width: 2 } } },
    {
      case: 'an open subpath whose last point is its start',
      item: {
        kind: 'path',
        geometry: { subpaths: [{ ...outline, segments: [...outline.segments, { kind: 'line', to: [10, 10] }], closed: false }] },
        stroke: { paint: black, width: 2, cap: 'projecting' },
      },
    },
    {
      case: 'a compound path of an open and a closed member on the same points',
      item: { kind: 'path', geometry: { subpaths: [...openTriangle.subpaths, ...triangle.subpaths] }, stroke: { paint: black, width: 2 } },
    },
    {
      case: 'an open clipping path',
      item: { kind: 'clipGroup', clip: openTriangle, items: [{ kind: 'path', geometry: triangle, fill: { paint: black } }] },
    },
  ] as const satisfies Array<{ case: string; item: Item }>)('reads back $case', ({ item }) => {
    const document = board([item]);
    expect(readIllustratorPdf(writeUnchecked(document)).document).toStrictEqual(normalizeModel(document));
  });

  // Left open, the triangle's base corners are ends with projecting caps, whose outer corners reach 5√2 from them along both axes (ISO 32000-1:2008, 8.4.3.3), where the closed triangle with round joins reaches 5; the header boxes are computed from the same open subpaths as the ArtBox.
  it('widens the ArtBox and the native header boxes for projecting caps at open ends', () => {
    const bytes = writeUnchecked(board([{ kind: 'path', geometry: openTriangle, stroke: { paint: black, width: 10, join: 'round', cap: 'projecting' } }]));
    const { header } = readIllustratorPdf(bytes);
    expect({
      art: loadDocument(bytes).page(0).boxes().ArtBox.rect,
      bounding: header.get('%%BoundingBox'),
      hiRes: header.get('%%HiResBoundingBox'),
    }).toStrictEqual({
      art: [2.92893, 2.92893, 117.07107, 65],
      bounding: '2 2 118 65',
      hiRes: '2.9289321881 2.9289321881 117.0710678119 65',
    });
  });

  it.each([
    { case: 'a stroke style', write: writeRoundCaps, reason: 'illustrator-stroke-style' },
    { case: 'an open subpath', write: writeOpenPublicly, reason: 'illustrator-open-path' },
  ])('leaves the refusal of $case on writeIllustratorPdf', ({ write, reason }) => {
    expect(write).toThrow(UnsupportedFeatureError);
    expect(write).toThrow(expect.objectContaining({ reason }));
  });
});
