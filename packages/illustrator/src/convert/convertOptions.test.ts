import type { AffineMatrix } from '../geometry/transform.ts';
import type { ClipGroup, Item, PathGeometry } from '../model/illustratorDocument.ts';
import type { ConvertPageToItemsOptions, PageItems, PagePlacement } from './convertPageToItems.ts';
import type { LoadedDocument, LoadOptions } from '@pdfwright/core';
import type { TestObject } from '@pdfwright/core/testing';

import { InvalidArgumentError, ResourceLimitError, createBudget, loadDocument, pdfDate } from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { buildPdf, latin1Bytes, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { DC_CATEGORIES, Q_EIGHT, dcBits, entropyBytes, sof, sos } from '../../../core/src/testing/jpegFixture.ts';
import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

interface SourcePage {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

// A one-page PDF of 200 by 100 points: the catalog is object 1, the page tree 2, the page 3 and its content 4, so the page's own objects are numbered from 5.
const sourcePdf = ({ content, resources = '', objects = [] }: SourcePage): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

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

// The page's box, 200 by 100, mapped by `matrix`, as the clip of a placement that leaves nothing of the box out.
const boxUnder = ([a, b, c, d, e, f]: AffineMatrix): PathGeometry => {
  const corners = [
    [0, 0],
    [200, 0],
    [200, 100],
    [0, 100],
  ].map(([x = 0, y = 0]) => [a * x + c * y + e, b * x + d * y + f] as const);
  const [start = [0, 0], ...rest] = corners;
  return { subpaths: [{ start, segments: rest.map(to => ({ kind: 'line', to })) }] };
};
const placement = (matrix: AffineMatrix): PagePlacement => ({ matrix, clip: boxUnder(matrix) });
const AT_ORIGIN = placement([1, 0, 0, 1, 0, 0]);
// `count` placements one above another, each 200 points higher.
const stacked = (count: number): ReadonlyArray<PagePlacement> => Array.from({ length: count }, (_, at) => placement([1, 0, 0, 1, 0, 200 * at]));

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });
const write = (items: ReadonlyArray<Item>): Uint8Array =>
  writeIllustratorPdf({ artboards: [{ width: 600, height: 800 }], layers: [{ name: 'Art', items }], lastModified: date });

// Converts the page and writes every placement through the public writer, so that a test fails where a write throws.
const convertDocument = (document: LoadedDocument, options: Partial<ConvertPageToItemsOptions> = {}): PageItems => {
  const result = convertPageToItems(document, 0, { placements: [AT_ORIGIN], ...options });
  for (const { item } of result.placements) {
    write(item === undefined ? [] : [item]);
  }
  return result;
};
const convert = (page: SourcePage, options: Partial<ConvertPageToItemsOptions> = {}, load?: LoadOptions): PageItems =>
  convertDocument(loadDocument(sourcePdf(page), load), options);

const throwsLimit = (call: () => PageItems, reason: string): void => {
  expect(call).toThrow(ResourceLimitError);
  expect(call).toThrow(expect.objectContaining({ reason }));
};

// A limit of this package, whose reason core's own field does not hold.
const throwsItemsLimit = (call: () => PageItems, illustratorReason: string): void => {
  expect(call).toThrow(IllustratorResourceLimitError);
  expect(call).toThrow(expect.objectContaining({ reason: 'dependent-package', illustratorReason }));
};

// The data of an image as ASCIIHexDecode text.
const hex = (values: ReadonlyArray<number>): string => `${values.map(value => value.toString(16).padStart(2, '0')).join('')}>`;

// Image 5, a 2 by 3 DeviceCMYK image of 24 distinct samples with a 2 by 3 soft mask, image 6, drawn once upright: 30 bytes of planes.
const CMYK_PAGE: SourcePage = {
  content: 'q 20 0 0 30 10 40 cm /I Do Q',
  resources: '/XObject<</I 5 0 R>>',
  objects: [
    {
      number: 5,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 2/Height 3/ColorSpace/DeviceCMYK/BitsPerComponent 8/SMask 6 0 R',
        hex(Array.from({ length: 24 }, (_, at) => at * 10)),
      ),
    },
    {
      number: 6,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 2/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8',
        hex([10, 20, 30, 40, 50, 60]),
      ),
    },
  ],
};

