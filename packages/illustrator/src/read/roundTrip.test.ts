import type {
  Anchor,
  Fill,
  FillRule,
  GradientStop,
  GradientStopColor,
  IllustratorDocument,
  Item,
  LineCap,
  LineJoin,
  Paint,
  PathGeometry,
  PathItem,
  RasterBounds,
  RasterItem,
  Segment,
  SpotColor,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';

import { ValidationError, createDocument, loadDocument, mm, pdfDate, pt, rect, rgb } from '@pdfwright/core';
import { md5 } from '@pdfwright/core/codec';
import { listColorants } from '@pdfwright/core/inspect';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { comparison } from '../../../core/src/testing/byteComparison.ts';
import { canvasRange, validateDocument } from '../model/validateDocument.ts';
import { writeNative } from '../native/writeNative.ts';
import { rasterWithoutArea } from '../syntax/rasterTokens.ts';
import { MATRIX_PLACEMENTS, MATRIX_PLACEMENT_NAMES, cornerRaster } from '../testing/matrixRasters.ts';
import { numberDeviation } from '../testing/modelNumbers.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';
import { readIllustratorPdf } from '../testing/readIllustratorPdf.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { readNative } from './readNative.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const outline: Subpath = {
  start: [mm(5), mm(5)],
  segments: [
    { kind: 'line', to: [mm(35), mm(5)] },
    { kind: 'line', to: [mm(35), mm(25)] },
    { kind: 'line', to: [mm(5), mm(25)] },
  ],
};
const cut: Stroke = { paint: { kind: 'spot', spot: { name: 'ＣＵＴ', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } } }, width: 0 };
const die: PathItem = { kind: 'path', geometry: { subpaths: [outline] }, stroke: cut };
const moves = (native: Uint8Array): Array<string> => [...new TextDecoder().decode(native).matchAll(/(?<=\r)\S+ \S+(?= m\r)/gu)].map(match => match[0]);
const model: IllustratorDocument = {
  artboards: [{ width: mm(100), height: mm(70) }],
  bleed: mm(3),
  layers: [
    { name: '非表示', visible: false, items: [die] },
    {
      name: 'Die (outer)',
      items: [
        { kind: 'clipGroup', clip: die.geometry, items: [{ kind: 'group', opacity: 0.3, isolated: true, items: [die] }] },
        {
          kind: 'raster',
          width: 2,
          height: 1,
          bounds: { x: mm(10), y: mm(20), width: mm(30), height: mm(10) },
          color: { space: 'cmyk', samples: new Uint8Array([0, 0, 0, 255, 0, 0, 0, 0]) },
          alpha: new Uint8Array([255, 0]),
        },
      ],
    },
  ],
  lastModified: date,
};

