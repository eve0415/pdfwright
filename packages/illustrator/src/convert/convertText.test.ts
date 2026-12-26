import type { ClipGroup, Coordinate, Item, PathGeometry, PathItem, Point, Segment } from '../model/illustratorDocument.ts';
import type { ConvertPageToItemsOptions, PageItems, PagePlacement, RefusedConstruct } from './convertPageToItems.ts';
import type { TestObject } from '@pdfwright/core/testing';

import { ResourceLimitError, createBudget, loadDocument, pdfDate } from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../../core/src/testing/syntheticTrueType.ts';
import { readIllustratorPdf } from '../read/readIllustratorPdf.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import { labelCffProgram, labelTrueTypeProgram } from '../testing/labelFonts.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

interface SourcePage {
  readonly content: string;
  /** The page's fonts and further resources, `FONTS` by default. */
  readonly resources?: string;
  /** The page's own objects, numbered from 5, `TEXT_OBJECTS` by default. */
  readonly objects?: ReadonlyArray<TestObject>;
}

// A one-page PDF of 200 by 100 points: the catalog is object 1, the page tree 2, the page 3 and its content 4.
const sourcePdf = ({ content, resources = FONTS, objects = TEXT_OBJECTS }: SourcePage): Uint8Array =>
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

// The widths of codes 32 to 120 of the label TrueType font in glyph space, 1,000 units to the em at its 1,024 units to the em: the space, `=`, `l`, `o` and `x`.
const ADVANCES = new Map([
  [0x20, 250],
  [0x3d, 500],
  [0x6c, 375],
  [0x6f, 437.5],
  [0x78, 500],
]);
const WIDTHS = Array.from({ length: 120 - 32 + 1 }, (_, at) => String(ADVANCES.get(at + 32) ?? 0)).join(' ');

// The simple TrueType font T, objects 5 to 7, read through WinAnsiEncoding, whose descriptor holds `file` as the program stream 7 with `dictionary` in its dictionary, or no program.
const trueTypeObjects = (
  file?: { readonly entry: string; readonly bytes: Uint8Array; readonly dictionary?: string },
  subtype = 'TrueType',
): ReadonlyArray<TestObject> => [
  {
    number: 5,
    body: `<</Type/Font/Subtype/${subtype}/BaseFont/Label/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 120/Widths[${WIDTHS}]/FontDescriptor 6 0 R>>`,
  },
  { number: 6, body: `<</Type/FontDescriptor/FontName/Label/Flags 32/Ascent 800/Descent -200${file === undefined ? '' : `/${file.entry} 7 0 R`}>>` },
  ...(file === undefined ? [] : [{ number: 7, body: streamBody(file.dictionary ?? '', latin1Text(file.bytes)) }]),
];
const TRUE_TYPE = trueTypeObjects({ entry: 'FontFile2', bytes: labelTrueTypeProgram() });
// The Type 0 font C, objects 8 to 11, over the label CFF font as an OpenType program (ISO 32000-1:2008, 9.9, Table 126), whose CID 1 is あ, a square with a square counter.
const CFF: ReadonlyArray<TestObject> = [
  { number: 8, body: '<</Type/Font/Subtype/Type0/BaseFont/LabelCff/Encoding/Identity-H/DescendantFonts[9 0 R]>>' },
  {
    number: 9,
    body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/LabelCff/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 10 0 R/DW 625>>',
  },
  { number: 10, body: '<</Type/FontDescriptor/FontName/LabelCff/Flags 4/Ascent 800/Descent -200/FontFile3 11 0 R>>' },
  { number: 11, body: streamBody('/Subtype/OpenType', latin1Text(labelCffProgram())) },
];
// The Type 3 font D, objects 12 to 14, whose glyph a (code 65) is a d0 procedure filling the unit square of its glyph space in magenta, and b (code 66) a d1 procedure filling it in the colour of the text (ISO 32000-1:2008, 9.6.5, Table 113).
const TYPE3: ReadonlyArray<TestObject> = [
  {
    number: 12,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 13 0 R/b 14 0 R>>/Encoding<</Differences[65/a/b]>>/FirstChar 65/LastChar 66/Widths[1000 1000]/Resources<<>>>>',
  },
  { number: 13, body: streamBody('', '1000 0 d0 0 1 0 0 k 0 0 1000 1000 re f') },
  { number: 14, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
];
const TEXT_OBJECTS = [...TRUE_TYPE, ...CFF, ...TYPE3];
// The font D with a glyph c, code 67, that its CharProcs lacks, so that no procedure paints it.
const TYPE3_WITHOUT_C: ReadonlyArray<TestObject> = [
  {
    number: 12,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 13 0 R/b 14 0 R>>/Encoding<</Differences[65/a/b/c]>>/FirstChar 65/LastChar 67/Widths[1000 1000 1000]/Resources<<>>>>',
  },
  ...TYPE3.slice(1),
];
const FONTS = '/Font<</T 5 0 R/C 8 0 R/D 12 0 R>>';
const HELVETICA = '/Font<</H<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>/T 5 0 R>>';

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

const AT_ORIGIN: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) };
const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });
const write = (item: ClipGroup | undefined): Uint8Array =>
  writeIllustratorPdf({ artboards: [{ width: 600, height: 800 }], layers: [{ name: 'Art', items: item === undefined ? [] : [item] }], lastModified: date });

