import type { IllustratorDocument, Item, PathGeometry, PathItem, SpotColor, Stroke, Subpath } from './model/illustratorDocument.ts';
import type { WriteNativeOptions } from './native/writeNative.ts';

import { UnsupportedFeatureError, ValidationError, loadDocument, pdfDate, pdfName, pdfString } from '@pdfwright/core';
import { listColorants } from '@pdfwright/core/inspect';
import { describe, expect, it } from 'vitest';

import { nameBasedUuid } from './native/nameBasedUuid.ts';
import { writeNative } from './native/writeNative.ts';
import { readNative } from './read/readNative.ts';
import { normalizeModel } from './testing/normalizeModel.ts';
import { readIllustratorPdf } from './testing/readIllustratorPdf.ts';
import { writeIllustratorPdf } from './writeIllustratorPdf.ts';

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
  const bytes = writeIllustratorPdf(styled({ join: 'round', cap: 'projecting', ...style }));
  const { header } = readIllustratorPdf(bytes);
  return { art: loadDocument(bytes).page(0).boxes().ArtBox.rect, bounding: header.get('%%BoundingBox'), hiRes: header.get('%%HiResBoundingBox') };
};
const writeTinyDash = (): void => {
  writeIllustratorPdf(styled({ dash: { array: [0.004, 0.005], phase: 0 } }), { fractionDigits: 2 });
};
const openTriangle: PathItem['geometry'] = { subpaths: [{ ...outline, closed: false }] };

describe('writing stroke styles and open subpaths', () => {
  it('writes the same bytes for the closing and stroke style fields at their defaults as without them', () => {
    const closed = { subpaths: [{ ...outline, closed: true }] };
    const stroke = { paint: black, width: 10, cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } } as const;
    expect(writeIllustratorPdf(board([{ kind: 'path', geometry: closed, stroke }]))).toStrictEqual(writeIllustratorPdf(styled({})));
  });

  // ISO 32000-1:2008, 8.4.3.6: an empty array is a solid line whatever its phase.
  it('writes an empty dash array with a phase as a solid line', () => {
    expect(writeIllustratorPdf(styled({ dash: { array: [], phase: 3 } }))).toStrictEqual(writeIllustratorPdf(styled({})));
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
    expect(readIllustratorPdf(writeIllustratorPdf(document)).document).toStrictEqual(normalizeModel(document));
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
    expect(readIllustratorPdf(writeIllustratorPdf(document)).document).toStrictEqual(normalizeModel(document));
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
    expect(writeTinyDash).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    expect(() => writeIllustratorPdf(styled({ dash: { array: [0.004, 0.005], phase: 0 } }), { fractionDigits: 3 })).not.toThrow();
  });

  // The base corners' miter ratio is 1/sin 22.5° ≈ 2.613 (ISO 32000-1:2008, 8.4.3.5), so a limit of 2.6 that the page wrote as 3 would miter corners that the native copy and the ArtBox bevel, and one of 2.62 written as 2.6 would bevel corners they miter.
  it.each([
    { miterLimit: 2.6, fractionDigits: 0 },
    { miterLimit: 2.62, fractionDigits: 1 },
  ])('refuses a miter limit of $miterLimit that $fractionDigits fractional digits would round, before writing', ({ miterLimit, fractionDigits }) => {
    const write = (): void => {
      writeIllustratorPdf(styled({ miterLimit }), { fractionDigits });
    };
    expect(write).toThrow(ValidationError);
    expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });
  it.each([
    { miterLimit: 3, fractionDigits: 0 },
    { miterLimit: 2.6, fractionDigits: 1 },
  ])('reads back a miter limit of $miterLimit that $fractionDigits fractional digits write exactly', ({ miterLimit, fractionDigits }) => {
    const document = styled({ miterLimit });
    expect(readIllustratorPdf(writeIllustratorPdf(document, { fractionDigits })).document).toStrictEqual(normalizeModel(document));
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
    expect(readIllustratorPdf(writeIllustratorPdf(document)).document).toStrictEqual(normalizeModel(document));
  });

  // Left open, the triangle's base corners are ends with projecting caps, whose outer corners reach 5√2 from them along both axes (ISO 32000-1:2008, 8.4.3.3), where the closed triangle with round joins reaches 5; the header boxes are computed from the same open subpaths as the ArtBox.
  it('widens the ArtBox and the native header boxes for projecting caps at open ends', () => {
    const bytes = writeIllustratorPdf(board([{ kind: 'path', geometry: openTriangle, stroke: { paint: black, width: 10, join: 'round', cap: 'projecting' } }]));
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
});

const rectangle = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});
// Illustrator on a Japanese system writes the page colorant of the swatch Ｂｌｕｅ in Shift_JIS.
const blueBytes = Uint8Array.of(0x82, 0x61, 0x82, 0x8c, 0x82, 0x95, 0x82, 0x85);
const blue: SpotColor = { name: 'Ｂｌｕｅ', nameBytes: blueBytes, alternate: { space: 'cmyk', components: [1, 0.5, 0, 0] } };
// Three artboards of different sizes: the first named, the second below and right of it with a default name, the third above and left of it with a name outside ASCII. The Shift_JIS spot paints on every artboard, the second layer only on the first, and the third, with an opacity, only on the third.
const boardsIn = (spot: SpotColor): IllustratorDocument => ({
  artboards: [
    { width: 100, height: 70, name: 'Front' },
    { x: 150, y: -40, width: 60, height: 50 },
    { x: -120, y: 90, width: 80, height: 30, name: '裏面 ③' },
  ],
  bleed: 3,
  layers: [
    {
      name: 'Base',
      items: [
        { kind: 'path', geometry: rectangle(10, 10, 40, 30), fill: { paint: { kind: 'spot', spot } } },
        { kind: 'path', geometry: rectangle(160, -30, 190, 0), fill: { paint: { kind: 'spot', spot } } },
        { kind: 'path', geometry: rectangle(-110, 95, -50, 115), fill: { paint: { kind: 'spot', spot } } },
      ],
    },
    { name: 'First only', items: [{ kind: 'path', geometry: rectangle(50, 40, 60, 50), fill: { paint: black } }] },
    {
      name: 'Faded',
      opacity: 0.5,
      items: [
        {
          kind: 'group',
          opacity: 0.5,
          isolated: true,
          items: [{ kind: 'path', geometry: rectangle(-100, 100, -60, 110), fill: { paint: { kind: 'spot', spot } } }],
        },
      ],
    },
  ],
  lastModified: date,
});
const boards = boardsIn(blue);
const decoder = new TextDecoder();