describe('native layer round trips', () => {
  it('writes the same native bytes after reading its own output', () => {
    const first = writeNative(model);
    expect(md5(first.bytes).toHex()).toBe('64f624591449fc135af3ed2dd984c697');
    const read = readNative(first.bytes, date);
    const second = writeNative(read.document);
    expect(second.bytes).toStrictEqual(first.bytes);
    expect(read.skipped).toStrictEqual([]);
  });

  it('reads the model after native-number rounding and default materialization', () => {
    const read = readNative(writeNative(model).bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(model));
  });

  // Each model differs from `model` in one field that every other round trip leaves at its default or symmetric value.
  const fill: PathItem = { kind: 'path', geometry: { subpaths: [outline] }, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
  const variants = [
    { name: 'a bleed that differs on every side', variant: { ...model, bleed: { top: 1, right: 2, bottom: 3, left: 4 } } },
    {
      name: 'overprinting fills and strokes',
      variant: {
        ...model,
        layers: [
          {
            name: 'Overprint',
            items: [
              { ...fill, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, overprint: true } },
              { ...die, stroke: { ...cut, overprint: true } },
              { ...fill, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, overprint: true }, stroke: cut },
            ],
          },
        ],
      },
    },
    { name: 'a custom layer colour', variant: { ...model, layers: [{ name: 'Coloured', color: [1, 2, 3], items: [die] }] } },
    {
      name: 'a smooth line anchor',
      variant: {
        ...model,
        layers: [
          {
            name: 'Smooth',
            items: [
              {
                ...fill,
                geometry: {
                  subpaths: [
                    {
                      start: [10, 10],
                      segments: [
                        { kind: 'line', to: [20, 10], anchor: 'smooth' },
                        { kind: 'line', to: [20, 20] },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  ] as const satisfies Array<{ name: string; variant: IllustratorDocument }>;

  it.each(variants)('round trips $name', ({ variant }) => {
    const first = writeNative(variant);
    const read = readNative(first.bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(variant));
    expect(writeNative(read).bytes).toStrictEqual(first.bytes);
  });

  it('round trips layer and item locks', () => {
    const locked: IllustratorDocument = {
      ...model,
      layers: [
        { name: 'Locked hidden', visible: false, locked: true, items: [die] },
        { name: 'Objects', items: [{ ...die, locked: true }, die] },
      ],
    };
    const read = readNative(writeNative(locked).bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(locked));
    expect(read.layers[0]).toMatchObject({ locked: true });
    expect(read.layers[1]?.items.map(item => item.locked)).toStrictEqual([true, false]);
  });

  it('round trips a white plate that overprints the design under it', () => {
    const plate = { kind: 'raster', width: 2, height: 1, bounds: { x: 0, y: 0, width: 2, height: 1 }, alpha: Uint8Array.of(255, 40) } as const;
    const color = { space: 'spot', spot: { name: 'White', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } } } as const;
    const document: IllustratorDocument = {
      artboards: [{ width: 10, height: 10 }],
      lastModified: date,
      layers: [
        {
          name: 'White',
          items: [
            { ...plate, color: { ...color, overprint: true } },
            { ...plate, color },
          ],
        },
      ],
    };
    const { document: read } = readIllustratorPdf(writeIllustratorPdf(document));
    expect(read).toStrictEqual(normalizeModel(document));
  });

  it('round trips raster, group, and clip group locks', () => {
    const locked: IllustratorDocument = {
      ...model,
      layers: [
        {
          name: 'Objects',
          items: [
            { kind: 'clipGroup', locked: true, clip: die.geometry, items: [{ kind: 'group', locked: true, items: [die] }] },
            {
              kind: 'raster',
              locked: true,
              width: 1,
              height: 1,
              bounds: { x: 1, y: 2, width: 3, height: 4 },
              color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) },
              alpha: Uint8Array.of(255),
            },
          ],
        },
      ],
    };
    expect(readNative(writeNative(locked).bytes, date).document).toStrictEqual(normalizeModel(locked));
  });

  // ISO 32000-1:2008, 11.3.5, Tables 136 and 137, less the four whose native code is not confirmed.
  it.each(
    (
      ['Normal', 'Multiply', 'Screen', 'Overlay', 'ColorDodge', 'ColorBurn', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity'] as const
    ).flatMap(blendMode => [true, false].map(isolated => ({ blendMode, isolated }))),
  )('reads a group under $blendMode at opacity 0.4, isolated $isolated, back from a written PDF', ({ blendMode, isolated }) => {
    // A path after the group and a clipping group around a second one, so that what follows the group reads back as written too.
    const blended: IllustratorDocument = {
      ...model,
      layers: [
        {
          name: 'Blended',
          items: [
            { kind: 'group', opacity: 0.4, isolated, blendMode, items: [die] },
            die,
            { kind: 'clipGroup', clip: die.geometry, items: [{ kind: 'group', opacity: 0.4, isolated, blendMode, items: [die] }] },
          ],
        },
      ],
    };
    const read = readIllustratorPdf(writeIllustratorPdf(blended));
    expect(read.document).toStrictEqual(normalizeModel(blended));
    expect(read.skipped).toStrictEqual([]);
  });

  it('round trips compound paths and compound clips under both fill rules', () => {
    const hole: Subpath = {
      start: [mm(15), mm(10)],
      segments: [
        { kind: 'quadratic', control: [mm(20), mm(20)], to: [mm(25), mm(10)], anchor: 'smooth' },
        { kind: 'line', to: [mm(15), mm(10)] },
      ],
    };
    const piece: Subpath = {
      start: [mm(40), mm(5)],
      segments: [
        { kind: 'line', to: [mm(60), mm(5)] },
        { kind: 'line', to: [mm(50), mm(25)] },
      ],
    };
    const evenOdd: PathGeometry = { subpaths: [outline, hole, piece], fillRule: 'evenodd' };
    const nonzero: PathGeometry = { subpaths: [outline, hole] };
    const compound: IllustratorDocument = {
      ...model,
      layers: [
        {
          name: 'Compound',
          items: [
            { ...die, geometry: nonzero },
            { kind: 'path', locked: true, geometry: evenOdd, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } }, stroke: cut },
            { kind: 'clipGroup', clip: evenOdd, items: [{ kind: 'clipGroup', clip: nonzero, items: [{ ...die, geometry: evenOdd }] }] },
            { kind: 'clipGroup', clip: { subpaths: [hole], fillRule: 'evenodd' }, items: [die] },
          ],
        },
      ],
    };
    const first = writeNative(compound);
    const read = readNative(first.bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(compound));
    expect(writeNative(read).bytes).toStrictEqual(first.bytes);
  });

  it('offsets every subpath of a compound path by the native origin', () => {
    const inner: Subpath = {
      start: [10, 20],
      segments: [
        { kind: 'line', to: [30, 20] },
        { kind: 'line', to: [20, 40] },
      ],
    };
    const compound: IllustratorDocument = { ...model, layers: [{ name: 'Die', items: [{ ...die, geometry: { subpaths: [outline, inner] } }] }] };
    // The artboard is 70 mm, 198.4251968504 pt, tall.
    expect(moves(writeNative(compound).bytes)).toStrictEqual(['14.1732283465 14.1732283465', '10 20']);
    expect(moves(writeNative(compound, { nativeOrigin: 'artboard-top-left' }).bytes)).toStrictEqual(['14.1732283465 -184.2519685039', '10 -178.4251968504']);
  });
});

describe('native origin on read', () => {
  const hole: Subpath = {
    start: [mm(15), mm(10)],
    segments: [
      { kind: 'curve', control1: [mm(18), mm(18)], control2: [mm(22), mm(18)], to: [mm(25), mm(10)] },
      { kind: 'line', to: [mm(15), mm(10)] },
    ],
  };
  const compound: IllustratorDocument = {
    ...model,
    layers: [
      ...model.layers,
      {
        name: 'Compound',
        items: [
          { ...die, geometry: { subpaths: [outline, hole], fillRule: 'evenodd' } },
          { kind: 'clipGroup', clip: { subpaths: [outline, hole] }, items: [die] },
        ],
      },
    ],
  };

  it('reads artboard-bottom-left native coordinates back exactly', () => {
    const first = writeNative(compound, { nativeOrigin: 'artboard-bottom-left' });
    const read = readNative(first.bytes, date);
    expect(read.nativeOrigin).toBe('artboard-bottom-left');
    expect(read.document).toStrictEqual(normalizeModel(compound));
    expect(writeNative(read.document).bytes).toStrictEqual(first.bytes);
  });

  it('reads artboard-top-left native coordinates back as model coordinates within one tenth-decimal unit', () => {
    const first = writeNative(compound, { nativeOrigin: 'artboard-top-left' });
    const read = readNative(first.bytes, date);
    expect(read.nativeOrigin).toBe('artboard-top-left');
    // The native copy keeps y minus the artboard height and the header keeps the height, each rounded to ten decimals, so adding them back can land one unit off.
    expect(numberDeviation(read.document, normalizeModel(compound))).toBeLessThan(1.5e-10);
    expect(read.document.layers[2]?.items[0]).toMatchObject({ geometry: { subpaths: [{ start: [14.1732283465, 14.1732283465] }, {}], fillRule: 'evenodd' } });
    expect(writeNative(read.document, { nativeOrigin: 'artboard-top-left' }).bytes).toStrictEqual(first.bytes);
  });
});

const placedModel = (raster: RasterItem): IllustratorDocument => ({
  artboards: [{ width: 100, height: 100 }],
  layers: [{ name: 'Image', items: [raster] }],
  lastModified: date,
});

describe('rasters placed by a matrix', () => {
  const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
  const ramp = Uint8Array.of(0, 51, 102, 153, 204, 255);
  const colours = [
    { colour: 'CMYK', color: (raster: RasterItem): RasterItem['color'] => raster.color },
    { colour: 'spot', color: (): RasterItem['color'] => ({ space: 'spot', spot: gold, samples: ramp }) },
    { colour: 'process-swatch', color: (): RasterItem['color'] => ({ space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples: ramp }) },
  ] as const;
  const cases = MATRIX_PLACEMENT_NAMES.flatMap(name =>
    (['artboard-bottom-left', 'artboard-top-left'] as const).flatMap(nativeOrigin =>
      (['pdf', 'illustrator-17'] as const).flatMap(compatibility => colours.map(({ colour, color }) => ({ name, nativeOrigin, compatibility, colour, color }))),
    ),
  );

  it.each(cases)(
    'reads a $colour raster placed $name back from $nativeOrigin data at compatibility $compatibility',
    ({ name, nativeOrigin, compatibility, color }) => {
      const raster = cornerRaster(MATRIX_PLACEMENTS[name]);
      const written = placedModel({ ...raster, color: color(raster) });
      const read = readIllustratorPdf(writeIllustratorPdf(written, { nativeOrigin, compatibility }));
      expect(read.document).toStrictEqual(normalizeModel(written));
      expect(read.skipped).toStrictEqual([]);
    },
  );

  // The fixtures with whole-number tokens read back as given, and the upright one as the bounds it fills.
  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)('reads the placements back exactly from %s data', nativeOrigin => {
    const placements = MATRIX_PLACEMENT_NAMES.filter(name => name !== 'turned30').map(name => {
      const item = readNative(writeNative(placedModel(cornerRaster(MATRIX_PLACEMENTS[name])), { nativeOrigin }).bytes, date).document.layers[0]?.items[0];
      return item?.kind === 'raster' ? (item.matrix ?? item.bounds) : undefined;
    });
    expect(placements).toStrictEqual([
      { x: 40, y: 50, width: 30, height: 12 },
      [-30, 0, 0, 12, 70, 50],
      [30, 0, 0, -12, 40, 62],
      [0, 30, -12, 0, 52, 50],
      [0, -30, 12, 0, 40, 80],
      [30, 0, 8, 12, 40, 50],
    ]);
  });

  // The reader's matrix [T0·W T1·W T2·H T3·H x − T2·H y − T3·H] of the stored tokens writes them back unchanged.
  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)('rewrites the same %s native bytes for any matrix with area', async nativeOrigin => {
    const entry = fc.double({ min: -60, max: 60, noNaN: true });
    const placement = fc
      .record({
        pixels: fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 })),
        matrix: fc.tuple(entry, entry, entry, entry, fc.double({ min: -100, max: 200, noNaN: true }), fc.double({ min: -100, max: 200, noNaN: true })),
      })
      .filter(({ pixels: [width, height], matrix }) => !rasterWithoutArea(matrix, { width, height }));
    await fc.assert(
      fc.property(placement, ({ pixels: [width, height], matrix }) => {
        const raster: RasterItem = {
          kind: 'raster',
          width,
          height,
          matrix,
          color: { space: 'cmyk', samples: new Uint8Array(width * height * 4).fill(40) },
          alpha: new Uint8Array(width * height).fill(255),
        };
        const first = writeNative(placedModel(raster), { nativeOrigin });
        const read = readNative(first.bytes, date);
        expect(read.skipped).toStrictEqual([]);
        expect(comparison(writeNative(read.document, { nativeOrigin }).bytes, first.bytes)).toStrictEqual([first.bytes.byteLength, -1]);
      }),
    );
  });
});