// Converts the page and writes every placement through the public writer, so that a test fails where a write throws.
const convertedFiles = (
  page: SourcePage,
  options: Partial<ConvertPageToItemsOptions> = {},
): { readonly result: PageItems; readonly files: ReadonlyArray<Uint8Array> } => {
  const result = convertPageToItems(loadDocument(sourcePdf(page)), 0, { placements: [AT_ORIGIN], ...options });
  return { result, files: result.placements.map(({ item }) => write(item)) };
};
const convert = (page: SourcePage, options?: Partial<ConvertPageToItemsOptions>): PageItems => convertedFiles(page, options).result;

// A value of plain data, as items and conversion results are.
type Data = number | string | boolean | undefined | null | ReadonlyArray<Data> | { readonly [key: string]: Data };

// The value with each number rounded to 1e-9, so that the error of the products mapping glyph space to the page, whose 1/1000 is not exact in binary, does not decide a comparison with literals.
const rounded = (value: unknown): Data => {
  if (typeof value === 'number') {
    return Math.round(value * 1e9) / 1e9 + 0;
  }
  if (Array.isArray(value)) {
    const entries: ReadonlyArray<unknown> = value;
    return entries.map(entry => rounded(entry));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rounded(entry)]));
  }
  if (typeof value === 'string' || typeof value === 'boolean' || value === undefined || value === null) {
    return value;
  }
  throw new TypeError('rounded: not plain data');
};

const items = (result: PageItems): ReadonlyArray<Item> | undefined => result.placements[0]?.item?.items;
const refused = (result: PageItems): PageItems['placements'][number]['refused'] | undefined => result.placements[0]?.refused;

const BLACK = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
const inks = (
  cmyk: readonly [number, number, number, number],
): { readonly paint: { readonly kind: 'process'; readonly cmyk: readonly [number, number, number, number] } } => ({
  paint: { kind: 'process', cmyk },
});

// The label TrueType font's o at 16 points with its origin at x y: 1/64 point a font unit, an outer contour of four quadratic curves and a counter of four wound the other way.
const letterO = (x: number, y: number): PathGeometry => {
  const at = (u: number, v: number): Point => [x + u / 64, y + v / 64];
  const curve = (cu: number, cv: number, tu: number, tv: number): Segment => ({ kind: 'quadratic', control: at(cu, cv), to: at(tu, tv) });
  return {
    subpaths: [
      { start: at(192, 0), segments: [curve(0, 0, 0, 192), curve(0, 384, 192, 384), curve(384, 384, 384, 192), curve(384, 0, 192, 0)] },
      { start: at(192, 96), segments: [curve(288, 96, 288, 192), curve(288, 288, 192, 288), curve(96, 288, 96, 192), curve(96, 96, 192, 96)] },
    ],
  };
};
// The label TrueType font's l at 16 points with its origin at x y: its contour, from 64 to 192 font units across, drawn 128 units right, where its left side bearing puts it.
const letterL = (x: number, y: number): PathGeometry => rectangle(x + 3, y, x + 5, y + 11);

// l and o at 16 points from 10 20, painted with `paints`.
const lo = (paints: Partial<Pick<PathItem, 'fill' | 'stroke'>>): ReadonlyArray<PathItem> => [
  { kind: 'path', geometry: letterL(10, 20), ...paints },
  { kind: 'path', geometry: letterO(16, 20), ...paints },
];

describe('render modes', () => {
  it('fills text in modes 0, 2, 4 and 6 and strokes it in modes 1, 2, 5 and 6, one item for each glyph, and paints nothing in modes 3 and 7', () => {
    // 9.3.6, Table 106. The fill is yellow and the stroke cyan, so that a fill painted in the stroke colour, or the reverse, differs.
    const painted = Array.from({ length: 8 }, (_, mode) => {
      const result = convert({ content: `0 0 1 0 k 1 0 0 0 K BT /T 16 Tf ${String(mode)} Tr 10 20 Td (lo) Tj ET` });
      return [refused(result), rounded(items(result))];
    });
    const fill = inks([0, 0, 1, 0]);
    const stroke = { ...inks([1, 0, 0, 0]), width: 1 };
    expect(painted).toStrictEqual(
      [lo({ fill }), lo({ stroke }), lo({ fill, stroke }), undefined, lo({ fill }), lo({ stroke }), lo({ fill, stroke }), undefined].map(expected => [
        [],
        expected,
      ]),
    );
  });

  it('converts a glyph with no contour to nothing, and the glyphs around it with their advances', () => {
    expect(rounded(items(convert({ content: 'BT /T 16 Tf 10 20 Td ( ) Tj ET' })))).toBeUndefined();
    expect(rounded(items(convert({ content: 'BT /T 16 Tf 10 20 Td (l o) Tj ET' })))).toStrictEqual([
      { kind: 'path', geometry: letterL(10, 20), fill: BLACK },
      { kind: 'path', geometry: letterO(20, 20), fill: BLACK },
    ]);
  });

  it('converts CFF text with its cubic curves', () => {
    // The label CFF font's あ at 16 points, 1/64 point a font unit: a square from (64, 0) to (576, 512) and a counter from (192, 128) to (448, 384) whose bottom side is a cubic curve.
    expect(rounded(items(convert({ content: '0 0 0 1 k BT /C 16 Tf 10 20 Td <0001> Tj ET' })))).toStrictEqual([
      {
        kind: 'path',
        geometry: {
          subpaths: [
            rectangle(11, 20, 19, 28).subpaths[0],
            {
              start: [13, 22],
              segments: [
                { kind: 'line', to: [13, 26] },
                { kind: 'line', to: [17, 26] },
                { kind: 'line', to: [17, 22] },
                { kind: 'curve', control1: [16, 20.75], control2: [13.75, 21.75], to: [13, 22] },
              ],
            },
          ],
        },
        fill: BLACK,
      },
    ]);
  });

  it('strokes text with a pen in user space, so that a text matrix that scales unevenly converts and a transformation matrix that does is refused', () => {
    // 8.4.3.2: the line width is in user space, which the CTM maps; Tm maps text space only.
    const stretched = convert({ content: '1 0 0 0 K BT /T 16 Tf 1 Tr 2 0 0 1 10 20 Tm (l) Tj ET' });
    expect([refused(stretched), rounded(items(stretched))]).toStrictEqual([
      [],
      [
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [16, 20],
                segments: [
                  { kind: 'line', to: [20, 20] },
                  { kind: 'line', to: [20, 31] },
                  { kind: 'line', to: [16, 31] },
                ],
              },
            ],
          },
          stroke: { ...inks([1, 0, 0, 0]), width: 1 },
        },
      ],
    ]);
    expect(refused(convert({ content: '2 0 0 1 0 0 cm 1 0 0 0 K BT /T 16 Tf 1 Tr 5 20 Td (l) Tj ET' }))).toStrictEqual([
      { construct: 'stroke-transform', count: 1 },
    ]);
  });
});