// The native layer data and the artboard identifiers of a document.
const identifiers = (document: IllustratorDocument): { readonly layers: Uint8Array; readonly uuids: ReadonlyArray<string | undefined> } => {
  const native = readIllustratorPdf(writeIllustratorPdf(document)).native;
  // Latin-1 gives one character per byte, so the text's indexes are the native data's.
  const text = new TextDecoder('latin1').decode(native);
  const layers = native.subarray(text.indexOf('%%EndSetup\r') + '%%EndSetup\r'.length, text.indexOf('%%PageTrailer\r'));
  return { layers, uuids: [...text.matchAll(/%_\((\S+)\) \/String \(ArtboardUUID\) ,\r/gu)].map(match => match[1]) };
};

// The native header's cropmarks and page origin, every artboard's corners and ruler origin in array order, and the first point of every path in layer order.
const nativePositions = (options: WriteNativeOptions) => {
  const { bytes } = writeNative(boards, options);
  const read = readNative(bytes, date);
  const native = decoder.decode(bytes);
  return {
    cropmarks: read.header.get('%AI3_Cropmarks'),
    pageOrigin: read.header.get('%%PageOrigin'),
    corners: [...native.matchAll(/%_(\S+ \S+) \/RealPointRelToROrigin\r%_ \(PositionPoint([12])\) ,\r/gu)].map(match => match[1]),
    rulers: [...native.matchAll(/%_(\S+ \S+) \/RealPoint\r%_ \(RulerOrigin\) ,\r/gu)].map(match => match[1]),
    moves: [...native.matchAll(/\r(\S+ \S+) m\r/gu)].map(match => match[1]),
  };
};