const black: Paint = { kind: 'process', cmyk: [0, 0, 0, 1] };
const board = (items: ReadonlyArray<Item>): IllustratorDocument => ({
  artboards: [{ width: 100, height: 100 }],
  layers: [{ name: 'Art', items: [...items] }],
  lastModified: date,
});

const encodeName = (name: string): Uint8Array => new TextEncoder().encode(name);
const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean =>
  haystack.some((_, start) => needle.every((byte, index) => haystack[start + index] === byte));
const colorantBytes = (spot: SpotColor): Uint8Array => spot.nameBytes ?? encodeName(spot.name);
const spotAlternate = { space: 'cmyk', components: [0, 1, 0, 0] } as const;
const namedSpot = (name: string): SpotColor => ({ name, alternate: spotAlternate });
const byteNamedSpot = (name: string, nameBytes: Uint8Array): SpotColor => ({ name, nameBytes, alternate: spotAlternate });
const spotArtwork = (spot: SpotColor): ReadonlyArray<Item> => {
  const paint = { kind: 'spot', spot } as const;
  return [
    { ...die, fill: { paint }, stroke: { width: 1, paint } },
    {
      kind: 'raster',
      width: 1,
      height: 1,
      bounds: { x: 4, y: 5, width: 6, height: 7 },
      color: { space: 'spot', spot, samples: Uint8Array.of(128) },
      alpha: Uint8Array.of(255),
    },
  ];
};
const pageNames = (pdf: Uint8Array): ReadonlyArray<Uint8Array> =>
  listColorants(loadDocument(pdf)).flatMap(page => page.colorants.map(colorant => colorant.name));
const spotAlternates = (pdf: Uint8Array) =>
  listColorants(loadDocument(pdf)).flatMap(page => page.colorants.map(({ name, alternates }) => ({ name, alternates })));

it('round trips RGB spot fills and strokes with their native CMYK components and swatches', () => {
  const fillSpot: SpotColor = {
    name: 'Apricot Glaze',
    alternate: { space: 'rgb', nativeCmyk: [0.061234567891234, 0.192, 0.0000000317, 0.473], components: [0.582, 0.746, 0.953] },
  };
  const strokeSpot: SpotColor = {
    name: 'Iris Ink',
    alternate: { space: 'rgb', nativeCmyk: [0.035, 0.168, 0.291, 0.452], components: [0.639, 0.78123456789123, 0.867] },
  };
  const model = board([
    {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [3, 7],
            segments: [
              { kind: 'line', to: [37, 7] },
              { kind: 'line', to: [21, 29] },
            ],
          },
        ],
      },
      fill: { paint: { kind: 'spot', spot: fillSpot, tint: 0.625 } },
      stroke: { paint: { kind: 'spot', spot: strokeSpot, tint: 0.1875 }, width: 2 },
    },
  ]);
  const pdf = writeIllustratorPdf(model);
  const expected = createDocument();
  const expectedFill = expected.separation({ name: fillSpot.name, alternate: rgb(0.582, 0.746, 0.953) });
  const expectedStroke = expected.separation({ name: strokeSpot.name, alternate: rgb(0.639, 0.78123, 0.867) });
  expected.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(40)) }).draw(content => {
    content.fillColor(expectedFill, 0.625);
    content.strokeColor(expectedStroke, 0.1875);
    content.path(p => p.rect(3, 7, 34, 22));
    content.fillAndStroke('nonzero');
  });
  expect(spotAlternates(pdf)).toStrictEqual(spotAlternates(expected.save().toBytes()));
  const result = readIllustratorPdf(pdf);
  expect(result.document).toStrictEqual(normalizeModel(model));
  expect(result.skipped).toStrictEqual([]);
  const native = new TextDecoder().decode(result.native);
  expect(native.match(/(?:^|\r)[^\r]* X[xX](?=\r)/gu)?.map(line => line.trim())).toStrictEqual([
    '0.0612345679 0.192 0.0000000317 0.473 0.582 0.746 0.953 (Apricot Glaze) 0 1 Xx',
    '0.035 0.168 0.291 0.452 0.639 0.7812345679 0.867 (Iris Ink) 0 1 Xx',
    '0.0612345679 0.192 0.0000000317 0.473 0.582 0.746 0.953 (Apricot Glaze) 0.375 1 Xx',
    '0.035 0.168 0.291 0.452 0.639 0.7812345679 0.867 (Iris Ink) 0.8125 1 XX',
  ]);
  expect(native).toContain(
    '%%DocumentCustomColors: (Apricot Glaze)\r%%+ (Iris Ink)\r%%RGBCustomColor: 0.582 0.746 0.953 (Apricot Glaze)\r%%+ 0.639 0.7812345679 0.867 (Iris Ink)\r',
  );
  expect(writeNative(result.document).bytes).toStrictEqual(result.native);
});

describe('registration', () => {
  it('reads registration fills and strokes at tints 0, 0.3 and 1 under a localized name beside a spot fill, leaving nothing out', () => {
    const tints = [0, 0.3, 1];
    const model: IllustratorDocument = {
      ...board([
        ...tints.map((tint): Item => ({ kind: 'path', geometry: { subpaths: [outline] }, fill: { paint: { kind: 'registration', tint } } })),
        ...tints.map((tint): Item => ({ kind: 'path', geometry: { subpaths: [outline] }, stroke: { paint: { kind: 'registration', tint }, width: 0.25 } })),
        {
          kind: 'path',
          geometry: { subpaths: [outline] },
          fill: { paint: { kind: 'spot', spot: { name: '特色', alternate: { space: 'cmyk', components: [0, 0.5, 1, 0] } } } },
        },
      ]),
      registrationName: '[レジストレーション]',
    };
    const result = readIllustratorPdf(writeIllustratorPdf(model));
    expect(result.document).toStrictEqual(normalizeModel(model));
    expect(result.document.registrationName).toBe('[レジストレーション]');
    expect(result.skipped).toStrictEqual([]);
  });
});