it('carries the stroke style of text, its width and dash scaled by the transformation matrix and not by the text matrix', () => {
  const result = convert({ content: '2 0 0 2 0 0 cm 1 0 0 0 K 1 J 2 j 4 M [3 2] 1 d BT /T 8 Tf 1 Tr 3 0 0 3 5 10 Tm (l) Tj ET' });
  expect([refused(result), items(result)?.map(item => (item.kind === 'path' ? item.stroke : undefined))]).toStrictEqual([
    [],
    [{ ...inks([1, 0, 0, 0]), width: 2, cap: 'round', join: 'bevel', miterLimit: 4, dash: { array: [6, 4], phase: 2 } }],
  ]);
});

// The l at 16 points in render mode `mode` under an ExtGState of `entries`, filled in yellow and stroked in cyan.
const alphas = (entries: string, mode = 2): PageItems =>
  convert({ content: `/G gs 0 0 1 0 k 1 0 0 0 K BT /T 16 Tf ${String(mode)} Tr 10 20 Td (l) Tj ET`, resources: `${FONTS}/ExtGState<</G<<${entries}>>>>` });

describe('transparency', () => {
  it('merges the fill and the stroke of text in mode 2 at alpha constants 1 into one item for each glyph', () => {
    const result = alphas('/ca 1/CA 1');
    expect([refused(result), rounded(items(result))]).toStrictEqual([
      [],
      [{ kind: 'path', geometry: letterL(10, 20), fill: inks([0, 0, 1, 0]), stroke: { ...inks([1, 0, 0, 0]), width: 1 } }],
    ]);
  });

  it('refuses the fill of text at ca 0.5 and the stroke at CA 0.5 as text-transparency, each by its own alpha constant, and the fill the stroke knocks out', () => {
    // 9.3.8: text knockout makes the text object one elementary object.
    const fillOnly = alphas('/ca 0.5/CA 1');
    expect([refused(fillOnly), rounded(items(fillOnly))]).toStrictEqual([
      [{ construct: 'text-transparency', count: 1 }],
      [{ kind: 'path', geometry: letterL(10, 20), stroke: { ...inks([1, 0, 0, 0]), width: 1 } }],
    ]);
    const strokeOnly = alphas('/ca 1/CA 0.5');
    // 11.7.4.4: the fill does not show through the stroke that mode 2 paints with it, so it is not left whole without the stroke.
    expect([refused(strokeOnly), items(strokeOnly)]).toStrictEqual([
      [
        { construct: 'knockout', count: 1 },
        { construct: 'text-transparency', count: 1 },
      ],
      undefined,
    ]);
    // In mode 1, a ca of 0.5 is not the stroke's alpha constant.
    expect(refused(alphas('/ca 0.5/CA 1', 1))).toStrictEqual([]);
  });

  // The walk gives the paints of the pattern's cell in place of the stroke, and no area for text.
  it.each([
    { case: 'mode 2 at CA 0.5', text: '2 Tr (l) Tj', constant: '0.5', kept: false },
    { case: 'mode 2 at CA 1', text: '2 Tr (l) Tj', constant: '1', kept: true },
    { case: 'mode 0, before a string in mode 1, at CA 0.5', text: '0 Tr (l) Tj 1 Tr (l) Tj', constant: '0.5', kept: true },
  ])("refuses the fill of text in $case with its stroke in a tiling pattern's colour, unless it is kept: $kept", ({ text, constant, kept }) => {
    const result = convert({
      content: `/G gs 0 0 1 0 k /Pattern CS /P SCN BT /T 16 Tf 10 20 Td ${text} ET`,
      resources: `${FONTS}/Pattern<</P 15 0 R>>/ExtGState<</G<</CA ${constant}>>>>`,
      objects: [
        ...TEXT_OBJECTS,
        { number: 15, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 1 0 0 k 0 0 5 5 re f') },
      ],
    });
    const tiled = { construct: 'tiling-pattern', count: 1 };
    expect([refused(result), rounded(items(result))]).toStrictEqual(
      kept ? [[tiled], [{ kind: 'path', geometry: letterL(10, 20), fill: inks([0, 0, 1, 0]) }]] : [[{ construct: 'knockout', count: 1 }, tiled], undefined],
    );
  });

  it('converts text at alpha constant 1 inside a transparency group drawn at 0.5 inside a group of that opacity', () => {
    const result = convert({
      content: '/G gs /X Do',
      resources: `${FONTS}/ExtGState<</G<</ca 0.5>>>>/XObject<</X 15 0 R>>`,
      objects: [
        ...TEXT_OBJECTS,
        {
          number: 15,
          body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 50]/Group<</S/Transparency>>/Resources<<${FONTS}>>`, 'BT /T 16 Tf 10 20 Td (l) Tj ET'),
        },
      ],
    });
    expect([refused(result), rounded(items(result))]).toStrictEqual([
      [],
      [
        {
          kind: 'group',
          opacity: 0.5,
          isolated: false,
          items: [{ kind: 'clipGroup', clip: rectangle(0, 0, 100, 50), items: [{ kind: 'path', geometry: letterL(10, 20), fill: BLACK }] }],
        },
      ],
    ]);
  });

  it('refuses the paints of a Type 3 glyph procedure at ca 0.5 as text-transparency, and converts them at ca 1', () => {
    expect(rounded(items(convert(type3At('1'))))).toStrictEqual([{ kind: 'path', geometry: rectangle(20, 20, 30, 30), fill: inks([0, 1, 0, 0]) }]);
    expect(refused(convert(type3At('0.5')))).toStrictEqual([{ construct: 'text-transparency', count: 1 }]);
  });
});

// The Type 3 glyph A at 10 points under an ExtGState of ca `alpha`.
const type3At = (alpha: string): SourcePage => ({ content: `/G gs BT /D 10 Tf 20 20 Td (A) Tj ET`, resources: `${FONTS}/ExtGState<</G<</ca ${alpha}>>>>` });

describe('Type 3 text', () => {
  it("converts a glyph procedure's paints as content, a d1 glyph's in the fill colour of the text, and paints nothing in mode 3", () => {
    // 9.6.5: the procedure paints the glyph; Table 113: a d1 procedure's colour is the graphics state's.
    expect(rounded(items(convert({ content: '0 0 1 0 k BT /D 10 Tf 20 20 Td (AB) Tj ET' })))).toStrictEqual([
      { kind: 'path', geometry: rectangle(20, 20, 30, 30), fill: inks([0, 1, 0, 0]) },
      { kind: 'path', geometry: rectangle(30, 20, 40, 30), fill: inks([0, 0, 1, 0]) },
    ]);
    expect(convert({ content: 'BT /D 10 Tf 3 Tr 20 20 Td (AB) Tj ET' }).placements).toStrictEqual([{ item: undefined, refused: [], approximated: [] }]);
  });

  it('refuses a d1 glyph in a stroking mode whose stroke colour differs from its fill colour, and converts it where they agree', () => {
    // 9.3.6 paints a d1 glyph in the fill colour in every mode, but a renderer strokes it in the stroke colour, so the walk leaves its colour unknown.
    expect(refused(convert({ content: '0 0 1 0 k 1 0 0 0 K BT /D 10 Tf 2 Tr 20 20 Td (B) Tj ET' }))).toStrictEqual([
      { construct: 'type3-stroke-colour', count: 1 },
    ]);
    expect(rounded(items(convert({ content: '0 0 1 0 k 0 0 1 0 K BT /D 10 Tf 2 Tr 20 20 Td (B) Tj ET' })))).toStrictEqual([
      { kind: 'path', geometry: rectangle(20, 20, 30, 30), fill: inks([0, 0, 1, 0]) },
    ]);
  });

  it('adds no clip for text in mode 7 in a Type 3 font, whose glyphs it paints', () => {
    // 9.3.6: in a Type 3 font only mode 3 has an effect.
    expect(rounded(items(convert({ content: 'q BT /D 10 Tf 7 Tr 20 20 Td (A) Tj ET 0 0 0 1 k 50 10 40 40 re f Q' })))).toStrictEqual([
      { kind: 'path', geometry: rectangle(20, 20, 30, 30), fill: inks([0, 1, 0, 0]) },
      { kind: 'path', geometry: rectangle(50, 10, 90, 50), fill: BLACK },
    ]);
  });
});

// A fill clipped by text of the font `font` in mode 7 showing `shown`.
const clipped = (font: string, shown: string): SourcePage => ({
  content: `q BT /${font} 16 Tf 7 Tr 10 20 Td ${shown} Tj ET 0 0 0 1 k 0 0 100 50 re f Q`,
  resources: HELVETICA,
});

// A Separation space of the colorant Spot whose alternate at tint 1.0 is the DeviceCMYK colour `alternate`.
const spot = (alternate: string): string => `[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${alternate}]/N 1>>]`;

describe('text clips', () => {
  it('clips what follows text in mode 7 by every glyph of the text object as one compound path', () => {
    const result = convert({ content: 'q BT /T 16 Tf 7 Tr 10 20 Td (l) Tj (o) Tj ET 0 0 0 1 k 0 0 100 50 re f Q' });
    expect([refused(result), rounded(items(result))]).toStrictEqual([
      [],
      [
        {
          kind: 'clipGroup',
          clip: { subpaths: [...letterL(10, 20).subpaths, ...letterO(16, 20).subpaths] },
          items: [{ kind: 'path', geometry: rectangle(0, 0, 100, 50), fill: BLACK }],
        },
      ],
    ]);
  });

  it('counts each text clip toward the nesting depth, so that a fill under 30 of them is refused before its spot is taken', () => {
    // The fill under the clips is in the colorant Spot with a magenta alternate at tint 1.0, and the fill after them in Spot with a cyan alternate, which the writer refuses beside the first in one document.
    const result = convert({
      content: `q ${'BT /T 16 Tf 7 Tr 10 20 Td (l) Tj ET '.repeat(30)}/M cs 1 sc 0 0 100 50 re f Q /C cs 1 sc 0 0 100 50 re f`,
      resources: `${FONTS}/ColorSpace<</M ${spot('0 1 0 0')}/C ${spot('1 0 0 0')}>>`,
    });
    expect([refused(result), rounded(items(result))]).toStrictEqual([
      [{ construct: 'nesting-depth', count: 1 }],
      [
        {
          kind: 'path',
          geometry: rectangle(0, 0, 100, 50),
          fill: { paint: { kind: 'spot', spot: { name: 'Spot', alternate: { space: 'cmyk', components: [1, 0, 0, 0] } }, tint: 1 } },
        },
      ],
    ]);
  });

  it('drops what a clip of glyphs without contours clips, which hides everything', () => {
    expect(convert({ content: 'q BT /T 16 Tf 7 Tr 10 20 Td ( ) Tj ET 0 0 0 1 k 0 0 100 50 re f Q' }).placements).toStrictEqual([
      { item: undefined, refused: [], approximated: [] },
    ]);
  });

  it('refuses what a clip clips where a glyph of it has no outline, before finding whether it encloses area', () => {
    expect(refused(convert(clipped('H', '(l)')))).toStrictEqual([{ construct: 'text-outline-not-embedded', count: 1 }]);
    expect(refused(convert(clipped('H', '( )')))).toStrictEqual([{ construct: 'text-outline-not-embedded', count: 1 }]);
    expect(refused(convert(clipped('T', '(l)')))).toStrictEqual([]);
  });
});

// Glyphs 1 and 2, for A and B, each one contour of quadratic curves: 65,536 points for glyph 1, the most an outline may hold, and 65,537 for glyph 2.
const point = (x: number, y: number, onCurve = true): readonly [number, number, boolean] => [x, y, onCurve];
const LARGE = syntheticTrueType({
  name: 'Large',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    { advance: 500, contours: [[point(0, 0), point(1, 0), ...Array.from({ length: 32_767 }, (_, index) => point(index + 2, 10, false)), point(32_770, 0)]] },
    { advance: 500, contours: [[point(0, 0), ...Array.from({ length: 32_768 }, (_, index) => point(index + 1, 10, false)), point(32_770, 0)]] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
  ],
});

// The font T over another program, or none.
const withTrueType = (content: string, file?: Parameters<typeof trueTypeObjects>[0], subtype?: string): SourcePage => ({
  content,
  resources: FONTS,
  objects: [...trueTypeObjects(file, subtype), ...CFF, ...TYPE3],
});
// A string of the font J, whose CMap 90ms-RKSJ-H is not supplied, cannot be split, so the glyphs after it have an unknown position.
const UNSPLIT: ReadonlyArray<TestObject> = [
  { number: 15, body: '<</Type/Font/Subtype/Type0/BaseFont/Unsplit/Encoding/90ms-RKSJ-H/DescendantFonts[16 0 R]>>' },
  { number: 16, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Unsplit/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>>>' },
];
// A Type 0 font P whose CMap maps <0041> to CID 1 and uses UniJIS-UTF16-H, which is not supplied, for every other code, so the CID of <0042> is unknown.
const PARTIAL: ReadonlyArray<TestObject> = [
  { number: 15, body: '<</Type/Font/Subtype/Type0/BaseFont/Label/Encoding 18 0 R/DescendantFonts[16 0 R]>>' },
  {
    number: 16,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Label/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/CIDToGIDMap/Identity/FontDescriptor 17 0 R>>',
  },
  { number: 17, body: '<</Type/FontDescriptor/FontName/Label/Flags 4/Ascent 800/Descent -200/FontFile2 7 0 R>>' },
  {
    number: 18,
    body: streamBody('/Type/CMap', '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 1 endcidchar'),
  },
];

// Each refusal of text, as a page whose text converts and the nearest page whose text the row refuses.
const ROWS: ReadonlyArray<{
  readonly case: string;
  readonly construct: RefusedConstruct;
  readonly converts: readonly [SourcePage, Partial<ConvertPageToItemsOptions>?];
  readonly refuses: readonly [SourcePage, Partial<ConvertPageToItemsOptions>?];
}> = [
  {
    case: 'a standard 14 font without a program, against the font with one',
    construct: 'text-outline-not-embedded',
    converts: [{ content: 'BT /T 16 Tf (l) Tj ET', resources: HELVETICA }],
    refuses: [{ content: 'BT /H 16 Tf (l) Tj ET', resources: HELVETICA }],
  },
  {
    case: 'a font without a program, against one fontProvider gives a program for',
    construct: 'text-outline-not-embedded',
    converts: [{ content: 'BT /H 16 Tf (l) Tj ET', resources: HELVETICA }, { fontProvider: () => labelTrueTypeProgram() }],
    refuses: [{ content: 'BT /H 16 Tf (l) Tj ET', resources: HELVETICA }, { fontProvider: () => undefined }],
  },
  {
    case: 'a Type 1 program, against a TrueType one',
    construct: 'text-outline-type1',
    converts: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile2', bytes: labelTrueTypeProgram() })],
    refuses: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile', bytes: new TextEncoder().encode('%!PS-AdobeFont-1.0') }, 'Type1')],
  },
  {
    case: 'a CFF2 program, against a CFF one',
    construct: 'text-outline-cff2',
    converts: [{ content: 'BT /C 16 Tf <0001> Tj ET' }],
    refuses: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile3', bytes: Uint8Array.of(2, 0, 5, 0, 0), dictionary: '/Subtype/Type1C' }, 'Type1')],
  },
  {
    case: 'a program that is neither an sfnt nor CFF under a FontFile3 without a Subtype, against an OpenType one',
    construct: 'text-outline-unsupported-program',
    converts: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile3', bytes: labelTrueTypeProgram() })],
    refuses: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile3', bytes: new TextEncoder().encode('not a font program') })],
  },
  {
    case: 'a program that cannot be read, against one that can',
    construct: 'text-outline-damaged',
    converts: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile2', bytes: labelTrueTypeProgram() })],
    refuses: [withTrueType('BT /T 16 Tf (l) Tj ET', { entry: 'FontFile2', bytes: new TextEncoder().encode('not a font program') })],
  },
  {
    case: 'a code whose CID depends on a CMap not supplied, against one the CMap maps',
    construct: 'text-outline-cid-unknown',
    converts: [{ content: 'BT /P 16 Tf <0041> Tj ET', resources: '/Font<</P 15 0 R>>', objects: [...TRUE_TYPE, ...PARTIAL] }],
    refuses: [{ content: 'BT /P 16 Tf <0042> Tj ET', resources: '/Font<</P 15 0 R>>', objects: [...TRUE_TYPE, ...PARTIAL] }],
  },
  {
    case: 'a program past maxFontBytes 0, against the default',
    construct: 'text-outline-not-kept',
    converts: [{ content: 'BT /T 16 Tf (l) Tj ET' }],
    refuses: [{ content: 'BT /T 16 Tf (l) Tj ET' }, { maxFontBytes: 0 }],
  },
  {
    case: 'an outline of 65,537 points, against one of 65,536',
    construct: 'text-outline-outline-limit',
    converts: [withTrueType('BT /T 0.001 Tf (A) Tj ET', { entry: 'FontFile2', bytes: LARGE })],
    refuses: [withTrueType('BT /T 0.001 Tf (B) Tj ET', { entry: 'FontFile2', bytes: LARGE })],
  },
  {
    case: 'a glyph after a string its font cannot split, against one after Td sets the position again',
    construct: 'text-position-unknown',
    converts: [{ content: 'BT /J 16 Tf <8341> Tj /T 16 Tf 0 10 Td (l) Tj ET', resources: '/Font<</T 5 0 R/J 15 0 R>>', objects: [...TRUE_TYPE, ...UNSPLIT] }],
    refuses: [{ content: 'BT /J 16 Tf <8341> Tj /T 16 Tf (l) Tj ET', resources: '/Font<</T 5 0 R/J 15 0 R>>', objects: [...TRUE_TYPE, ...UNSPLIT] }],
  },
  {
    case: 'text at ca 0.5, against ca 1',
    construct: 'text-transparency',
    converts: [{ content: '/G gs BT /T 16 Tf (l) Tj ET', resources: `${FONTS}/ExtGState<</G<</ca 1>>>>` }],
    refuses: [{ content: '/G gs BT /T 16 Tf (l) Tj ET', resources: `${FONTS}/ExtGState<</G<</ca 0.5>>>>` }],
  },
  {
    case: 'a Type 3 glyph without a procedure, against one with a procedure in the same font',
    construct: 'colour-unresolved',
    converts: [{ content: '0 0 0 1 k BT /D 10 Tf 20 20 Td (A) Tj ET', objects: [...TRUE_TYPE, ...CFF, ...TYPE3_WITHOUT_C] }],
    refuses: [{ content: '0 0 0 1 k BT /D 10 Tf 20 20 Td (C) Tj ET', objects: [...TRUE_TYPE, ...CFF, ...TYPE3_WITHOUT_C] }],
  },
  {
    case: 'a text stroke with a negative dash phase, against a phase of 1',
    construct: 'stroke-style',
    converts: [{ content: '[3 2] 1 d BT /T 16 Tf 1 Tr (l) Tj ET' }],
    refuses: [{ content: '[3 2] -1 d BT /T 16 Tf 1 Tr (l) Tj ET' }],
  },
  {
    case: 'a dashed hairline around text an uneven transformation matrix scales, against a solid one',
    construct: 'stroke-transform',
    converts: [{ content: '2 0 0 1 0 0 cm 0 w BT /T 16 Tf 1 Tr (l) Tj ET' }],
    refuses: [{ content: '2 0 0 1 0 0 cm 0 w [3 2] 0 d BT /T 16 Tf 1 Tr (l) Tj ET' }],
  },
  {
    case: 'text corners beveled in user space and mitered as mapped, against round joins',
    construct: 'stroke-transform',
    converts: [{ content: '0.999 0.001 0.001 0.999 0 0 cm 1 j 1.414 M BT /T 16 Tf 1 Tr (l) Tj ET' }],
    refuses: [{ content: '0.999 0.001 0.001 0.999 0 0 cm 1.414 M BT /T 16 Tf 1 Tr (l) Tj ET' }],
  },
  {
    case: 'a glyph whose matrix overflows under a finite transformation matrix, against one under a matrix scaled back',
    construct: 'geometry-not-finite',
    converts: [{ content: `${'100000 0 0 100000 0 0 cm '.repeat(60)}${'0.00001 0 0 0.00001 0 0 cm '.repeat(60)}BT /T 16 Tf (l) Tj ET` }],
    refuses: [{ content: `${'100000 0 0 100000 0 0 cm '.repeat(60)}BT /T 100000 Tf 100000 0 0 1 0 0 Tm (l) Tj ET` }],
  },
];

describe('refusals', () => {
  it.each(ROWS)('$construct: $case', ({ construct, converts, refuses }) => {
    const kept = convert(...converts);
    expect([refused(kept), items(kept)?.length]).toStrictEqual([[], 1]);
    expect(convert(...refuses).placements).toStrictEqual([{ item: undefined, refused: [{ construct, count: 1 }], approximated: [] }]);
  });
});

describe('the whole tree', () => {
  it('converts a page of mode 2 TrueType text, a mode 7 clip over a filled rectangle and a Type 3 glyph', () => {
    const result = convert({
      content: [
        '0 0 1 0 k 1 0 0 0 K BT /T 16 Tf 2 Tr 10 60 Td (o) Tj ET',
        'q BT /T 16 Tf 7 Tr 100 20 Td (l) Tj ET 0 1 0 0 k 90 10 40 40 re f Q',
        'BT /D 10 Tf 150 60 Td (A) Tj ET',
      ].join('\n'),
    });
    expect(rounded(result.placements)).toStrictEqual([
      {
        item: {
          kind: 'clipGroup',
          clip: rectangle(0, 0, 200, 100),
          items: [
            { kind: 'path', geometry: letterO(10, 60), fill: inks([0, 0, 1, 0]), stroke: { ...inks([1, 0, 0, 0]), width: 1 } },
            { kind: 'clipGroup', clip: letterL(100, 20), items: [{ kind: 'path', geometry: rectangle(90, 10, 130, 50), fill: inks([0, 1, 0, 0]) }] },
            { kind: 'path', geometry: rectangle(150, 60, 160, 70), fill: inks([0, 1, 0, 0]) },
          ],
        },
        refused: [],
        approximated: [],
      },
    ]);
  });
});

// The layer items of a file the package wrote, read back.
const readBack = (file: Uint8Array | undefined): ReadonlyArray<Item> =>
  file === undefined ? [] : (readIllustratorPdf(file, { zstandard: decodeZstandard }).document.layers[0]?.items ?? []);
// A coordinate to the nearest 0.001, so that literals check what was written to well within 0.01.
const thousandths = (value: Coordinate): number => Math.round(Number(value) * 1000) / 1000 + 0;
// The start and segment end points of a geometry.
const pointsOf = (geometry: PathGeometry): ReadonlyArray<readonly [number, number]> =>
  geometry.subpaths
    .flatMap(({ start, segments }) => [start, ...segments.map(segment => segment.to)])
    .map(([x, y]) => [thousandths(x), thousandths(y)] as const);

describe('placement', () => {
  it('writes glyphs placed by a rotated text matrix and the placement where they are drawn, read back within 0.01 pt', () => {
    // Trm = [16 0 0 16 0 0] × [0 1 −1 0 100 20] (ISO 32000-1:2008, 9.4.4): l's contour from 3 to 5 across and 0 to 11 up, 1/64 point a font unit, turns to x = 100 − v, y = 20 + u; the placement then moves it by (20, 30).
    const { files } = convertedFiles(
      { content: 'q BT /T 16 Tf 7 Tr 0 1 -1 0 100 20 Tm (l) Tj ET 0 0 0 1 k 0 0 200 100 re f Q BT /T 16 Tf 0 1 -1 0 150 20 Tm (l) Tj ET' },
      { placements: [{ matrix: [1, 0, 0, 1, 20, 30], clip: rectangle(20, 30, 220, 130) }] },
    );
    const [placed] = readBack(files[0]);
    const contents = placed?.kind === 'clipGroup' ? placed.items : [];
    const [clipped, glyph] = contents;
    expect([clipped?.kind === 'clipGroup' ? pointsOf(clipped.clip) : clipped, glyph?.kind === 'path' ? pointsOf(glyph.geometry) : glyph]).toStrictEqual([
      [
        [120, 53],
        [120, 55],
        [109, 55],
        [109, 53],
        [120, 53],
      ],
      [
        [170, 53],
        [170, 55],
        [159, 55],
        [159, 53],
        [170, 53],
      ],
    ]);
  });
});

describe('the canvas', () => {
  it('refuses a text paint one of whose glyphs lies off the canvas whole, leaving none of its glyphs', () => {
    // A character spacing of 9,000 puts the second l past 8,192 points, the highest coordinate the writer accepts on every artboard.
    expect(convert({ content: 'BT /T 16 Tf 9000 Tc 10 20 Td (ll) Tj ET' }).placements).toStrictEqual([
      { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] },
    ]);
    expect(rounded(items(convert({ content: 'BT /T 16 Tf 9000 Tc 10 20 Td (l) Tj ET' })))).toStrictEqual([
      { kind: 'path', geometry: letterL(10, 20), fill: BLACK },
    ]);
  });
});

describe('maxItemPoints', () => {
  it("counts each glyph's points in each placement, at the figure and one below", () => {
    // Two placements of o (two contours of a start and four quadratic curves, 18 points) and l (a start and three lines, 4 points), and the 4 points of each placement's clip.
    const placements = [AT_ORIGIN, { matrix: [1, 0, 0, 1, 0, 100], clip: rectangle(0, 100, 200, 200) }] as const satisfies Array<PagePlacement>;
    const page: SourcePage = { content: 'BT /T 16 Tf 10 20 Td (ol) Tj ET' };
    const figure = 2 * (18 + 4 + 4);
    expect(convert(page, { placements, maxItemPoints: figure }).placements.map(placed => placed.item?.items.length)).toStrictEqual([2, 2]);
    const below = (): PageItems => convert(page, { placements, maxItemPoints: figure - 1 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ illustratorReason: 'max-item-points' }));
  });

  // A character spacing of 9,000 puts the second glyph past the canvas, so that the paint, or the clip, is refused as off the canvas once its points are within the figure. l holds 4 points and o 18; the label CFF font's あ holds 11, a square of 4 and a counter of 7.
  it.each([
    ['TrueType text', 'BT /T 16 Tf 9000 Tc 10 20 Td (lo) Tj ET'],
    ['CFF text', 'BT /C 16 Tf 9000 Tc 10 20 Td <00010001> Tj ET'],
    ['a text clip', 'q BT /T 16 Tf 9000 Tc 7 Tr 10 20 Td (lo) Tj ET 0 0 0 1 k 0 0 100 50 re f Q'],
  ])('checks the points of %s before mapping its glyphs, at the figure and one below', (_name, content) => {
    const page: SourcePage = { content };
    expect(convert(page, { maxItemPoints: 22 }).placements).toStrictEqual([
      { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] },
    ]);
    const below = (): PageItems => convert(page, { maxItemPoints: 21 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ illustratorReason: 'max-item-points' }));
  });

  it("counts an emitted text clip's points once, at the figure and one below", () => {
    // The clip of l and o (22 points), the rectangle it clips (4) and the placement's clip (4).
    const page: SourcePage = { content: 'q BT /T 16 Tf 7 Tr 10 20 Td (lo) Tj ET 0 0 0 1 k 0 0 100 50 re f Q' };
    expect(convert(page, { maxItemPoints: 30 }).placements.map(({ item, refused }) => [item?.items.map(({ kind }) => kind), refused])).toStrictEqual([
      [['clipGroup'], []],
    ]);
    const below = (): PageItems => convert(page, { maxItemPoints: 29 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ illustratorReason: 'max-item-points' }));
  });

  // Each text clip of l and o holds 22 points from when it is mapped until its placement ends, whether its paint is refused because the clip lies off the canvas or because a clip inside it does.
  it.each([
    ['off the canvas', 'q BT /T 16 Tf 9000 Tc 7 Tr 10 20 Td (lo) Tj ET 0 0 0 1 k 0 0 100 50 re f Q'],
    ['around a clip off the canvas', 'q BT /T 16 Tf 7 Tr 10 20 Td (lo) Tj ET q 20000 20000 1 1 re W n 0 0 0 1 k 0 0 10 10 re f Q Q'],
  ])('counts three refused text clips %s together, at the figure and one below', (_name, clip) => {
    const page: SourcePage = { content: `${clip} ${clip} ${clip}` };
    expect(convert(page, { maxItemPoints: 3 * 22 }).placements).toStrictEqual([
      { item: undefined, refused: [{ construct: 'off-canvas', count: 3 }], approximated: [] },
    ]);
    const below = (): PageItems => convert(page, { maxItemPoints: 3 * 22 - 1 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ illustratorReason: 'max-item-points' }));
    expect(convert({ content: clip }, { maxItemPoints: 3 * 22 - 1 }).placements).toStrictEqual([
      { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] },
    ]);
  });

  it("stops counting a refused text clip's points when its placement ends", () => {
    const page: SourcePage = { content: 'q BT /T 16 Tf 9000 Tc 7 Tr 10 20 Td (lo) Tj ET 0 0 0 1 k 0 0 100 50 re f Q' };
    const placements = [AT_ORIGIN, { matrix: [1, 0, 0, 1, 0, 100], clip: rectangle(0, 100, 200, 200) }] as const satisfies Array<PagePlacement>;
    const placed = { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] };
    expect(convert(page, { placements, maxItemPoints: 22 }).placements).toStrictEqual([placed, placed]);
  });
});

describe('maxPathPoints', () => {
  it("counts the points of each glyph's outline in the walk, at the figure and one below", () => {
    // l's outline holds 4 points, given once for the fill and stroke of mode 2 and again for the second l.
    const page: SourcePage = { content: 'BT /T 16 Tf 2 Tr (ll) Tj ET' };
    expect(refused(convert(page, { maxPathPoints: 8 }))).toStrictEqual([]);
    const below = (): PageItems => convert(page, { maxPathPoints: 7 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
  });
});

describe('maxFontBytes', () => {
  it('forwards maxFontBytes to the walk, which keeps the program at the bytes it counts for it and refuses its glyphs one byte below', () => {
    const page: SourcePage = { content: 'BT /T 16 Tf (l) Tj ET' };
    expect(refused(convert(page, { maxFontBytes: FONT_BYTES }))).toStrictEqual([]);
    expect(refused(convert(page, { maxFontBytes: FONT_BYTES - 1 }))).toStrictEqual([{ construct: 'text-outline-not-kept', count: 1 }]);
  });
});

// The bytes the walk's store of font programs counts for the label TrueType program.
const FONT_BYTES = 2988;

describe('maxProcessedBytes', () => {
  it('bounds the walk with its reads of glyph outlines, at the figure an enclosing budget records and not one byte lower', () => {
    const page: SourcePage = { content: 'BT /T 16 Tf 2 Tr (lo) Tj ET' };
    const document = loadDocument(sourcePdf(page));
    const budget = createBudget([document]);
    budget.run(() => convertPageToItems(document, 0, { placements: [AT_ORIGIN] }));
    expect(budget.processedBytes.spent).toBe(TEXT_PROCESSED);
    expect(items(convert(page, { maxProcessedBytes: TEXT_PROCESSED }))).toHaveLength(2);
    const below = (): PageItems => convert(page, { maxProcessedBytes: TEXT_PROCESSED - 1 });
    expect(below).toThrow(ResourceLimitError);
    expect(below).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});

// The processed bytes the conversion of the text page charges, re-recorded whenever core raises CHARGE_REVISION.
const TEXT_PROCESSED = 19_502;