describe('writing several artboards', () => {
  it.each(['pdf', 'illustrator-17'] as const)('reads back three artboards in the %s form', compatibility => {
    expect(readIllustratorPdf(writeIllustratorPdf(boards, { compatibility })).document).toStrictEqual(normalizeModel(boards));
  });

  // The native copy can be written under a top-left origin too, although the writer refuses that origin for several artboards.
  it('reads back a native copy of three artboards written under artboard-top-left', () => {
    // The native copy alone does not hold a colorant's bytes, which are on the page, so the spot has none of its own.
    const plain = boardsIn({ name: 'Blue', alternate: blue.alternate });
    expect(readNative(writeNative(plain, { nativeOrigin: 'artboard-top-left' }).bytes, date).document).toStrictEqual(normalizeModel(plain));
  });

  // ISO 32000-1:2008, 14.11.2.1: a strip 0.004 pt wide at the edge of the page is an ArtBox of no width at 2 fractional digits, which the page does not write.
  it('writes art that reaches the page by less than fractionDigits hold, on one artboard and on several', () => {
    const strip = board([{ kind: 'path', geometry: rectangle(119.996, 10, 140, 20), fill: { paint: black } }]);
    const artBoxes = [strip, { ...strip, artboards: [...strip.artboards, { x: 300, width: 50, height: 50 }] }].map(
      document =>
        loadDocument(writeIllustratorPdf(document, { fractionDigits: 2 }))
          .page(0)
          .boxes().ArtBox.rect,
    );
    expect(artBoxes).toStrictEqual([
      [0, 0, 120, 100],
      [0, 0, 120, 100],
    ]);
  });

  it('puts the Shift_JIS page colorant on every page that paints the spot', () => {
    const loaded = loadDocument(writeIllustratorPdf(boards));
    expect(listColorants(loaded).map(page => page.colorants.filter(colorant => colorant.kind === 'spot').map(colorant => [...colorant.name]))).toStrictEqual([
      [[...blueBytes]],
      [[...blueBytes]],
      [[...blueBytes]],
    ]);
  });

  // Illustrator 31.0.1 opens several artboards as editable only when every page refers to one application data dictionary, as its own saves do in either form.
  it.each(['pdf', 'illustrator-17'] as const)('names one application data dictionary and the same date from every page in the %s form', compatibility => {
    const loaded = loadDocument(writeIllustratorPdf(boards, { compatibility }));
    const [first, ...later] = [0, 1, 2].map(index => {
      const page = loaded.get(loaded.page(index).reference);
      const pieceInfo = page.kind === 'dictionary' ? page.entries.get(pdfName('PieceInfo').bytes) : undefined;
      const illustrator = pieceInfo?.kind === 'dictionary' ? pieceInfo.entries.get(pdfName('Illustrator').bytes) : undefined;
      const application = illustrator?.kind === 'reference' ? loaded.get(illustrator) : undefined;
      return {
        illustrator,
        application: application?.kind === 'dictionary' ? application.entries.get(pdfName('LastModified').bytes) : undefined,
        lastModified: page.kind === 'dictionary' ? page.entries.get(pdfName('LastModified').bytes) : undefined,
      };
    });
    expect(first?.illustrator?.kind).toBe('reference');
    // ISO 32000-1:2008, 14.5: equal dates on the page and in the application's dictionary say that the native copy is of this page.
    expect(first?.application).toStrictEqual(first?.lastModified);
    expect(first?.lastModified).toStrictEqual(pdfString(new TextEncoder().encode('D:20260928120000Z')));
    expect(later).toStrictEqual([first, first]);
  });

  // Every native y is measured from the first artboard: as the model's under artboard-bottom-left, and moved down by the first artboard's height, 70, under artboard-top-left, for the artboards' corners as for the first point of each path, the third path's (−110, 95) on the third artboard among them. Each later ruler origin is offset from the first as the artboards' upper-left corners are, with y increasing downward.
  it.each([
    {
      nativeOrigin: 'artboard-bottom-left',
      expected: {
        cropmarks: '0 0 100 70',
        pageOrigin: '0 70',
        corners: ['0 70', '100 0', '150 10', '210 -40', '-120 120', '-40 90'],
        rulers: ['8141 8156', '8291 8216', '8021 8106'],
        moves: ['10 10', '160 -30', '-110 95', '50 40', '-100 100'],
      },
    },
    {
      nativeOrigin: 'artboard-top-left',
      expected: {
        cropmarks: '0 -70 100 0',
        pageOrigin: '0 0',
        corners: ['0 0', '100 -70', '150 -60', '210 -110', '-120 50', '-40 20'],
        rulers: ['8141.5 8226.5', '8291.5 8286.5', '8021.5 8176.5'],
        moves: ['10 -60', '160 -100', '-110 25', '50 -30', '-100 30'],
      },
    },
  ] as const)('writes the native positions of every artboard and item under $nativeOrigin', ({ nativeOrigin, expected }) => {
    expect(nativePositions({ nativeOrigin })).toStrictEqual(expected);
    expect(nativePositions({ nativeOrigin, compatibility: 'illustrator-17' })).toStrictEqual(expected);
  });

  // The first artboard's identifier is the one the writer gives a document of that artboard alone, and each later one's is derived from the same layer data with its index in the artboards as the path.
  it('keeps the first artboard identifier and derives each later one from its index', () => {
    const [alone] = identifiers({ ...boards, artboards: boards.artboards.slice(0, 1) }).uuids;
    const { layers, uuids } = identifiers(boards);
    expect(uuids).toStrictEqual([alone, nameBasedUuid('artboard', layers, '1'), nameBasedUuid('artboard', layers, '2')]);
    expect(new Set(uuids).size).toBe(3);
  });

  it.each(['pdf', 'illustrator-17'] as const)(
    'refuses several artboards with a top-left native origin in the %s form, and writes the first alone',
    compatibility => {
      const write = (count: number) => () =>
        writeIllustratorPdf({ ...boards, artboards: boards.artboards.slice(0, count) }, { compatibility, nativeOrigin: 'artboard-top-left' });
      expect(write(2)).toThrow(UnsupportedFeatureError);
      expect(write(2)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-artboards' }));
      expect(write(1)).not.toThrow();
    },
  );
});
