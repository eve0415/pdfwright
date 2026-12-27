import type { Plate, PlateFile } from '../../../../scripts/plateOracle.ts';
import type { AffineMatrix } from '../geometry/transform.ts';
import type { Item, PathGeometry } from '../model/illustratorDocument.ts';
import type { PagePlacement } from './pageItems.ts';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { readPlate, renderGsCmykPixel, renderPlates } from '../../../../scripts/plateOracle.ts';
import { labelCffProgram, labelTrueTypeProgram } from '../testing/labelFonts.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

// The design, a page of 100 by 100 points in DeviceCMYK and a Separation whose tint transform is linear from no ink, the colours whose plates renderers draw the same from the source and the converted page: a clip, two fills, a CMYK image with a soft mask, a Separation image and an image mask, each image's samples differing by row and column so that a wrong turn or mirror moves ink.
const GOLD = '[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 1>>]';
const hex = (values: ReadonlyArray<number>): string => `${values.map(value => value.toString(16).padStart(2, '0')).join('')}>`;
const ramp = (components: number, scale: number): Array<number> =>
  Array.from({ length: 16 }, (_, pixel) => Array.from({ length: components }, (_, component) => (pixel * scale + component * 40) % 256)).flat();
const DESIGN_CONTENT = [
  '5 5 90 90 re W n',
  '0.2 0.6 0 0 k 10 10 40 30 re f',
  '/S cs 0.5 scn 50 10 40 30 re f',
  'q 40 0 0 40 10 50 cm /I Do Q',
  'q 30 0 0 30 55 55 cm /J Do Q',
  'q 0 0 0 1 k 10 0 0 10 85 85 cm /M Do Q',
].join('\n');
const DESIGN_RESOURCES = `/ColorSpace<</S ${GOLD}>>/XObject<</I 5 0 R/J 6 0 R/M 7 0 R>>`;
const designObjects = (): ReadonlyArray<{ readonly number: number; readonly body: string }> => [
  {
    number: 5,
    body: streamBody(
      `/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace/DeviceCMYK/SMask 8 0 R`,
      hex(ramp(4, 13)),
    ),
  },
  { number: 6, body: streamBody(`/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace${GOLD}`, hex(ramp(1, 17))) },
  { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/ImageMask true', hex([0x30, 0x60, 0xc0, 0x90])) },
  {
    number: 8,
    body: streamBody(
      '/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace/DeviceGray',
      hex(ramp(1, 16).map(value => 255 - value)),
    ),
  },
];

interface Design {
  readonly content: string;
  readonly resources: string;
  readonly objects: () => ReadonlyArray<{ readonly number: number; readonly body: string }>;
}
const IMAGES: Design = { content: DESIGN_CONTENT, resources: DESIGN_RESOURCES, objects: designObjects };

// The design as a page of its own, whose objects are numbered from 5.
const designPage = ({ content, resources, objects }: Design): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
        { number: 4, body: streamBody('', content) },
        ...objects(),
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

// Upright, turned a quarter anticlockwise, mirrored across and turned a half, each clipped to its outline on a sheet of 400 by 300 points.
const placement = (
  matrix: AffineMatrix,
  box: readonly [number, number, number, number],
): PagePlacement & { readonly box: readonly [number, number, number, number] } => ({
  matrix,
  clip: rectangle(...box),
  box,
});
const PLACEMENTS = [
  placement([1, 0, 0, 1, 20, 20], [20, 20, 120, 120]),
  placement([0, 1, -1, 0, 260, 20], [160, 20, 260, 120]),
  placement([-1, 0, 0, 1, 380, 20], [280, 20, 380, 120]),
  placement([-1, 0, 0, -1, 120, 280], [20, 180, 120, 280]),
];

const numbers = (values: AffineMatrix): string => values.map(String).join(' ');

// The sheet as the source draws it: the design as a form XObject, object 99, drawn once for each placement under the clip of its outline.
const sourceSheet = ({ content, resources, objects }: Design): Uint8Array => {
  const draws = PLACEMENTS.map(({ matrix, box: [left, bottom, right, top] }) => {
    return `q ${String(left)} ${String(bottom)} ${String(right - left)} ${String(top - bottom)} re W n ${numbers(matrix)} cm /P Do Q`;
  });
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 300]/Contents 4 0 R/Resources<</XObject<</P 99 0 R>>>>>>' },
        { number: 4, body: streamBody('', draws.join('\n')) },
        ...objects(),
        { number: 99, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${resources}>>`, content) },
      ],
    },
  ]).bytes;
};

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });

const PLATES = ['Cyan', 'Magenta', 'Yellow', 'Black', 'Gold'];

// Whether some pixel of `plate` within one pixel of (x, y), across or down, holds within `tolerance` of `ink`.
const near = (plate: Plate, x: number, y: number, ink: number, tolerance: number): boolean => {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const u = x + dx;
      const v = y + dy;
      if (u >= 0 && v >= 0 && u < plate.width && v < plate.height && Math.abs(plate.inkAt(u, v) - ink) <= tolerance) {
        return true;
      }
    }
  }
  return false;
};

// The pixels of each plate whose ink no pixel of the other render within one pixel holds within `tolerance`, either way round, and the ink each render puts on the plate in all. Ghostscript takes an edge of an image that crosses a pixel into that pixel or not depending on whether the image is drawn upright or turned or mirrored, so an edge of a sample can lie one pixel apart in the two renders; a sample drawn in the wrong place lies a sample, 15 to 20 pixels here, apart.
const compare = async (
  source: ReadonlyArray<PlateFile>,
  converted: ReadonlyArray<PlateFile>,
  tolerance: number,
): Promise<Record<string, { readonly differing: number; readonly ink: readonly [number, number] }>> => {
  const result: Record<string, { readonly differing: number; readonly ink: readonly [number, number] }> = {};
  for (const name of PLATES) {
    const bytes = new TextEncoder().encode(name);
    const [left, right] = await Promise.all([readPlate(source, bytes), readPlate(converted, bytes)]);
    expect([right.width, right.height]).toStrictEqual([left.width, left.height]);
    let differing = 0;
    let leftInk = 0;
    let rightInk = 0;
    for (let y = 0; y < left.height; y++) {
      for (let x = 0; x < left.width; x++) {
        const a = left.inkAt(x, y);
        const b = right.inkAt(x, y);
        leftInk += a;
        rightInk += b;
        if (!near(right, x, y, a, tolerance) || !near(left, x, y, b, tolerance)) {
          differing++;
        }
      }
    }
    result[name] = { differing, ink: [leftInk, rightInk] };
  }
  return result;
};

// Converts four placements of the design, writes them on a sheet of 400 by 300 points, and separates its visible page and the source sheet with Ghostscript at 150 dpi, giving what `compare` gives for the plates; it expects nothing refused or approximated.
const separated = async (design: Design, tolerance = 2): Promise<Awaited<ReturnType<typeof compare>>> => {
  const { placements } = convertPageToItems(loadDocument(designPage(design)), 0, { placements: PLACEMENTS });
  expect(placements.map(({ refused, approximated }) => [refused, approximated])).toStrictEqual(PLACEMENTS.map(() => [[], []]));
  const items = placements.flatMap(({ item }): Array<Item> => (item === undefined ? [] : [item]));
  const converted = writeIllustratorPdf({ artboards: [{ width: 400, height: 300 }], layers: [{ name: 'Sheet', items }], lastModified: date });
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-converted-sheet-'));
  try {
    const sourceFile = path.join(directory, 'source.pdf');
    const convertedFile = path.join(directory, 'converted.pdf');
    await writeFile(sourceFile, sourceSheet(design));
    await writeFile(convertedFile, converted);
    const sourcePlates = await renderPlates(sourceFile, path.join(directory, 'source'), true, 150);
    const convertedPlates = await renderPlates(convertedFile, path.join(directory, 'converted'), true, 150);
    return await compare(sourcePlates, convertedPlates, tolerance);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

// A design of outlined text: TrueType l, o and = in DeviceCMYK, filled and stroked in render mode 2; CFF あ, a square with a counter and a cubic side, in Gold at tint 0.5; and a rectangle clipped by TrueType o in render mode 7.
const WIDTHS = Array.from({ length: 120 - 32 + 1 }, (_, at) =>
  String(
    new Map([
      [0x3d, 500],
      [0x6c, 375],
      [0x6f, 437.5],
    ]).get(at + 32) ?? 0,
  ),
).join(' ');
const TEXT: Design = {
  content: [
    '0 0.6 0 0.2 k 0 0 1 0 K BT /T 36 Tf 2 Tr 10 60 Td (lo=) Tj ET',
    '/S cs 0.5 scn BT /C 40 Tf 10 10 Td <0001> Tj ET',
    'q BT /T 64 Tf 7 Tr 55 10 Td (o) Tj ET 0.8 0 0 0 k 50 5 45 45 re f Q',
  ].join('\n'),
  resources: `/ColorSpace<</S ${GOLD}>>/Font<</T 5 0 R/C 8 0 R>>`,
  objects: () => [
    {
      number: 5,
      body: `<</Type/Font/Subtype/TrueType/BaseFont/Label/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 120/Widths[${WIDTHS}]/FontDescriptor 6 0 R>>`,
    },
    { number: 6, body: '<</Type/FontDescriptor/FontName/Label/Flags 32/Ascent 800/Descent -200/FontFile2 7 0 R>>' },
    { number: 7, body: streamBody('', latin1Text(labelTrueTypeProgram())) },
    { number: 8, body: '<</Type/Font/Subtype/Type0/BaseFont/LabelCff/Encoding/Identity-H/DescendantFonts[9 0 R]>>' },
    {
      number: 9,
      body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/LabelCff/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 10 0 R/DW 625>>',
    },
    { number: 10, body: '<</Type/FontDescriptor/FontName/LabelCff/Flags 4/Ascent 800/Descent -200/FontFile3 11 0 R>>' },
    { number: 11, body: streamBody('/Subtype/OpenType', latin1Text(labelCffProgram())) },
  ],
};

// On yellow, a cyan fill with a magenta stroke painted by one operator at one alpha constant, with neither, both and the fill alone overprinting, and at ca 0.5 under an opaque stroke, each stroke wide enough to show what lies under its inner half.
const FILL_AND_STROKE: Design = {
  content: [
    '0 0 1 0 k 5 5 90 90 re f 1 0 0 0 k 0 1 0 0 K 10 w',
    'q /Half gs 15 15 20 70 re B Q',
    'q /Over gs 45 15 15 28 re B Q',
    'q /FillOver gs 45 57 15 28 re B Q',
    'q /Opaque gs 72 15 12 70 re B Q',
    '/S cs 1 scn 90 0 10 10 re f',
  ].join('\n'),
  resources: `/ColorSpace<</S ${GOLD}>>/ExtGState<</Half<</ca 0.5/CA 0.5>>/Over<</ca 0.5/CA 0.5/OP true/op true/OPM 1>>/FillOver<</ca 0.5/CA 0.5/OP false/op true/OPM 1>>/Opaque<</ca 0.5/CA 1>>>>`,
  objects: () => [],
};

// On cyan, an isolated group of a magenta fill and an overprinting black and an overprinting Gold one across it, and the same paints in a group that is not isolated.
const ISOLATED_OVERPRINT: Design = {
  content: '1 0 0 0 k 5 5 90 90 re f 0 0 1 0 k 0 0 5 5 re f /Isolated Do q 1 0 0 1 45 0 cm /Shared Do Q',
  resources: '/XObject<</Isolated 5 0 R/Shared 6 0 R>>',
  objects: () =>
    [
      { number: 5, isolated: true },
      { number: 6, isolated: false },
    ].map(({ number, isolated }) => ({
      number,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</ColorSpace<</S ${GOLD}>>/ExtGState<</O<</OP true/op true/OPM 1>>>>>>/Group<</S/Transparency/I ${String(isolated)}>>`,
        '0 1 0 0 k 10 10 15 80 re f /O gs 0 0 0 1 k 15 15 30 30 re f /S cs 1 scn 15 55 30 30 re f',
      ),
    })),
};