describe('spot colour names', () => {
  it('preserves the bytes in path fills, strokes, raster colorants and PDF Separations', () => {
    // Split the high byte range so both names fit into the PDF name limit.
    const high = Uint8Array.from({ length: 128 }, (_, index) => index + 0x80);
    const punctuation = String.raw`Plate #28/(A)\ B`;
    const unicode = 'Étiquette 表💡';
    const limit = '#'.repeat(127);
    const utf8Limit = namedSpot(`A${'é'.repeat(63)}`);
    const cases = [
      { input: namedSpot(punctuation), expected: namedSpot(punctuation) },
      { input: namedSpot(unicode), expected: namedSpot(unicode) },
      { input: byteNamedSpot(punctuation, encodeName(punctuation)), expected: namedSpot(punctuation) },
      { input: byteNamedSpot(unicode, encodeName(unicode)), expected: namedSpot(unicode) },
      ...[
        byteNamedSpot('�'.repeat(64), high.slice(0, 64)),
        byteNamedSpot('�'.repeat(64), high.slice(64)),
        byteNamedSpot('������A', Uint8Array.of(1, 9, 10, 13, 31, 127, 65)),
      ].map(spot => ({ input: spot, expected: spot })),
      { input: byteNamedSpot(limit, encodeName(limit)), expected: namedSpot(limit) },
      { input: utf8Limit, expected: utf8Limit },
    ];
    const written = cases.map(({ input }) => writeIllustratorPdf(board(spotArtwork(input))));
    expect(written.map(pageNames)).toStrictEqual(cases.map(({ input }) => [colorantBytes(input)]));
    const reads = written.map(pdf => readIllustratorPdf(pdf));
    expect(reads.map(read => read.skipped)).toStrictEqual(cases.map(() => []));
    expect(reads.map(read => read.document)).toStrictEqual(cases.map(({ expected }) => normalizeModel(board(spotArtwork(expected)))));
    expect(reads.map(({ document, native }) => comparison(writeNative(document).bytes, native))).toStrictEqual(
      reads.map(({ native }) => [native.byteLength, -1]),
    );
  });

  it('round trips a leading byte order mark and U+FFFD as UTF-8 spot names without nameBytes', () => {
    const names = ['\uFEFFAll', '\uFFFD'];
    const model = board(names.flatMap(name => spotArtwork(namedSpot(name))));
    const pdf = writeIllustratorPdf(model);
    const { document } = readIllustratorPdf(pdf);
    expect(document).toStrictEqual(normalizeModel(model));
    expect(pageNames(pdf)).toStrictEqual(names.map(encodeName));
  });

  it('writes a Shift_JIS page colorant beside the UTF-8 native name, as Illustrator saves it, and reads both back', () => {
    // As measured in files saved by Illustrator on a Japanese system: the page names each colorant in Shift_JIS, and every native position holds the name in UTF-8.
    const navyShiftJis = Uint8Array.of(0x82, 0x6d, 0x82, 0x81, 0x82, 0x96, 0x82, 0x99);
    const rubyShiftJis = Uint8Array.of(0x82, 0x71, 0x82, 0x95, 0x82, 0x82, 0x82, 0x99);
    const navy: SpotColor = {
      name: 'Ｎａｖｙ',
      nameBytes: navyShiftJis,
      alternate: { space: 'rgb', components: [0, 0, 1], nativeCmyk: [0.9243763089, 0.7461814284, 0, 0] },
    };
    const ruby: SpotColor = { name: 'Ｒｕｂｙ', nameBytes: rubyShiftJis, alternate: { space: 'cmyk', components: [0, 1, 1, 0] } };
    expect([...encodeName(navy.name)]).toStrictEqual([0xef, 0xbc, 0xae, 0xef, 0xbd, 0x81, 0xef, 0xbd, 0x96, 0xef, 0xbd, 0x99]);
    expect([...encodeName(ruby.name)]).toStrictEqual([0xef, 0xbc, 0xb2, 0xef, 0xbd, 0x95, 0xef, 0xbd, 0x82, 0xef, 0xbd, 0x99]);
    const model = board([...spotArtwork(ruby), { ...die, stroke: { width: 1, paint: { kind: 'spot', spot: navy } } }]);
    const pdf = writeIllustratorPdf(model);
    expect(pageNames(pdf)).toStrictEqual([navyShiftJis, rubyShiftJis]);
    const result = readIllustratorPdf(pdf);
    const nameLines = new TextDecoder()
      .decode(result.native)
      .split('\r')
      .filter(line => /Ｎａｖｙ|Ｒｕｂｙ|\\[0-7]{3}/u.test(line));
    expect(nameLines).toStrictEqual([
      '%%DocumentCustomColors: (Ｎａｖｙ)',
      '%%+ (Ｒｕｂｙ)',
      '%%CMYKCustomColor: 0 1 1 0 (Ｒｕｂｙ)',
      '%%RGBCustomColor: 0 0 1 (Ｎａｖｙ)',
      '0.9243763089 0.7461814284 0 0 0 0 1 (Ｎａｖｙ) 0 1 Xx',
      '(Ｎａｖｙ)',
      '0 1 1 0 (Ｒｕｂｙ) 0 x',
      '(Ｒｕｂｙ)',
      '0 1 1 0 (Ｒｕｂｙ) 0 x',
      '0 1 1 0 (Ｒｕｂｙ) 0 X',
      '0 1 1 0 (Ｒｕｂｙ) 0 x',
      '1 [0 1 1 0 /DeviceCMYK (Ｒｕｂｙ) /Separation] XC',
      '0.9243763089 0.7461814284 0 0 0 0 1 (Ｎａｖｙ) 0 1 XX',
    ]);
    expect([navyShiftJis, rubyShiftJis].map(bytes => containsBytes(result.native, bytes))).toStrictEqual([false, false]);
    expect(result.document).toStrictEqual(normalizeModel(model));
    const again = writeIllustratorPdf(result.document);
    expect(pageNames(again)).toStrictEqual([navyShiftJis, rubyShiftJis]);
    expect(comparison(readIllustratorPdf(again).native, result.native)).toStrictEqual([result.native.byteLength, -1]);
  });
});
const placed = (width: number, height: number, bounds: RasterBounds): Item => ({
  kind: 'raster',
  width,
  height,
  bounds,
  color: { space: 'cmyk', samples: new Uint8Array(4 * width * height) },
  alpha: new Uint8Array(width * height),
});
const boundsLines = (bytes: Uint8Array): Array<string> =>
  new TextDecoder()
    .decode(bytes)
    .split('\r')
    .filter(line => line.startsWith('%%BoundingBox:') || line.startsWith('%%HiResBoundingBox:'));