// Two fills of 4 and 5 points, a square and a shape with a curve, with no clip: 9 points in the walk and in each placement's items.
const DESIGN: SourcePage = { content: '0 0 0 1 k 10 10 m 30 10 l 30 30 l 10 30 l h f 50 10 m 60 10 70 20 70 30 c 50 30 l h f' };
const DESIGN_POINTS = 9;

const kinds = (items: ReadonlyArray<Item> | undefined): ReadonlyArray<string> => (items ?? []).map(({ kind }) => kind);

describe('maxItemPoints', () => {
  it('counts the result across placements, so that a design within the walk’s maxPathPoints placed three times needs three copies of its points and each clip’s 4', () => {
    const unbounded = convert(DESIGN, { placements: stacked(3) });
    const limit = 3 * DESIGN_POINTS + 3 * 4;
    expect(convert(DESIGN, { placements: stacked(3), maxPathPoints: DESIGN_POINTS, maxItemPoints: limit })).toStrictEqual(unbounded);
    expect(unbounded.placements.map(({ item }) => item?.items.length)).toStrictEqual([2, 2, 2]);
    throwsItemsLimit(() => convert(DESIGN, { placements: stacked(3), maxPathPoints: DESIGN_POINTS, maxItemPoints: limit - 1 }), 'max-item-points');
    throwsLimit(() => convert(DESIGN, { placements: stacked(3), maxPathPoints: DESIGN_POINTS - 1 }), 'max-path-points');
  });

  it('counts the 4 points of the box clip of a placement whose clip leaves the box', () => {
    const wide: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(-10, -10, 210, 110) };
    const { placements } = convert(DESIGN, { placements: [wide], maxItemPoints: DESIGN_POINTS + 8 });
    expect(placements[0]?.item?.items[0]?.kind).toBe('clipGroup');
    throwsItemsLimit(() => convert(DESIGN, { placements: [wide], maxItemPoints: DESIGN_POINTS + 7 }), 'max-item-points');
  });

  it('counts a raster as its 4 corners and a clipping group of the page’s clip as its points each time it is in the result', () => {
    expect(convert(CMYK_PAGE, { maxItemPoints: 8 }).placements[0]?.item?.items.map(({ kind }) => kind)).toStrictEqual(['raster']);
    throwsItemsLimit(() => convert(CMYK_PAGE, { maxItemPoints: 7 }), 'max-item-points');
    // The clip holds the first and the third fill and the second is outside it, so that the clipping group is in the result twice.
    const reopened: SourcePage = {
      content: 'q 0 0 100 100 re W n 0 0 0 1 k 10 10 20 20 re f Q 0 0 1 0 k 150 10 20 20 re f q 0 0 100 100 re W n 50 10 20 20 re f Q',
    };
    const { placements } = convert(reopened, { maxItemPoints: 4 + 3 * 4 + 2 * 4 });
    expect(kinds(placements[0]?.item?.items)).toStrictEqual(['clipGroup', 'path', 'clipGroup']);
    throwsItemsLimit(() => convert(reopened, { maxItemPoints: 4 + 3 * 4 + 2 * 4 - 1 }), 'max-item-points');
  });

  it('counts the dash lengths each placement scales for each stroke that shares them', () => {
    const dashed: SourcePage = { content: '0 0 0 1 K [3 2 1] 0 d 10 10 20 20 re S 50 10 20 20 re S' };
    const limit = 2 * (4 + 2 * (4 + 3));
    expect(convert(dashed, { placements: stacked(2), maxItemPoints: limit }).placements.map(({ item }) => item?.items.length)).toStrictEqual([2, 2]);
    throwsItemsLimit(() => convert(dashed, { placements: stacked(2), maxItemPoints: limit - 1 }), 'max-item-points');
    // The same strokes painted with a fill, each one path that carries both.
    const filled: SourcePage = { content: `0 0 0 1 k ${dashed.content.replaceAll(' S', ' B')}` };
    expect(convert(filled, { placements: stacked(2), maxItemPoints: limit }).placements.map(({ item }) => item?.items.length)).toStrictEqual([2, 2]);
    throwsItemsLimit(() => convert(filled, { placements: stacked(2), maxItemPoints: limit - 1 }), 'max-item-points');
    // A stroke the writer refuses, for its negative phase, is not in the result.
    const refused: SourcePage = { content: `${dashed.content} [3 2 1] -1 d 90 10 20 20 re S` };
    expect(convert(refused, { placements: stacked(2), maxItemPoints: limit }).placements.map(({ item }) => item?.items.length)).toStrictEqual([2, 2]);
  });

  it('counts nothing for a placement with nothing painted', () => {
    expect(convert({ content: '' }, { placements: stacked(3), maxItemPoints: 1 }).placements.map(({ item }) => item)).toStrictEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('maxRasterBytes', () => {
  it('counts the 30 bytes of an image drawn upright by 200 placements once, which every placement shares', () => {
    // 20 columns and 10 rows of the page, on the canvas.
    const placements = Array.from({ length: 200 }, (_, at) => placement([1, 0, 0, 1, 200 * (at % 20), 100 * Math.floor(at / 20)]));
    const { placements: placed } = convert(CMYK_PAGE, { placements, maxRasterBytes: 30 });
    const planes = placed.map(({ item }) => {
      const raster = item?.items[0];
      return raster?.kind === 'raster' && raster.color.space === 'cmyk' ? [raster.color.samples, raster.alpha] : [];
    });
    const [first = []] = planes;
    expect(first).toHaveLength(2);
    expect(planes.filter(([samples, alpha]) => samples === first[0] && alpha === first[1])).toHaveLength(200);
    throwsItemsLimit(() => convert(CMYK_PAGE, { placements, maxRasterBytes: 29 }), 'max-raster-bytes');
  });

  it('counts a copy for each of four orientations placements draw an image in, 120 bytes', () => {
    const matrices: ReadonlyArray<AffineMatrix> = [
      [1, 0, 0, 1, 0, 0],
      [-1, 0, 0, 1, 400, 200],
      [0, 1, -1, 0, 600, 0],
      [0, -1, 1, 0, 100, 600],
    ];
    const placements = matrices.map(placement);
    const { placements: placed } = convert(CMYK_PAGE, { placements, maxRasterBytes: 120 });
    expect(placed.map(({ item }) => item?.items[0]?.kind)).toStrictEqual(['raster', 'raster', 'raster', 'raster']);
    throwsItemsLimit(() => convert(CMYK_PAGE, { placements, maxRasterBytes: 119 }), 'max-raster-bytes');
  });
});

describe('maxProcessedBytes', () => {
  it('bounds the walk and every image read of the call together, at the figure an enclosing budget records and not one byte lower', () => {
    const document = loadDocument(sourcePdf(CMYK_PAGE));
    const budget = createBudget([document]);
    budget.run(() => convertPageToItems(document, 0, { placements: stacked(3) }));
    expect(budget.processedBytes.spent).toBe(PROCESSED);
    expect(convert(CMYK_PAGE, { placements: stacked(3), maxProcessedBytes: PROCESSED }).placements).toHaveLength(3);
    throwsLimit(() => convert(CMYK_PAGE, { placements: stacked(3), maxProcessedBytes: PROCESSED - 1 }), 'max-processed-bytes');
  });
});

// The processed bytes the conversion of CMYK_PAGE charges, re-recorded whenever core raises CHARGE_REVISION.
const PROCESSED = 5918;

describe('forwarded limits', () => {
  it('forwards maxOperations and maxContentBytes to the walk', () => {
    const content = CMYK_PAGE.content;
    expect(convert(CMYK_PAGE, { maxOperations: 4, maxContentBytes: content.length }).placements).toStrictEqual(convert(CMYK_PAGE).placements);
    throwsLimit(() => convert(CMYK_PAGE, { maxOperations: 3 }), 'max-operations');
    throwsLimit(() => convert(CMYK_PAGE, { maxContentBytes: content.length - 1 }), 'max-content-bytes');
  });

  it('forwards cmapProvider and maxGlyphs to the walk, which splits a string into the two glyphs the provided CMap gives it', () => {
    const cmap = latin1Bytes(
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /90ms-RKSJ-H def /CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 2 def end def 2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange 1 begincidchar <8E52> 2115 endcidchar endcmap CMapName currentdict /CMap defineresource pop end end',
    );
    const page: SourcePage = {
      content: 'BT /T 10 Tf <8E528E52> Tj ET',
      resources: '/Font<</T 5 0 R>>',
      objects: [
        { number: 5, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[6 0 R]>>' },
        { number: 6, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>/DW 1000>>' },
      ],
    };
    const cmapProvider = { cmap: (name: string): Uint8Array | undefined => (name === '90ms-RKSJ-H' ? cmap : undefined) };
    // Without the CMap the string cannot be split and shows no glyph to count or paint; with it, the two glyphs of the font, which embeds no program, are refused.
    expect(convert(page, { maxGlyphs: 1 }).placements[0]?.refused).toStrictEqual([]);
    expect(convert(page, { maxGlyphs: 2, cmapProvider }).placements[0]?.refused).toStrictEqual([{ construct: 'text-outline-not-embedded', count: 1 }]);
    throwsLimit(() => convert(page, { maxGlyphs: 1, cmapProvider }), 'max-glyphs');
  });

  it('forwards maxHeldBytes', () => {
    expect(convert(CMYK_PAGE, { maxHeldBytes: HELD }).placements).toStrictEqual(convert(CMYK_PAGE).placements);
    throwsLimit(() => convert(CMYK_PAGE, { maxHeldBytes: HELD - 1 }), 'max-held-bytes');
  });

  it('forwards maxRowBytes and maxFilterOutputBytes to the image reads, 8 bytes a row and 24 of output for the image', () => {
    const unbounded = convert(CMYK_PAGE).placements;
    expect(convert(CMYK_PAGE, { maxRowBytes: 8, maxFilterOutputBytes: 24 }).placements).toStrictEqual(unbounded);
    throwsLimit(() => convert(CMYK_PAGE, { maxRowBytes: 7 }), 'max-row-bytes');
    throwsLimit(() => convert(CMYK_PAGE, { maxFilterOutputBytes: 23 }), 'max-filter-output-bytes');
  });

  // An 8 by 8 progressive CMYK frame (SOF2) coded in two DC scans, a first scan at Al = 1 and a refinement, each interleaving the four components (ITU-T T.81 (1992), G.1.1.1.2 and G.1.2.1); every DC is 0, so every sample decodes to 128, and its four blocks keep 512 coefficient bytes.
  const progressive = Uint8Array.from([
    0xff,
    0xd8,
    ...Q_EIGHT,
    ...DC_CATEGORIES,
    ...sof({ width: 8, height: 8, components: [1, 2, 3, 4].map(id => [id, 0x11, 0]), marker: 0xc2 }),
    ...sos(
      [1, 2, 3, 4].map(id => [id, 0x00]),
      [0, 0, 1],
    ),
    ...entropyBytes(Array.from({ length: 4 }, () => dcBits(0)).join('')),
    ...sos(
      [1, 2, 3, 4].map(id => [id, 0x00]),
      [0, 0, 0x10],
    ),
    ...entropyBytes('0000'),
    0xff,
    0xd9,
  ]);
  const JPEG_PAGE: SourcePage = {
    content: 'q 20 0 0 30 10 40 cm /I Do Q',
    resources: '/XObject<</I 5 0 R>>',
    objects: [
      {
        number: 5,
        body: streamBody(
          '/Type/XObject/Subtype/Image/Filter/DCTDecode/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceCMYK',
          String.fromCharCode(...progressive),
        ),
      },
    ],
  };

  it('forwards maxCoefficientBytes and maxScans to the image reads, 512 bytes and 2 scans for a progressive frame', () => {
    const { placements } = convert(JPEG_PAGE, { maxCoefficientBytes: 512, maxScans: 2 });
    const raster = placements[0]?.item?.items[0];
    expect(raster?.kind === 'raster' && raster.color.space === 'cmyk' ? raster.color.samples : undefined).toStrictEqual(new Uint8Array(256).fill(128));
    throwsLimit(() => convert(JPEG_PAGE, { maxCoefficientBytes: 511 }), 'max-coefficient-bytes');
    throwsLimit(() => convert(JPEG_PAGE, { maxScans: 1 }), 'max-scans');
  });

  it('forwards predictorRows to the image reads, which refuse a predictor row longer than the image row unless it is any', () => {
    // A 1 by 5 CMYK image whose PNG predictor rows hold 5 samples, a byte more than its rows of 4, each row tagged None (RFC 2083, 6).
    const samples = Array.from({ length: 20 }, (_, at) => at * 12);
    const rows = Array.from({ length: 4 }, (_, row) => [0, ...samples.slice(row * 5, row * 5 + 5)]).flat();
    const page: SourcePage = {
      content: 'q 20 0 0 30 10 40 cm /I Do Q',
      resources: '/XObject<</I 5 0 R>>',
      objects: [
        {
          number: 5,
          body: streamBody(
            '/Type/XObject/Subtype/Image/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 5>>/Width 1/Height 5/BitsPerComponent 8/ColorSpace/DeviceCMYK',
            String.fromCharCode(...deflateZlib(Uint8Array.from(rows))),
          ),
        },
      ],
    };
    const raster = convert(page, { predictorRows: 'any' }).placements[0]?.item?.items[0];
    expect(raster?.kind === 'raster' && raster.color.space === 'cmyk' ? raster.color.samples : undefined).toStrictEqual(Uint8Array.from(samples));
    throwsLimit(() => convert(page), 'predictor-row-bytes');
  });
});

// The most bytes the conversion of CMYK_PAGE holds at once.
const HELD = 132_003;

// The argument the InvalidArgumentError a conversion of CMYK_PAGE with `options` throws names, if it throws one, and the reads of the document made after loading, so that a refusal can be shown to come before any.
const refusal = (options: unknown): { readonly refused: string | undefined; readonly reads: number } => {
  let reads = 0;
  const document = loadDocument(sourcePdf(CMYK_PAGE), {
    beforeRead: () => {
      reads++;
    },
  });
  reads = 0;
  try {
    // @ts-expect-error -- a caller without type checking can pass any value.
    convertPageToItems(document, 0, options);
  } catch (error: unknown) {
    return { refused: error instanceof InvalidArgumentError ? error.argument : undefined, reads };
  }
  return { refused: undefined, reads };
};
const refusedBeforeAnyRead = (argument: string): ReturnType<typeof refusal> => ({ refused: argument, reads: 0 });

// An array with a hole before `entries`.
const afterHole = (...entries: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
  const array: Array<unknown> = [];
  for (const [at, entry] of entries.entries()) {
    array[at + 1] = entry;
  }
  return array;
};

describe('option validation', () => {
  // Each limit forwarded takes what the function it is forwarded to takes, so only those of JPEG decoding and of the conversion itself refuse 0.
  it.each([
    ['maxItemPoints', 1],
    ['maxRasterBytes', 1],
    ['maxTintEvaluationBytes', 1],
    ['maxProcessedBytes', 0],
    ['maxOperations', 0],
    ['maxContentBytes', 0],
    ['maxGlyphs', 0],
    ['maxPathPoints', 0],
    ['maxHeldBytes', 0],
    ['maxRowBytes', 0],
    ['maxFilterOutputBytes', 0],
    ['maxCoefficientBytes', 1],
    ['maxScans', 1],
  ])('refuses a %s that is not a safe integer of %d or more before any read, and takes that', (name, least) => {
    expect(refusal({ placements: [AT_ORIGIN], [name]: least }).refused).toBeUndefined();
    const values = [least - 1, least + 0.5, Number.POSITIVE_INFINITY, Number.NaN, 2 ** 53, '1', null];
    expect(values.map(value => refusal({ placements: [AT_ORIGIN], [name]: value }))).toStrictEqual(values.map(() => refusedBeforeAnyRead(`options.${name}`)));
  });

  it('refuses a box, annotations, predictorRows and cmapProvider of another kind before any read', () => {
    expect(
      [
        { placements: [AT_ORIGIN], box: 'TrimBoxx' },
        { placements: [AT_ORIGIN], annotations: 'some' },
        { placements: [AT_ORIGIN], predictorRows: 'all' },
        { placements: [AT_ORIGIN], cmapProvider: {} },
        { placements: [AT_ORIGIN], cmapProvider: () => undefined },
      ].map(refusal),
    ).toStrictEqual(['options.box', 'options.annotations', 'options.predictorRows', 'options.cmapProvider', 'options.cmapProvider'].map(refusedBeforeAnyRead));
  });

  it('refuses a fontProvider that is not a function, and a maxFontBytes that is not a non-negative safe integer, before any read, and takes 0', () => {
    expect(
      [refusal({ placements: [AT_ORIGIN], maxFontBytes: 0 }), refusal({ placements: [AT_ORIGIN], fontProvider: () => undefined })].map(
        ({ refused }) => refused,
      ),
    ).toStrictEqual([undefined, undefined]);
    const values = [-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN, 2 ** 53, '1', null];
    expect([{}, 'provider', null].map(fontProvider => refusal({ placements: [AT_ORIGIN], fontProvider }))).toStrictEqual(
      [0, 1, 2].map(() => refusedBeforeAnyRead('options.fontProvider')),
    );
    expect(values.map(maxFontBytes => refusal({ placements: [AT_ORIGIN], maxFontBytes }))).toStrictEqual(
      values.map(() => refusedBeforeAnyRead('options.maxFontBytes')),
    );
  });

  it('refuses placements that are not an array of objects with a matrix and a clip before any read', () => {
    expect(
      [
        undefined,
        {},
        { placements: { length: 1, 0: AT_ORIGIN } },
        { placements: [AT_ORIGIN, null] },
        { placements: [AT_ORIGIN, { matrix: AT_ORIGIN.matrix }] },
      ].map(refusal),
    ).toStrictEqual(['options', 'options.placements', 'options.placements', 'options.placements[1]', 'options.placements[1]'].map(refusedBeforeAnyRead));
  });

  it('refuses a matrix that is not six finite numbers with a determinant other than 0 before any read', () => {
    const matrices: ReadonlyArray<unknown> = [
      [1, 0, 0, 1, 0],
      [1, 0, 0, 1, 0, 0, 0],
      [1, 0, 0, 1, '0', 0],
      [1, 0, 0, 1, Number.NaN, 0],
      [1, 2, 2, 4, 0, 0],
      // Singular, with a determinant of Infinity - Infinity, and one whose determinant is Infinity.
      [1e200, 1e200, 1e200, 1e200, 0, 0],
      [1e200, 0, 0, 1e200, 0, 0],
      { 0: 1, 1: 0, 2: 0, 3: 1, 4: 0, 5: 0, length: 6 },
    ];
    expect(matrices.map(matrix => refusal({ placements: [AT_ORIGIN, { matrix, clip: AT_ORIGIN.clip }] }))).toStrictEqual(
      matrices.map(() => refusedBeforeAnyRead('options.placements[1].matrix')),
    );
  });

  it('refuses a clip that is not a path geometry before any read', () => {
    const subpath = rectangle(0, 0, 200, 100).subpaths[0];
    const line = { kind: 'line', to: [1, 1] };
    const clips: ReadonlyArray<unknown> = [
      'clip',
      { subpaths: [] },
      { subpaths: { 0: subpath, length: 1 } },
      { subpaths: [subpath], fillRule: 'winding' },
      { subpaths: [{ start: [0, 0], segments: [] }] },
      { subpaths: [{ ...subpath, closed: 1 }] },
      { subpaths: [{ ...subpath, anchors: 'smooth' }] },
      { subpaths: [{ start: [0, 0], segments: [{ kind: 'arc', to: [1, 1] }] }] },
      { subpaths: [{ start: [0, 0], segments: [{ ...line, anchor: 'sharp' }] }] },
      { subpaths: [{ start: [0, Number.POSITIVE_INFINITY], segments: [line] }] },
      { subpaths: [{ start: [0], segments: [line] }] },
      { subpaths: [{ start: [0, 0], segments: [{ kind: 'curve', control1: [0, 1], to: [1, 1] }] }] },
      { subpaths: [{ start: [{ numerator: 1n, denominator: 0n }, 0], segments: [line] }] },
      { subpaths: afterHole(subpath) },
      { subpaths: [{ start: [0, 0], segments: afterHole(line, line) }] },
    ];
    expect(clips.map(clip => refusal({ placements: [AT_ORIGIN, { matrix: [1, 0, 0, 1, 0, 0], clip }] }))).toStrictEqual(
      clips.map(() => refusedBeforeAnyRead('options.placements[1].clip')),
    );
  });

  it('keeps a clip open and its anchors told from its tangents, and writes it', () => {
    const clip: PathGeometry = { subpaths: rectangle(0, 0, 200, 100).subpaths.map(subpath => ({ ...subpath, closed: false, anchors: 'tangent' })) };
    const item = convert(DESIGN, { placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip }] }).placements[0]?.item;
    expect(item?.clip).toStrictEqual(clip);
  });

  it('takes a clip of exact lengths and quadratic segments', () => {
    const clip: PathGeometry = {
      subpaths: [
        {
          start: [{ numerator: -1n, denominator: 3n }, 0],
          segments: [
            { kind: 'quadratic', control: [100, -20], to: [201, 0] },
            { kind: 'line', to: [201, 101] },
            { kind: 'line', to: [0, 101] },
          ],
        },
      ],
      fillRule: 'evenodd',
    };
    const { placements } = convert(DESIGN, { placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip }] });
    const item: ClipGroup | undefined = placements[0]?.item;
    expect(item?.clip).toStrictEqual(clip);
    expect(item?.clip).not.toBe(clip);
  });

  it('reads each placement, its matrix and its clip once, before any read of the document, and keeps what it read', () => {
    const log: Array<string> = [];
    const document = loadDocument(sourcePdf(DESIGN), {
      beforeRead: () => {
        log.push('read');
      },
    });
    log.length = 0;
    const placements: Array<PagePlacement> = [];
    for (let at = 0; at < 3; at++) {
      const { matrix, clip } = stacked(3)[at] ?? AT_ORIGIN;
      const counted = {
        get matrix(): AffineMatrix {
          log.push(`matrix ${String(at)}`);
          return matrix;
        },
        get clip(): PathGeometry {
          log.push(`clip ${String(at)}`);
          return clip;
        },
      };
      Object.defineProperty(placements, at, {
        enumerable: true,
        get: () => {
          log.push(`placement ${String(at)}`);
          return counted;
        },
      });
    }
    const result = convertDocument(document, { placements });
    expect(log.filter(entry => entry !== 'read')).toStrictEqual(
      [0, 1, 2].flatMap(at => [`placement ${String(at)}`, `matrix ${String(at)}`, `clip ${String(at)}`]),
    );
    expect(log.indexOf('read')).toBe(9);
    expect(result.placements.map(({ item }) => item?.clip)).toStrictEqual(stacked(3).map(({ clip }) => clip));
  });
});