// On magenta, a cyan and a Gold fill in Multiply across an edge of it, a group in Screen of a black fill and one in Multiply over it, and an isolated group in Normal in which a cyan fill multiplies with a yellow one alone; above them, a black image with a soft mask in Hue over half of a fill of four inks.
const BLENDED: Design = {
  content: [
    '0 0.8 0 0 k 5 5 90 60 re f',
    'q /M gs 0.6 0.4 0 0 k 10 40 20 40 re f /S cs 0.5 scn 35 40 20 40 re f Q',
    'q /N gs /Group Do Q',
    '/Isolated Do',
    '0.2 0.8 0.3 0.4 k 60 85 30 10 re f q /H gs 20 0 0 10 65 85 cm /Soft Do Q',
  ].join('\n'),
  resources: `/ColorSpace<</S ${GOLD}>>/ExtGState<</M<</BM/Multiply>>/N<</BM/Screen/ca 0.75>>/H<</BM/Hue>>>>/XObject<</Group 5 0 R/Isolated 6 0 R/Soft 7 0 R>>`,
  objects: () => [
    ...[
      { number: 5, entries: '', content: '0 0 0 0.7 k 60 40 20 40 re f /M gs 0.5 0 0 0 k 60 50 10 10 re f' },
      { number: 6, entries: '/I true', content: '0 0 0.6 0 k 10 10 40 20 re f /M gs 0.9 0 0.5 0 k 30 10 40 10 re f' },
    ].map(({ number, entries, content }) => ({
      number,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</ExtGState<</M<</BM/Multiply>>>>>>/Group<</S/Transparency/CS/DeviceCMYK${entries}>>`,
        content,
      ),
    })),
    {
      number: 7,
      body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceCMYK/SMask 8 0 R', '000000ff>'),
    },
    { number: 8, body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '80>') },
  ],
};

// A slanted axial shading that does not extend filling a path, a radial one in tints of Gold filling a path with a hole, and one sh paints under a skewing matrix with a curved range and a jump.
const SHADED: Design = {
  content: ['/Pattern cs /A scn 5 5 m 95 10 l 60 45 l h f', '/R scn 5 50 40 45 re 15 60 10 10 re f*', 'q 1 0.2 -0.3 1 70 50 cm 0 0 25 40 re W n /S sh Q'].join(
    '\n',
  ),
  resources: [
    `/Pattern<</A<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[20 5 70 30]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0 0]/C1[0 0.5 1 0.2]/N 1>>>>>>`,
    `/R<</PatternType 2/Shading<</ShadingType 3/ColorSpace${GOLD}/Coords[25 72 0 25 72 25]/Function<</FunctionType 2/Domain[0 1]/C0[0.1]/C1[1]/N 1>>/Extend[true true]>>>>>>`,
    '/Shading<</S<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 25 0]/Extend[true true]/Function<</FunctionType 3/Domain[0 1]/Bounds[0.5]/Encode[0 1 0 1]',
    '/Functions[<</FunctionType 2/Domain[0 1]/C0[0 1 0 0]/C1[0 0 0 0.8]/N 2.4>><</FunctionType 2/Domain[0 1]/C0[1 0 0 0]/C1[0 0 1 0]/N 1>>]>>>>>>',
  ].join(''),
  objects: () => [],
};

// On yellow, under a graphics state of `state`, a cyan fill whose stroke is in the colour of a tiling pattern of `cell`, whose content finds a state H of `own`, an image with a soft mask and a pattern, its cell a magenta square.
const SQUARE = '0 1 0 0 k 0 0 8 8 re f';
const tiledStroke = (painting: string, { state, own = '', cell }: { readonly state: string; readonly own?: string; readonly cell: string }): Design => ({
  content: `0 0 1 0 k 0 0 100 100 re f 1 0 0 0 k /Pattern CS /P SCN 12 w /G gs ${painting}`,
  resources: `/Font<</T 5 0 R>>/ExtGState<</G<<${state}>>>>/Pattern<</P 12 0 R>>`,
  objects: () => [
    ...TEXT.objects(),
    {
      number: 12,
      body: streamBody(
        `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 8 8]/XStep 8/YStep 8/Resources<</ExtGState<</H<<${own}>>>>/XObject<</Soft 14 0 R>>/Pattern<</Q 13 0 R>>>>`,
        cell,
      ),
    },
    { number: 13, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 8 8]/XStep 8/YStep 8/Resources<<>>', SQUARE) },
    {
      number: 14,
      body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceCMYK/SMask 15 0 R', '00ff0000>'),
    },
    {
      number: 15,
      body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '80>'),
    },
  ],
});

describe('convertPageToItems render oracle', () => {
  // ISO 32000-1:2008, 11.7.4.4: where the stroke knocks the fill out, the two are not what a fill and a stroke after it by an operator of its own are, so the fill is left out with the stroke.
  it.each([
    { state: '/ca 1/CA 0.5', cell: SQUARE, kept: false },
    { state: '/ca 1/CA 0', cell: SQUARE, kept: false },
    { state: '/ca 0.5/CA 0.5', cell: SQUARE, kept: false },
    { state: '/ca 0.5/CA 1', cell: SQUARE, kept: true },
    { state: '/ca 0.5/CA 1', own: '/ca 0.5', cell: `/H gs ${SQUARE}`, kept: false },
    { state: '/ca 0.5/CA 1', own: '/BM/Multiply', cell: `/H gs ${SQUARE}`, kept: false },
    { state: '/ca 0.5/CA 1', own: '/ca 0.5', cell: '/H gs /Pattern cs /Q scn 0 0 8 8 re f', kept: false },
    { state: '/ca 0.5/CA 1', cell: 'q 8 0 0 8 0 0 cm /Soft Do Q', kept: false },
    { state: '/ca 1/CA 1/OP true/op true/OPM 1', own: '/ca 0.5', cell: `/H gs ${SQUARE}`, kept: true },
    { state: '/ca 1/CA 0.5', cell: '', kept: true },
    { state: '/ca 1/CA 0.5', cell: SQUARE, kept: false, text: true },
    { state: '/ca 1/CA 1', own: '/ca 0.5', cell: `/H gs ${SQUARE}`, kept: true, text: true },
  ])(
    'keeps the fill under a stroke in a tiling pattern only where Ghostscript paints the two as two operators do: $state, own $own, cell $cell, text $text',
    async ({ kept, text = false, ...tiled }) => {
      // The inner half of the stroke at the left side of the square, and of the l.
      const one = text ? 'BT /T 160 Tf 2 Tr 20 0 Td (l) Tj ET' : '20 20 60 60 re B';
      const two = text ? 'BT /T 160 Tf 0 Tr 20 0 Td (l) Tj 1 Tr 1 0 0 1 20 0 Tm (l) Tj ET' : '20 20 60 60 re f 20 20 60 60 re S';
      const [x, y] = text ? [53, 50] : [23, 50];
      const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-tiled-stroke-'));
      try {
        const pixels: Array<string> = [];
        for (const [name, painting] of Object.entries({ one, two })) {
          const file = path.join(directory, `${name}.pdf`);
          await writeFile(file, designPage(tiledStroke(painting, tiled)));
          const pixel = await renderGsCmykPixel(file, path.join(directory, `${name}.tif`), x, y);
          pixels.push(pixel.join(' '));
        }
        const [converted] = convertPageToItems(loadDocument(designPage(tiledStroke(one, tiled))), 0, {
          placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 100, 100) }],
        }).placements;
        expect([converted?.item?.items.length, pixels[0] === pixels[1]]).toStrictEqual([kept ? 2 : 1, kept]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('converts a sheet of four placements of a design whose visible page Ghostscript separates at 150 dpi as it separates the source sheet', async () => {
    const measured = await separated(IMAGES);
    for (const name of PLATES) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });

  it('converts a sheet of outlined TrueType and CFF text, filled, stroked and clipping, which Ghostscript separates at 150 dpi as it separates the source sheet', async () => {
    const measured = await separated(TEXT);
    for (const name of ['Cyan', 'Magenta', 'Yellow', 'Black', 'Gold']) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });

  it('converts a fill and a stroke of one operator at an alpha constant below 1 to plates on which the stroke knocks the fill out as it does in the source', async () => {
    const measured = await separated(FILL_AND_STROKE);
    for (const name of ['Cyan', 'Magenta', 'Yellow', 'Gold']) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });

  it('converts paints and groups in Multiply and Screen to plates on which they mix with what they mix with in the source', async () => {
    const measured = await separated(BLENDED);
    for (const name of PLATES) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });

  // Ghostscript draws a shading in strips of one colour each, whose steps the two pages place differently, so the ink of a pixel is compared within 6 of 255.
  it('converts axial and radial shadings to gradients whose plates run as the source does', async () => {
    const measured = await separated(SHADED, 6);
    for (const name of PLATES) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });

  it('converts overprinting paints in an isolated group to plates on which the group knocks out the page as it does in the source', async () => {
    const measured = await separated(ISOLATED_OVERPRINT);
    for (const name of PLATES) {
      expect(measured[name]?.ink[0]).toBeGreaterThan(0);
    }
    expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
  });
});