describe('native header bounds from stored numbers', () => {
  // Each model stores a number the native copy rounds, and each header is the bounding box of the numbers the artwork lines store.
  const cases = [
    {
      // The native copy stores the per-pixel scale 1/3 as 0.3333333333, so three pixels span 0.9999999999.
      case: 'a raster whose per-pixel scale has more than ten decimals',
      model: board([
        {
          kind: 'raster',
          width: 3,
          height: 1,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          color: { space: 'cmyk', samples: new Uint8Array(12) },
          alpha: new Uint8Array(3),
        },
      ]),
      bottomLeft: ['%%BoundingBox: 0 0 1 1', '%%HiResBoundingBox: 0 0 0.9999999999 1'],
      topLeft: ['%%BoundingBox: 0 -100 1 -99', '%%HiResBoundingBox: 0 -100 0.9999999999 -99'],
    },
    {
      // A stroke width of 4e-11 is stored as 0, so the stroke adds nothing to the bounds of the line it strokes, where the unrounded width would put the integer box one point beyond it on every side.
      case: 'a stroke narrower than the stored precision',
      model: board([
        { kind: 'path', geometry: { subpaths: [{ start: [10, 10], segments: [{ kind: 'line', to: [20, 10] }] }] }, stroke: { paint: black, width: 4e-11 } },
      ]),
      bottomLeft: ['%%BoundingBox: 10 10 20 10', '%%HiResBoundingBox: 10 10 20 10'],
      topLeft: ['%%BoundingBox: 10 -90 20 -90', '%%HiResBoundingBox: 10 -90 20 -90'],
    },
    {
      // The width 1.00000000004 is stored as 1, so the miter tip at (60, 20) lies 0.5 / sin(atan(1 / 5)) = 2.54950975679… beyond it and those at (10, 10) and (10, 30) reach y = 9.39009804864… and 30.60990195135…, where the unrounded width would put the left edge and the tip at (60, 20) a stored unit further out.
      case: 'a triangle whose miter joins follow its stored width',
      model: board([
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [10, 10],
                segments: [
                  { kind: 'line', to: [60, 20] },
                  { kind: 'line', to: [10, 30] },
                ],
              },
            ],
          },
          stroke: { paint: black, width: 1.00000000004 },
        },
      ]),
      bottomLeft: ['%%BoundingBox: 9 9 63 31', '%%HiResBoundingBox: 9.5 9.3900980486 62.5495097568 30.6099019514'],
      topLeft: ['%%BoundingBox: 9 -91 63 -69', '%%HiResBoundingBox: 9.5 -90.6099019514 62.5495097568 -69.3900980486'],
    },
    {
      // The stored width 3.0000000001 reaches 1.50000000005 either side of the line, half a stored unit beyond the whole numbers 40 and 43, so both boxes take the edge beyond it.
      case: 'a stroke that ends half a stored unit beyond a whole number',
      model: board([
        {
          kind: 'path',
          geometry: { subpaths: [{ start: [41.5, 10], segments: [{ kind: 'line', to: [41.5, 20] }] }] },
          stroke: { paint: black, width: 3.0000000001 },
        },
      ]),
      bottomLeft: ['%%BoundingBox: 39 8 44 22', '%%HiResBoundingBox: 39.9999999999 8.4999999999 43.0000000001 21.5000000001'],
      topLeft: ['%%BoundingBox: 39 -92 44 -78', '%%HiResBoundingBox: 39.9999999999 -91.5000000001 43.0000000001 -78.4999999999'],
    },
    {
      // The quadratic is written as a cubic whose controls, two thirds of the way from each end to the quadratic's control, are stored as (0, 22.2122395833) and (0, 25.5026041667); the top of that stored cubic lies at 19.55607943085.
      case: 'a quadratic whose cubic controls fall at thirds',
      model: board([
        {
          kind: 'path',
          geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'quadratic', control: [0, 33.318359375], to: [0, 9.87109375] }] }] },
          fill: { paint: black },
        },
      ]),
      bottomLeft: ['%%BoundingBox: 0 0 0 20', '%%HiResBoundingBox: 0 0 0 19.5560794309'],
      topLeft: ['%%BoundingBox: 0 -100 0 -80', '%%HiResBoundingBox: 0 -100 0 -80.4439205691'],
    },
    {
      // The stored scale 0.07 times 100 pixels is exactly 7, which binary multiplication makes 7.000000000000001.
      case: 'a raster whose stored scale times its pixels is a whole width',
      model: board([placed(100, 1, { x: 0, y: 0, width: 7, height: 1 })]),
      bottomLeft: ['%%BoundingBox: 0 0 7 1', '%%HiResBoundingBox: 0 0 7 1'],
      topLeft: ['%%BoundingBox: 0 -100 7 -99', '%%HiResBoundingBox: 0 -100 7 -99'],
    },
    {
      // The stored top 0.3 less three pixels at the stored scale 0.1 is exactly 0, which binary arithmetic makes a little below 0.
      case: 'a raster whose stored top less its height is a whole bottom',
      model: board([placed(1, 3, { x: 0, y: 0, width: 1, height: 0.3 })]),
      bottomLeft: ['%%BoundingBox: 0 0 1 1', '%%HiResBoundingBox: 0 0 1 0.3'],
      topLeft: ['%%BoundingBox: 0 -100 1 -99', '%%HiResBoundingBox: 0 -100 1 -99.7'],
    },
    {
      // The stored scale 1.1 times 50 pixels from x = 5 ends at exactly 60, which binary arithmetic puts a little beyond it, and likewise the bottom at y = 1.
      case: 'a raster placed at whole edges with a stored scale of 1.1',
      model: board([placed(50, 50, { x: 5, y: 1, width: 55, height: 55 })]),
      bottomLeft: ['%%BoundingBox: 5 1 60 56', '%%HiResBoundingBox: 5 1 60 56'],
      topLeft: ['%%BoundingBox: 5 -99 60 -44', '%%HiResBoundingBox: 5 -99 60 -44'],
    },
    {
      // With no art the boxes are the artboard as the header stores it: 100 mm is 283.46456692913… pt, stored as 283.4645669291, and 70.00000000004 is stored as 70.
      case: 'an artboard with no art',
      model: { artboards: [{ width: mm(100), height: 70.00000000004 }], layers: [{ name: 'Art', items: [] }], lastModified: date },
      bottomLeft: ['%%BoundingBox: 0 0 284 70', '%%HiResBoundingBox: 0 0 283.4645669291 70'],
      topLeft: ['%%BoundingBox: 0 -70 284 0', '%%HiResBoundingBox: 0 -70 283.4645669291 0'],
    },
  ] as const satisfies Array<{ case: string; model: IllustratorDocument; bottomLeft: Array<string>; topLeft: Array<string> }>;

  it.each(cases)('writes the bounds of $case as stored and rewrites them unchanged', ({ model, bottomLeft, topLeft }) => {
    for (const [nativeOrigin, expected] of [
      ['artboard-bottom-left', bottomLeft],
      ['artboard-top-left', topLeft],
    ] as const) {
      const first = writeNative(model, { nativeOrigin }).bytes;
      expect(boundsLines(first)).toStrictEqual(expected);
      expect(comparison(writeNative(readNative(first, date).document, { nativeOrigin }).bytes, first)).toStrictEqual([first.byteLength, -1]);
    }
  });
});

// On a 100 × 100 artboard the canvas ends at x = 8242, where a raster two points wide from x = 8240 ends.
const edgeRaster = (pixels: number): IllustratorDocument =>
  board([
    {
      kind: 'raster',
      width: pixels,
      height: 1,
      bounds: { x: 8240, y: 0, width: 2, height: 1 },
      color: { space: 'cmyk', samples: new Uint8Array(4 * pixels) },
      alpha: new Uint8Array(pixels),
    },
  ]);

describe('rewriting at the canvas edge', () => {
  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)('rewrites the same %s bytes for a raster whose stored scale is exact', nativeOrigin => {
    const first = writeNative(edgeRaster(2), { nativeOrigin }).bytes;
    expect(writeNative(readNative(first, date).document, { nativeOrigin }).bytes).toStrictEqual(first);
  });

  // Three pixels store the scale 0.6666666667, so the raster read back is 2.0000000001 wide and ends beyond the canvas.
  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)(
    'refuses to rewrite under %s a raster whose stored scale ends it beyond the canvas',
    nativeOrigin => {
      const read = readNative(writeNative(edgeRaster(3), { nativeOrigin }).bytes, date).document;
      expect(() => writeNative(read, { nativeOrigin })).toThrow(ValidationError);
      expect(() => writeNative(read, { nativeOrigin })).toThrow(/canvas/u);
    },
  );
});

interface NumberDomain {
  readonly real: (min: number, max: number) => fc.Arbitrary<number>;
  readonly quadratics: boolean;
  /** Draws the numbers the native header and document data derive values from, the artboard size, its bleed, the process colour components and the layer and group opacities, which default to `real`. */
  readonly derived?: (min: number, max: number) => fc.Arbitrary<number>;
}

// Adding 0 turns a generated -0 into 0, which the native copy cannot tell apart.
const anyNumbers: NumberDomain = { real: (min, max) => fc.double({ min, max, noNaN: true }).map(value => value + 0), quadratics: true };
// Multiples of 1/1024 have at most ten decimals, so the native copy stores them exactly and nothing rounds on the way; a quadratic is left out because raising it to a cubic puts its controls at thirds.
const nativeNumbers: NumberDomain = { real: (min, max) => fc.integer({ min: min * 1024, max: max * 1024 }).map(value => value / 1024), quadratics: false };

// Any geometry, stroke width, raster placement or tint, with the numbers the header and document data derive values from kept at native precision.
const anyArtworkNumbers: NumberDomain = { ...anyNumbers, derived: nativeNumbers.real };

const lockField = fc.option(fc.boolean(), { nil: undefined }).map(locked => (locked === undefined ? {} : { locked }));
const anchorField = fc.option(fc.constantFrom<Anchor>('corner', 'smooth'), { nil: undefined }).map(anchor => (anchor === undefined ? {} : { anchor }));
const overprintField = fc.option(fc.boolean(), { nil: undefined }).map(overprint => (overprint === undefined ? {} : { overprint }));
// The closing field and the stroke style fields, each absent, at its default or at another value; the dash lengths and phase are numbers the native copy stores exactly.
const closedField = fc.option(fc.boolean(), { nil: undefined }).map(closed => (closed === undefined ? {} : { closed }));
const dashNumber = (min: number): fc.Arbitrary<number> => fc.integer({ min, max: 9 * 1024 }).map(value => value / 1024);
const styleFields = fc.record(
  {
    cap: fc.constantFrom<LineCap>('butt', 'round', 'projecting'),
    join: fc.constantFrom<LineJoin>('miter', 'round', 'bevel'),
    miterLimit: fc.constantFrom(1, 2.5, 10),
    dash: fc.oneof(fc.constant({ array: [], phase: 0 }), fc.record({ array: fc.array(dashNumber(1), { minLength: 1, maxLength: 4 }), phase: dashNumber(0) })),
  },
  { requiredKeys: [] },
);
// One alternate per spot name, because the model refuses one name with two alternates.
const spotArbitrary = fc.constantFrom<SpotColor>(
  { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } },
  { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } },
);

// Any code point but a C0 control, U+007F or a surrogate, with the literal string's delimiters and escape drawn often.
const titleCharacter = fc.oneof(
  fc.constantFrom('(', ')', '\\', '%', ' '),
  fc
    .integer({ min: 0x20, max: 0x10_ff_ff })
    .filter(code => code !== 0x7f && (code < 0xd8_00 || code > 0xdf_ff))
    .map(code => String.fromCodePoint(code)),
);
const titleArbitrary = fc.string({ unit: titleCharacter, maxLength: 12 });

// Models over the supported grammar: paths of lines, curves and quadratics, compound paths under both fill rules, clip groups, groups, CMYK and spot rasters, locks, overprint, bleeds and layer colours.
const modelsFrom = ({ real, quadratics, derived = real }: NumberDomain): fc.Arbitrary<IllustratorDocument> => {
  const unit = real(0, 1);
  const coordinate = real(0, 100);
  const point = fc.tuple(coordinate, coordinate);
  const line = fc.tuple(point, anchorField).map(([to, anchor]): Segment => ({ kind: 'line', to, ...anchor }));
  const curve = fc
    .tuple(point, point, point, anchorField)
    .map(([control1, control2, to, anchor]): Segment => ({ kind: 'curve', control1, control2, to, ...anchor }));
  const quadratic = fc.tuple(point, point, anchorField).map(([control, to, anchor]): Segment => ({ kind: 'quadratic', control, to, ...anchor }));
  const segment = quadratics ? fc.oneof(line, curve, quadratic) : fc.oneof(line, curve);
  const subpathArbitrary = fc
    .tuple(point, fc.array(segment, { minLength: 1, maxLength: 4 }), closedField)
    .map(([start, segments, closed]): Subpath => ({ start, segments, ...closed }));
  const geometryArbitrary = fc
    .tuple(fc.array(subpathArbitrary, { minLength: 1, maxLength: 3 }), fc.option(fc.constantFrom<FillRule>('nonzero', 'evenodd'), { nil: undefined }))
    .map(([subpaths, fillRule]): PathGeometry => (fillRule === undefined ? { subpaths } : { subpaths, fillRule }));
  const paintArbitrary: fc.Arbitrary<Paint> = fc.oneof(
    fc.tuple(derived(0, 1), derived(0, 1), derived(0, 1), derived(0, 1)).map((cmyk): Paint => ({ kind: 'process', cmyk })),
    fc
      .tuple(spotArbitrary, fc.option(unit, { nil: undefined }))
      .map(([spot, tint]): Paint => (tint === undefined ? { kind: 'spot', spot } : { kind: 'spot', spot, tint })),
    fc.option(unit, { nil: undefined }).map((tint): Paint => (tint === undefined ? { kind: 'registration' } : { kind: 'registration', tint })),
  );
  const fillArbitrary = fc.tuple(paintArbitrary, overprintField).map(([paint, overprint]): Fill => ({ paint, ...overprint }));
  const strokeArbitrary = fc
    .tuple(paintArbitrary, real(0, 10), overprintField, styleFields)
    .map(([paint, width, overprint, style]): Stroke => ({ paint, width, ...overprint, ...style }));
  const pathArbitrary = fc
    .tuple(geometryArbitrary, fillArbitrary, fc.option(strokeArbitrary, { nil: undefined }), fc.boolean(), lockField)
    .map(([geometry, fill, stroke, filled, locked]): PathItem => {
      if (stroke === undefined) {
        return { kind: 'path', geometry, fill, ...locked };
      }
      return filled ? { kind: 'path', geometry, fill, stroke, ...locked } : { kind: 'path', geometry, stroke, ...locked };
    });
  const rasterArbitrary = fc.tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 3 })).chain(([width, height]) =>
    fc
      .tuple(
        // The native copy stores the per-pixel scale, so the placement is drawn as a scale for every pixel count.
        fc.record({ x: coordinate, y: coordinate, scaleX: real(0.25, 16), scaleY: real(0.25, 16) }),
        fc.oneof(
          fc.uint8Array({ minLength: width * height * 4, maxLength: width * height * 4 }).map((samples): RasterItem['color'] => ({ space: 'cmyk', samples })),
          fc
            .tuple(spotArbitrary, fc.option(fc.uint8Array({ minLength: width * height, maxLength: width * height }), { nil: undefined }))
            .map(([spot, samples]): RasterItem['color'] => (samples === undefined ? { space: 'spot', spot } : { space: 'spot', spot, samples })),
        ),
        fc.uint8Array({ minLength: width * height, maxLength: width * height }),
        lockField,
      )
      .map(([{ x, y, scaleX, scaleY }, color, alpha, locked]): RasterItem => ({
        kind: 'raster',
        width,
        height,
        bounds: { x, y, width: scaleX * width, height: scaleY * height },
        color,
        alpha,
        ...locked,
      })),
  );
  const itemArbitrary = (depth: number): fc.Arbitrary<Item> => {
    if (depth === 0) {
      return fc.oneof(pathArbitrary, rasterArbitrary);
    }
    const children = fc.array(itemArbitrary(depth - 1), { minLength: 1, maxLength: 2 });
    return fc.oneof(
      pathArbitrary,
      rasterArbitrary,
      fc
        .record({ items: children, opacity: derived(0, 1), isolated: fc.boolean(), locked: fc.boolean() }, { requiredKeys: ['items'] })
        .map((fields): Item => ({ kind: 'group', ...fields })),
      fc.tuple(geometryArbitrary, children, lockField).map(([clip, items, locked]): Item => ({ kind: 'clipGroup', clip, items, ...locked })),
    );
  };
  const layerArbitrary = fc.record(
    {
      visible: fc.boolean(),
      locked: fc.boolean(),
      opacity: derived(0, 1),
      color: fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      items: fc.array(itemArbitrary(2), { maxLength: 3 }),
    },
    { requiredKeys: ['items'] },
  );
  const artboardArbitrary = fc.record(
    {
      width: derived(100, 1000),
      height: derived(100, 1000),
      name: fc.constantFrom('Board', 'Sheet (front)'),
    },
    { requiredKeys: ['width', 'height'] },
  );
  return fc.record(
    {
      artboards: artboardArbitrary.map(artboard => [artboard]),
      bleed: fc.oneof(derived(0, 20), fc.record({ top: derived(0, 20), right: derived(0, 20), bottom: derived(0, 20), left: derived(0, 20) })),
      layers: fc
        .array(layerArbitrary, { minLength: 1, maxLength: 3 })
        .map(layers => layers.map((layer, index) => ({ ...layer, name: `Layer ${String(index)}` }))),
      lastModified: fc.constant(date),
      title: titleArbitrary,
      registrationName: fc.constantFrom('[Registration]', '[レジストレーション]', 'Passer (1)'),
    },
    { requiredKeys: ['artboards', 'layers', 'lastModified'] },
  );
};

const geometry = (value: PathGeometry): PathGeometry => ({
  ...value,
  subpaths: value.subpaths.map(({ start, segments, closed }) => (closed === false ? { start, segments, closed } : { start, segments })),
});

// Removes every closing and stroke style field that holds its default.
const withoutDefaultFields = (items: ReadonlyArray<Item>): Array<Item> =>
  items.map((item): Item => {
    if (item.kind === 'path') {
      if (item.stroke === undefined) {
        return { ...item, geometry: geometry(item.geometry) };
      }
      const { cap = 'butt', join = 'miter', miterLimit = 10, dash, ...rest } = item.stroke;
      const style = {
        ...(cap === 'butt' ? null : { cap }),
        ...(join === 'miter' ? null : { join }),
        ...(miterLimit === 10 ? null : { miterLimit }),
        ...(dash === undefined || dash.array.length === 0 ? null : { dash }),
      };
      return { ...item, geometry: geometry(item.geometry), stroke: { ...rest, ...style } };
    }
    if (item.kind === 'clipGroup') {
      return { ...item, clip: geometry(item.clip), items: withoutDefaultFields(item.items) };
    }
    return item.kind === 'group' ? { ...item, items: withoutDefaultFields(item.items) } : item;
  });

describe('properties', () => {
  it('round trips colorant bytes whose names differ into a model that validates', async () => {
    const bytes = fc.array(fc.integer({ min: 1, max: 255 }), { minLength: 1, maxLength: 127 }).map(values => Uint8Array.from(values));
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const spotNames = fc.oneof(
      bytes.filter(name => !['All', 'None'].includes(decoder.decode(name))),
      fc
        .string({ unit: titleCharacter, minLength: 1, maxLength: 127 })
        .filter(name => name !== 'All' && name !== 'None')
        .map(encodeName)
        .filter(name => name.length <= 127),
    );
    // The native copy names a spot by its decoded name, so colorants whose bytes decode to one name are one swatch there, which the writer refuses.
    const decodedName = (nameBytes: Uint8Array): string =>
      Array.from(decoder.decode(nameBytes), character => (character < ' ' || character === '\u007f' ? '�' : character)).join('');
    await fc.assert(
      fc.property(fc.uniqueArray(spotNames, { minLength: 2, maxLength: 2, selector: decodedName }), names => {
        const spots = names.map(nameBytes => {
          const name = decodedName(nameBytes);
          return encodeName(name).toHex() === nameBytes.toHex() ? namedSpot(name) : byteNamedSpot(name, nameBytes);
        });
        const model = board(spots.flatMap(spotArtwork));
        const pdf = writeIllustratorPdf(model);
        const { document } = readIllustratorPdf(pdf);
        expect(document).toStrictEqual(normalizeModel(model));
        expect(() => {
          validateDocument(document);
        }).not.toThrow();
        expect(pageNames(pdf).map(name => name.toHex())).toStrictEqual(names.map(name => name.toHex()).toSorted());
      }),
    );
  });

  // The closing and stroke style fields leave the output as it is without them when they hold their defaults.
  it('writes the same bytes whether the closing and stroke style fields are absent or hold their defaults', async () => {
    await fc.assert(
      fc.property(modelsFrom(nativeNumbers), generated => {
        const bare = { ...generated, layers: generated.layers.map(layer => ({ ...layer, items: withoutDefaultFields(layer.items) })) };
        const expected = writeIllustratorPdf(bare);
        expect(comparison(writeIllustratorPdf(generated), expected)).toStrictEqual([expected.byteLength, -1]);
        expect(readNative(writeNative(bare).bytes, date).document).toStrictEqual(normalizeModel(generated));
      }),
    );
  });

  it('reads every generated model back as its normalized form, which the model accepts, leaving nothing out', async () => {
    await fc.assert(
      fc.property(modelsFrom(anyNumbers), generated => {
        const { document: read, skipped } = readNative(writeNative(generated).bytes, date);
        expect(read).toStrictEqual(normalizeModel(generated));
        expect(skipped).toStrictEqual([]);
        expect(() => {
          validateDocument(read);
        }).not.toThrow();
      }),
    );
  });

  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)(
    'rewrites the same %s native bytes from a model at native precision it reads',
    async nativeOrigin => {
      await fc.assert(
        fc.property(modelsFrom(nativeNumbers), generated => {
          const first = writeNative(generated, { nativeOrigin });
          const read = readNative(first.bytes, date);
          expect(read.nativeOrigin).toBe(nativeOrigin);
          expect(comparison(writeNative(read.document, { nativeOrigin }).bytes, first.bytes)).toStrictEqual([first.bytes.byteLength, -1]);
        }),
      );
    },
  );

  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)('rewrites the same %s native bytes from any artwork it reads', async nativeOrigin => {
    await fc.assert(
      fc.property(modelsFrom(anyArtworkNumbers), generated => {
        const first = writeNative(generated, { nativeOrigin });
        expect(comparison(writeNative(readNative(first.bytes, date).document, { nativeOrigin }).bytes, first.bytes)).toStrictEqual([
          first.bytes.byteLength,
          -1,
        ]);
      }),
    );
  });
});

const fractionalValue = (from: number, to: number): fc.Arbitrary<number> => fc.integer({ min: from * 1e8, max: to * 1e8 }).map(units => units / 1e8);
const point = (from: number, to: number): fc.Arbitrary<readonly [number, number]> =>
  fc.tuple(fc.double({ min: from, max: to, noNaN: true }), fc.double({ min: from, max: to, noNaN: true }));
const box = (x: number, y: number, width: number, height: number): Subpath => ({
  start: [x, y],
  segments: [
    { kind: 'line', to: [x + width, y] },
    { kind: 'line', to: [x + width, y + height] },
    { kind: 'line', to: [x, y + height] },
  ],
});
const sliver = (x: number, y: number): Subpath => ({
  start: [x, y],
  segments: [
    { kind: 'line', to: [x + 0.7072, y + 0.7072] },
    { kind: 'line', to: [x - 50, y + 50] },
  ],
});
const firstFill = (document: IllustratorDocument<Uint8Array>): Fill | undefined => {
  const [item] = document.layers[0]?.items ?? [];
  return item?.kind === 'path' ? item.fill : undefined;
};

describe('gradient fills', () => {
  // A 100 pt artboard centres the canvas of 16,383 pt per axis on it, from −8141 to 8242.
  const [low, high] = canvasRange(100);
  const unit = fc.double({ min: 0, max: 1, noNaN: true });
  const component = fc.integer({ min: 0, max: 10_000 }).map(units => units / 10_000);
  const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
  const sky: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } };
  const stopColor: fc.Arbitrary<GradientStopColor> = fc.oneof(
    // Components at native precision, since a component that rounds to 0 is listed as a process plate before the write and not after it.
    fc.tuple(component, component, component, component).map(cmyk => ({ kind: 'process', cmyk }) as const),
    fc.tuple(fc.constantFrom(gold, sky), unit).map(([spot, tint]) => ({ kind: 'spot', spot, tint }) as const),
  );
  const stops: fc.Arbitrary<ReadonlyArray<GradientStop>> = fc
    .array(fc.tuple(unit, fc.option(fc.double({ min: 0.13, max: 0.87, noNaN: true }), { nil: undefined }), stopColor), { minLength: 2, maxLength: 5 })
    .map(entries => {
      const offsets = entries.map(([offset]) => offset).toSorted((left, right) => left - right);
      return entries.map(([, midpoint, color], index): GradientStop => {
        const offset = offsets[index] ?? 0;
        return midpoint === undefined || index === entries.length - 1 ? { offset, color } : { offset, midpoint, color };
      });
    });
  // A right triangle with legs of at least 2 pt is at least √2 pt wide along any ramp, and lines and cubics follow it anywhere on the canvas.
  const outline: fc.Arbitrary<Subpath> = fc
    .record({
      corner: point(low, high - 100),
      leg: fc.double({ min: 2, max: 100, noNaN: true }),
      rest: fc.array(
        fc.oneof(
          point(low, high).map(to => ({ kind: 'line', to }) as const),
          fc
            .tuple(point(low, high), point(low, high), point(low, high))
            .map(([control1, control2, to]) => ({ kind: 'curve', control1, control2, to }) as const),
        ),
        { maxLength: 3 },
      ),
      closed: fc.boolean(),
    })
    .map(({ corner: [x, y], leg, rest, closed }) => ({
      start: [x, y],
      segments: [{ kind: 'line', to: [x + leg, y] }, { kind: 'line', to: [x, y + leg] }, ...rest],
      closed,
    }));
  const end = fc.tuple(fractionalValue(low, high), fractionalValue(low, high));
  const randomShape = fc.record({ subpath: outline, start: end, end }).filter(({ start, end: finish }) => start[0] !== finish[0] || start[1] !== finish[1]);
  // A narrow path along a ramp whose ends lie at far corners of the canvas, and a path across the whole canvas.
  const EXTREMES = [
    { subpath: box(0, 0, 1e-10, 1), start: [low, 1] as const, end: [high, 1] as const },
    { subpath: box(0, 0, 1, 50), start: [low, 0] as const, end: [high, 0] as const },
    { subpath: box(high - 1, 0, 1, 50), start: [high, 3] as const, end: [low, 3] as const },
    { subpath: box(0, 0, 1, 50), start: [high, 0] as const, end: [low, 0.0001] as const },
    { subpath: box(low, low, high - low, high - low), start: [low, low] as const, end: [high, high] as const },
    // A thin triangle under a diagonal ramp across the canvas in both directions.
    { subpath: sliver(0, 0), start: [low, low] as const, end: [high, high] as const },
    { subpath: sliver(0, 0), start: [high, high] as const, end: [low, low] as const },
    { subpath: sliver(8000, 8000), start: [low, low] as const, end: [high, high] as const },
    { subpath: sliver(-8000, -8000), start: [high, high] as const, end: [low, low] as const },
    { subpath: box(low, low, high - low, high - low), start: [0, 0] as const, end: [0.0001, 0.0002] as const },
  ];
  const extremes = fc.constantFrom(...EXTREMES);

  const shaded = fc.record({
    shape: fc.oneof(randomShape, extremes),
    stops,
    name: fc.option(fc.constantFrom('Ramp', 'Ｒａｍｐ'), { nil: undefined }),
  });

  it.each([
    { nativeOrigin: 'artboard-bottom-left', compared: (document: IllustratorDocument<Uint8Array>) => document },
    // Under the top-left origin a path point can come back one unit of its last digit off, as for any path, but the canonical ramp is unchanged.
    { nativeOrigin: 'artboard-top-left', compared: firstFill },
  ] as const)(
    'reads every gradient back from $nativeOrigin data as its normalized form and writes the same bytes again',
    async ({ nativeOrigin, compared }) => {
      await fc.assert(
        fc.property(shaded, ({ shape: { subpath, start, end: finish }, stops: list, name }) => {
          const gradient = { shape: { kind: 'linear', start, end: finish }, stops: list, ...(name === undefined ? null : { name }) } as const;
          const model = board([{ kind: 'path', geometry: { subpaths: [subpath] }, fill: { paint: { kind: 'gradient', gradient } } }]);
          validateDocument(model);
          const first = writeNative(model, { nativeOrigin });
          const read = readNative(first.bytes, date);
          expect(compared(read.document)).toStrictEqual(compared(normalizeModel(model)));
          expect(read.skipped).toStrictEqual([]);
          expect(comparison(writeNative(read.document, { nativeOrigin }).bytes, first.bytes)).toStrictEqual([first.bytes.byteLength, -1]);
        }),
      );
    },
  );

  // Shifting this parallelogram changes the last digit of its projected extent.
  it.each([842, 595])('preserves the written projections under a top-left origin on an artboard %i pt high', height => {
    const subpath: Subpath = {
      start: [13.0581, 4.5945],
      segments: [
        { kind: 'line', to: [13.6581, 5.3945] },
        { kind: 'line', to: [-2.3419, 17.3945] },
        { kind: 'line', to: [-2.9419, 16.5945] },
      ],
    };
    const stops: ReadonlyArray<GradientStop> = [
      { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
      { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    ];
    const model: IllustratorDocument = {
      ...board([
        {
          kind: 'path',
          geometry: { subpaths: [subpath] },
          fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'linear', start: [13.0581, 4.5945], end: [43.0581, 44.5945] }, stops } } },
        },
      ]),
      artboards: [{ width: 100, height }],
    };
    validateDocument(model);
    const first = writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes;
    const read = readNative(first, date).document;
    expect(firstFill(read)).toStrictEqual(firstFill(normalizeModel(model)));
    expect(writeNative(read, { nativeOrigin: 'artboard-top-left' }).bytes).toStrictEqual(first);
  });

  it.each(['artboard-bottom-left', 'artboard-top-left'] as const)('reads extreme gradients from %s data with the same displacement', nativeOrigin => {
    const stops: ReadonlyArray<GradientStop> = [
      { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
      { offset: 1, color: { kind: 'spot', spot: sky, tint: 0.3 } },
    ];
    const ends = EXTREMES.map(({ subpath, start, end: finish }) => {
      const model = board([
        {
          kind: 'path',
          geometry: { subpaths: [subpath] },
          fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'linear', start, end: finish }, stops } } },
        },
      ]);
      const first = writeNative(model, { nativeOrigin });
      const read = readNative(first.bytes, date).document;
      expect(writeNative(read, { nativeOrigin }).bytes).toStrictEqual(first.bytes);
      const fill = firstFill(read);
      const shape = fill?.paint.kind === 'gradient' ? fill.paint.gradient.shape : undefined;
      return shape?.kind === 'linear'
        ? [Number(shape.end[0]) - Number(shape.start[0]), Number(shape.end[1]) - Number(shape.start[1])].map(value => Math.round(value * 1e8))
        : undefined;
    });
    expect(ends).toStrictEqual(EXTREMES.map(({ start, end: finish }) => [Math.round((finish[0] - start[0]) * 1e8), Math.round((finish[1] - start[1]) * 1e8)]));
  });
});
