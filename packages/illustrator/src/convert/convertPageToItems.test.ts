import type { ClipGroup, Item, Paint, PathGeometry, PathItem, Point, SpotColor, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { Approximation, ConvertPageToItemsOptions, PageItems, PagePlacement, RefusedConstruct } from './pageItems.ts';
import type { LoadedDocument } from '@pdfwright/core';
import type { GeometryClip, GeometryPaint } from '@pdfwright/core/inspect';
import type { TestObject } from '@pdfwright/core/testing';

import { InvalidArgumentError, createDocument, loadDocument, pdfDate, placePage, pt, rect } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it, vi } from 'vitest';

import { areaOf, hasSegment, strokeGeometryOf } from '../geometry/pathGeometry.ts';
import { scaledDash } from '../geometry/transform.ts';
import { readIllustratorPdf } from '../read/readIllustratorPdf.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

vi.mock(import('../geometry/pathGeometry.ts'), { spy: true });
vi.mock(import('../geometry/transform.ts'), { spy: true });

interface SourcePage {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  /** Further page dictionary entries. */
  readonly entries?: string;
  /** 0 0 200 100 by default. */
  readonly mediaBox?: string;
}

// A one-page PDF: the catalog is object 1, the page tree 2, the page 3 and its content 4, so the page's own objects are numbered from 5.
const sourcePdf = ({ content, resources = '', objects = [], catalog = '', entries = '', mediaBox = '0 0 200 100' }: SourcePage): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[${mediaBox}]/Contents 4 0 R/Resources<<${resources}>>${entries}>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

// The outline `re` draws: from the lower-left corner along the bottom edge, anticlockwise (ISO 32000-1:2008, 8.5.2.1, Table 59).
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

const date = pdfDate({ year: 2026, month: 12, day: 19, hour: 12, minute: 0, second: 0, offset: 'Z' });
const write = (item: ClipGroup | undefined, size: readonly [number, number] = [600, 800]): Uint8Array =>
  writeIllustratorPdf({
    artboards: [{ width: size[0], height: size[1] }],
    layers: [{ name: 'Art', items: item === undefined ? [] : [item] }],
    lastModified: date,
  });

const AT_ORIGIN: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) };

// Converts the page and writes every placement through the public writer, so that a test fails where a write throws.
const converted = (
  document: LoadedDocument,
  options: ConvertPageToItemsOptions,
  size?: readonly [number, number],
): { readonly result: PageItems; readonly files: ReadonlyArray<Uint8Array> } => {
  const result = convertPageToItems(document, 0, options);
  return { result, files: result.placements.map(({ item }) => write(item, size)) };
};

const convert = (page: SourcePage, options: Partial<ConvertPageToItemsOptions> = {}): PageItems =>
  converted(loadDocument(sourcePdf(page)), { placements: [AT_ORIGIN], ...options }).result;

const pixels = (bytes: Uint8Array): Uint8ClampedArray => renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;

const CMYK = '0 0 0 1 k';
const SQUARE = '0 0 10 10 re f';
const SQUARE_ITEM: PathItem = { kind: 'path', geometry: rectangle(0, 0, 10, 10), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
const HELVETICA = '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
const CMYK_FUNCTION = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>';
// A radial shading between circles around two centres, which no gradient of the model holds.
const FOCAL = `<</ShadingType 3/ColorSpace/DeviceCMYK/Coords[4 5 0 5 5 5]/Function ${CMYK_FUNCTION}>>`;
const form = (group: string, content: string): TestObject => ({
  number: 5,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 50 50]${group}`, content),
});
const gs = (entries: string): SourcePage => ({ content: `/G gs ${CMYK} ${SQUARE}`, resources: `/ExtGState<</G<<${entries}>>>>` });
const stroked = (style: string, path = '0 0 10 10 re'): SourcePage => ({ content: `0 0 0 1 K ${style} ${path} S` });
const BLEND_STATES = '/ExtGState<</G<</BM/Multiply>>/N<</BM/Normal>>>>';
// The square in a transparency group drawn in blend mode `mode`.
const blendedForm = (mode: string): SourcePage => ({
  content: '/G gs /X Do',
  resources: `/ExtGState<</G<</BM${mode}>>>>/XObject<</X 5 0 R>>`,
  objects: [form('/Group<</S/Transparency>>', `${CMYK} ${SQUARE}`)],
});
const membership = (dictionary: string): SourcePage => ({
  content: `/OC /M BDC ${CMYK} ${SQUARE} EMC`,
  resources: '/Properties<</M 6 0 R>>',
  objects: [
    { number: 5, body: '<</Type/OCG/Name(L)>>' },
    { number: 6, body: dictionary },
  ],
  catalog: '/OCProperties<</OCGs[5 0 R]/D<<>>>>',
});

// The square drawn by a form, under the clip of its BBox.
const IN_FORM: Item = { kind: 'clipGroup', clip: rectangle(0, 0, 50, 50), items: [SQUARE_ITEM] };
const STROKED_SQUARE: PathItem = { kind: 'path', geometry: rectangle(0, 0, 10, 10), stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 1 } };
const styledSquare = (style: Partial<Stroke>): PathItem => ({
  ...STROKED_SQUARE,
  stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 1, ...style },
});

// Gold, a spot whose components are exact in binary, so that tint × component is exact too.
const GOLD_FUNCTION = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 1>>';
const GOLD: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.25, 0.75, 0.125] } };
const separation = (colorant: string, alternate = `/DeviceCMYK ${GOLD_FUNCTION}`): string => `[/Separation/${colorant}${alternate}]`;
// A page filling the square in colour space S at `tint`.
const spotFill = (space: string, tint = '1', objects: ReadonlyArray<TestObject> = []): SourcePage => ({
  content: `/S cs ${tint} sc ${SQUARE}`,
  resources: `/ColorSpace<</S ${space}>>`,
  objects,
});
const paintedSquare = (paint: Paint, overprint = false): PathItem => ({
  kind: 'path',
  geometry: rectangle(0, 0, 10, 10),
  fill: overprint ? { paint, overprint: true } : { paint },
});
const GOLD_SQUARE = paintedSquare({ kind: 'spot', spot: GOLD, tint: 1 });
const ICC_PROFILE = (components: number): TestObject => ({ number: 5, body: streamBody(`/N ${String(components)}`, '') });
const WHITE_POINT = '<</WhitePoint[0.9505 1 1.089]>>';

// Each row of the mapping, as a page whose one paint converts, to `kept` or else the square, and the nearest page whose paint the row refuses.
const ROWS: ReadonlyArray<{
  readonly case: string;
  readonly construct: RefusedConstruct;
  readonly converts: SourcePage;
  readonly kept?: Item;
  readonly refuses: SourcePage;
}> = [
  {
    case: 'text in a font without a program shown, against text in render mode 3, which paints nothing',
    construct: 'text-outline-not-embedded',
    converts: { content: `BT 3 Tr /F 12 Tf (A) Tj ET ${CMYK} ${SQUARE}`, resources: HELVETICA },
    refuses: { content: 'BT /F 12 Tf (A) Tj ET', resources: HELVETICA },
  },
  {
    case: 'a fill under a text clip of render mode 7 in a font without a program, against mode 3, which adds none',
    construct: 'text-outline-not-embedded',
    converts: { content: `BT 3 Tr /F 12 Tf (A) Tj ET ${CMYK} ${SQUARE}`, resources: HELVETICA },
    refuses: { content: `BT 7 Tr /F 12 Tf (A) Tj ET ${CMYK} ${SQUARE}`, resources: HELVETICA },
  },
  {
    case: 'a fill under a text clip shown with no font set, whose glyphs are not known, against mode 3',
    construct: 'geometry-not-finite',
    converts: { content: `BT 3 Tr (A) Tj ET ${CMYK} ${SQUARE}` },
    refuses: { content: `BT 7 Tr (A) Tj ET ${CMYK} ${SQUARE}` },
  },
  {
    case: 'a fill in a tiling pattern, against the cell drawn as a form',
    construct: 'tiling-pattern',
    converts: { content: '/X Do', resources: '/XObject<</X 5 0 R>>', objects: [form('', `${CMYK} ${SQUARE}`)] },
    kept: IN_FORM,
    refuses: {
      content: `/Pattern cs /P scn ${SQUARE}`,
      resources: '/Pattern<</P 5 0 R>>',
      objects: [{ number: 5, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', `${CMYK} 0 0 2 2 re f`) }],
    },
  },
  {
    case: 'a radial shading between circles around two centres, against a fill',
    construct: 'shading',
    converts: { content: `${CMYK} ${SQUARE}` },
    refuses: { content: '/S sh', resources: `/Shading<</S ${FOCAL}>>` },
  },
  {
    case: 'a fill in a shading pattern of such circles, against one in DeviceCMYK',
    construct: 'shading',
    converts: { content: `${CMYK} ${SQUARE}` },
    refuses: { content: `/Pattern cs /P scn ${SQUARE}`, resources: `/Pattern<</P<</PatternType 2/Shading ${FOCAL}>>>>` },
  },
  {
    case: 'a transfer function, against the Identity one',
    construct: 'transfer-function',
    converts: gs('/TR/Identity'),
    refuses: gs('/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'),
  },
  {
    case: 'a soft mask, against SMask None',
    construct: 'soft-mask',
    converts: gs('/SMask/None'),
    refuses: {
      ...gs('/SMask<</S/Luminosity/G 5 0 R>>'),
      objects: [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '0.5 g 0 0 10 10 re f') }],
    },
  },
  {
    case: 'a colour space the resources lack, against DeviceCMYK named as a colour space',
    construct: 'color-unresolved',
    converts: { content: `/DeviceCMYK cs 0 0 0 1 sc ${SQUARE}` },
    refuses: { content: `/Missing cs 1 sc ${SQUARE}` },
  },
  {
    case: 'a Separation of the colorant None, against DeviceCMYK',
    construct: 'none-colorant',
    converts: { content: `${CMYK} ${SQUARE}` },
    refuses: { content: `/S cs 1 sc ${SQUARE}`, resources: `/ColorSpace<</S[/Separation/None/DeviceCMYK ${CMYK_FUNCTION}]>>` },
  },
  {
    case: 'a DefaultCMYK that is not ICCBased, against none',
    construct: 'default-color-space',
    converts: { content: `${CMYK} ${SQUARE}` },
    refuses: { content: `${CMYK} ${SQUARE}`, resources: '/ColorSpace<</DefaultCMYK/DeviceCMYK>>' },
  },
  {
    case: 'a visibility expression, against the groups of the same membership dictionary',
    construct: 'optional-content',
    converts: membership('<</Type/OCMD/OCGs[5 0 R]>>'),
    refuses: membership('<</Type/OCMD/VE[/Not 5 0 R]>>'),
  },
  { case: 'blend mode HardLight, against Compatible', construct: 'blend-mode', converts: gs('/BM/Compatible'), refuses: gs('/BM/HardLight') },
  {
    case: 'a group drawn in blend mode Darken, against one in Compatible',
    construct: 'blend-mode',
    converts: blendedForm('/Compatible'),
    kept: IN_FORM,
    refuses: blendedForm('/Darken'),
  },
  {
    case: 'text in blend mode Multiply, against text in render mode 3, which paints nothing',
    construct: 'text-transparency',
    converts: { content: `/G gs BT 3 Tr /F 12 Tf (A) Tj ET /N gs ${CMYK} ${SQUARE}`, resources: `${HELVETICA}${BLEND_STATES}` },
    refuses: { content: '/G gs BT /F 12 Tf (A) Tj ET', resources: `${HELVETICA}${BLEND_STATES}` },
  },
  {
    case: 'a knockout group, against a non-knockout one',
    construct: 'knockout',
    converts: { content: '/X Do', resources: '/XObject<</X 5 0 R>>', objects: [form('/Group<</S/Transparency/K false>>', `${CMYK} ${SQUARE}`)] },
    kept: IN_FORM,
    refuses: { content: '/X Do', resources: '/XObject<</X 5 0 R>>', objects: [form('/Group<</S/Transparency/K true>>', `${CMYK} ${SQUARE}`)] },
  },
  {
    case: 'a transformation matrix that overflows, against one that does not',
    construct: 'geometry-not-finite',
    converts: { content: `${CMYK} ${SQUARE}` },
    refuses: { content: `${'2000000000 0 0 2000000000 0 0 cm '.repeat(40)}${CMYK} ${SQUARE}` },
  },
  {
    case: 'a DeviceRGB fill, against a DeviceGray one',
    construct: 'color-space',
    converts: { content: `0 g ${SQUARE}` },
    refuses: { content: `0 0 0 rg ${SQUARE}` },
  },
  {
    case: 'a CalRGB fill, against a DeviceGray one',
    construct: 'color-space',
    converts: { content: `0 g ${SQUARE}` },
    refuses: spotFill(`[/CalRGB${WHITE_POINT}]`, '0 0 0'),
  },
  {
    case: 'a Lab fill, against a DeviceGray one',
    construct: 'color-space',
    converts: { content: `0 g ${SQUARE}` },
    refuses: spotFill(`[/Lab${WHITE_POINT}]`, '0 0 0'),
  },
  {
    case: 'a three-component ICCBased fill, against a DeviceGray one',
    construct: 'color-space',
    converts: { content: `0 g ${SQUARE}` },
    refuses: spotFill('[/ICCBased 5 0 R]', '0 0 0', [ICC_PROFILE(3)]),
  },
  {
    case: 'a Separation with a DeviceRGB alternate, against a DeviceCMYK one',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(separation('Gold', '/DeviceRGB <</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0.75 0]/N 1>>')),
  },
  {
    case: 'a Separation with a Lab alternate, against a DeviceCMYK one',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(separation('Gold', `[/Lab${WHITE_POINT}] <</FunctionType 2/Domain[0 1]/C0[100 0 0]/C1[80 0 60]/N 1>>`)),
  },
  {
    case: 'a Separation with a four-component ICCBased alternate, against a DeviceCMYK one',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(separation('Gold', `[/ICCBased 5 0 R] ${GOLD_FUNCTION}`), '1', [ICC_PROFILE(4)]),
  },
  {
    case: 'a Separation of the colorant All, against one named Gold',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(separation('All')),
  },
  {
    case: 'a DeviceN space, against a Separation of its one colorant',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(`[/DeviceN[/Gold]/DeviceCMYK ${GOLD_FUNCTION}]`),
  },
  {
    case: 'an NChannel space, against a Separation of its one colorant',
    construct: 'color-space',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(`[/DeviceN[/Gold]/DeviceCMYK ${GOLD_FUNCTION} <</Subtype/NChannel/Colorants<</Gold ${separation('Gold')}>>>>]`),
  },
  {
    case: 'a Separation whose colorant name reads neither as UTF-8 nor as Shift_JIS, against one that reads',
    construct: 'spot-name',
    converts: spotFill(separation('Gold')),
    kept: GOLD_SQUARE,
    refuses: spotFill(separation('#FF#FF')),
  },
  {
    case: 'a Separation whose colorant name holds a NUL byte, against one that does not',
    construct: 'spot-name',
    converts: spotFill(separation('AB')),
    kept: paintedSquare({ kind: 'spot', spot: { ...GOLD, name: 'AB' }, tint: 1 }),
    refuses: spotFill(separation('A#00B')),
  },
  {
    case: 'a Separation whose colorant name is empty, against one of one byte',
    construct: 'spot-name',
    converts: spotFill(separation('A')),
    kept: paintedSquare({ kind: 'spot', spot: { ...GOLD, name: 'A' }, tint: 1 }),
    refuses: spotFill(separation('')),
  },
  {
    case: 'a Separation whose colorant name holds U+007F, against one that does not',
    construct: 'spot-name',
    converts: spotFill(separation('AB')),
    kept: paintedSquare({ kind: 'spot', spot: { ...GOLD, name: 'AB' }, tint: 1 }),
    refuses: spotFill(separation('A#7FB')),
  },
  {
    case: 'a colorant name of 128 bytes, against one of 127',
    construct: 'spot-name',
    converts: spotFill(separation('a'.repeat(127))),
    kept: paintedSquare({ kind: 'spot', spot: { ...GOLD, name: 'a'.repeat(127) }, tint: 1 }),
    refuses: spotFill(separation('a'.repeat(128))),
  },
  {
    case: 'an overprinting DeviceGray fill under OPM 1, against one that knocks out',
    construct: 'overprint-mode',
    converts: { content: `/G gs 0 g ${SQUARE}`, resources: '/ExtGState<</G<</op false/OPM 1>>>>' },
    refuses: { content: `/G gs 0 g ${SQUARE}`, resources: '/ExtGState<</G<</op true/OPM 1>>>>' },
  },
  {
    case: 'overprint under OPM 0, against OPM 1',
    construct: 'overprint-mode',
    converts: gs('/op true/OPM 1'),
    kept: { ...SQUARE_ITEM, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, overprint: true } },
    refuses: gs('/op true/OPM 0'),
  },
  // The visible page's five fraction digits write 0.000006 as 0.00001 and 0.000004 as 0, and mode 1 leaves white on no plate, which the writer refuses.
  {
    case: 'an overprinting colour under OPM 1 that the page writes as white, against one with a component it does not write as 0',
    construct: 'overprint-mode',
    converts: { ...gs('/op true/OPM 1'), content: `/G gs 0.000004 0 0 0.000006 k ${SQUARE}` },
    kept: { ...SQUARE_ITEM, fill: { paint: { kind: 'process', cmyk: [0.000004, 0, 0, 0.000006] }, overprint: true } },
    refuses: { ...gs('/op true/OPM 1'), content: `/G gs 0.000004 0 0 0.000004 k ${SQUARE}` },
  },
  {
    case: 'an overprinting DeviceCMYK white under OPM 1, against one that knocks out',
    construct: 'overprint-mode',
    converts: { ...gs('/op false/OPM 1'), content: `/G gs 0 0 0 0 k ${SQUARE}` },
    kept: { ...SQUARE_ITEM, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 0] } } },
    refuses: { ...gs('/op true/OPM 1'), content: `/G gs 0 0 0 0 k ${SQUARE}` },
  },
  {
    case: 'a miter limit of 0.9, against 1',
    construct: 'stroke-style',
    converts: stroked('1 M'),
    kept: styledSquare({ miterLimit: 1 }),
    refuses: stroked('0.9 M'),
  },
  {
    case: 'a miter limit of six decimals, against five',
    construct: 'stroke-style',
    converts: stroked('1.00001 M'),
    kept: styledSquare({ miterLimit: 1.00001 }),
    refuses: stroked('1.000011 M'),
  },
  {
    case: 'a negative dash phase, against 0',
    construct: 'stroke-style',
    converts: stroked('[3 2] 0 d'),
    kept: styledSquare({ dash: { array: [3, 2], phase: 0 } }),
    refuses: stroked('[3 2] -1 d'),
  },
  {
    case: 'a dash length that rounds to 0, against one of 0.00001',
    construct: 'stroke-style',
    converts: stroked('[0.00001 3] 0 d'),
    kept: styledSquare({ dash: { array: [0.00001, 3], phase: 0 } }),
    refuses: stroked('[0.000004 3] 0 d'),
  },
  {
    case: 'a closed subpath of a single point under round caps, which paints a dot, against butt caps, under which it paints nothing',
    construct: 'stroke-style',
    converts: stroked('', '5 5 m h 0 0 10 10 re'),
    kept: STROKED_SQUARE,
    refuses: stroked('1 J', '5 5 m h 0 0 10 10 re'),
  },
];

const annotated = (refused: PageItems['placements'][number]['refused']): PageItems['placements'] => [
  { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [SQUARE_ITEM] }, refused, approximated: [] },
];

// Clip A on the page; clip B set inside layer L1 and kept after its EMC, so that it also clips the fill of layer L2 (ISO 32000-1:2008, 8.11.3.1).
const layered = (catalog: string): SourcePage => ({
  content: `q 0 0 150 80 re W n /OC /L1 BDC 10 10 100 60 re W n 1 0 0 0 k 20 20 30 30 re f EMC /OC /L2 BDC 0 1 0 0 k 60 20 30 30 re f EMC Q 0 0 1 0 k ${SQUARE}`,
  resources: '/Properties<</L1 5 0 R/L2 6 0 R>>',
  objects: [
    { number: 5, body: '<</Type/OCG/Name(L1)>>' },
    { number: 6, body: '<</Type/OCG/Name(L2)>>' },
  ],
  catalog: `/OCProperties<</OCGs[5 0 R 6 0 R]/D<<${catalog}>>>>`,
});
// Scaled by 2 and moved by 10 20, so that the page box maps to the outline 10 20 410 220 exactly.
const scaled: PagePlacement = { matrix: [2, 0, 0, 2, 10, 20], clip: rectangle(10, 20, 410, 220) };
const filled = (cmyk: readonly [number, number, number, number], left: number, bottom: number, right: number, top: number): PathItem => ({
  kind: 'path',
  geometry: rectangle(left, bottom, right, top),
  fill: { paint: { kind: 'process', cmyk } },
});

// Each W n intersects the clip in force, a node whose parent is the one before; ca 0.5 puts the fill in a group of its own.
const nested = (count: number, alpha = '', paint = SQUARE): SourcePage => ({
  content: `${'0 0 200 100 re W n '.repeat(count)}${alpha}${CMYK} 0 1 0 0 K ${paint}`,
  resources: '/ExtGState<</A<</ca 0.5>>>>',
});
// The clips inside a transparency group drawn at ca 0.5, which spends three levels, under the clip of its BBox.
const nestedInGroup = (count: number): SourcePage => ({
  content: '/A gs /X Do',
  resources: '/ExtGState<</A<</ca 0.5>>>>/XObject<</X 5 0 R>>',
  objects: [form('/Group<</S/Transparency>>', `${'0 0 50 50 re W n '.repeat(count)}${CMYK} ${SQUARE}`)],
});
// An outline that leaves the page box, so that the box spends a level of its own.
const PAST_BOX: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(-5, 0, 200, 100) };
const depth = (items: ReadonlyArray<Item>): number => {
  const [first] = items;
  return first === undefined || first.kind === 'path' || first.kind === 'raster' ? 0 : 1 + depth(first.items);
};

const filledAndStroked = (alphas: string): ReadonlyArray<Item> | undefined =>
  convert({ content: `q /G gs ${CMYK} 0 1 0 0 K 0 0 10 10 re B Q`, resources: `/ExtGState<</G<<${alphas}>>>>` }).placements[0]?.item?.items;
const SQUARE_GEOMETRY = rectangle(0, 0, 10, 10);
const BLACK_FILL = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
const MAGENTA_STROKE = { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 1 } as const;

const transparencyGroup = (attributes: string | undefined): string => (attributes === undefined ? '' : `/Group<</S/Transparency${attributes}>>`);

// A transparency group drawn at alpha 0.5 under a W n clip: two overlapping fills, the second under a clip set inside the group.
const grouped = (draws: number, attributes = ''): ReadonlyArray<Item> | undefined =>
  convert({
    content: `q 0 0 120 90 re W n /A gs ${'/F Do '.repeat(draws)}Q`,
    resources: '/ExtGState<</A<</ca 0.5>>>>/XObject<</F 5 0 R>>',
    objects: [
      {
        number: 5,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 100 80]/Group<</S/Transparency${attributes}>>`,
          `${CMYK} 10 10 40 40 re f q 30 30 50 40 re W n 1 0 0 0 k 30 30 40 40 re f Q`,
        ),
      },
    ],
  }).placements[0]?.item?.items;
const GROUP_ITEM: Item = {
  kind: 'group',
  opacity: 0.5,
  isolated: false,
  items: [
    {
      kind: 'clipGroup',
      clip: rectangle(0, 0, 100, 80),
      items: [
        { kind: 'path', geometry: rectangle(10, 10, 50, 50), fill: BLACK_FILL },
        {
          kind: 'clipGroup',
          clip: rectangle(30, 30, 80, 70),
          items: [{ kind: 'path', geometry: rectangle(30, 30, 70, 70), fill: { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } } }],
        },
      ],
    },
  ],
};

const boxed = (clip: PathGeometry, matrix: PagePlacement['matrix'] = [1, 0, 0, 1, 0, 0]): ReadonlyArray<Item> | undefined =>
  convert({ content: `${CMYK} ${SQUARE}` }, { placements: [{ matrix, clip }] }).placements[0]?.item?.items;

// The paths of the placements test; `turned` is the outline `re` draws under its quarter turn, the last corner at height `last`.
const blackFill = (geometry: PathGeometry): PathItem => ({ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } });
const magentaStroke = (geometry: PathGeometry): PathItem => ({ kind: 'path', geometry, stroke: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 1 } });
const turned = (left: number, bottom: number, right: number, top: number, last: number): PathGeometry => ({
  subpaths: [
    {
      start: [right, bottom],
      segments: [
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
        { kind: 'line', to: [left, last] },
      ],
    },
  ],
});

// A transparency group drawn at ca -0.5, holding `content`.
const negative = (content: string, objects: ReadonlyArray<TestObject> = []): SourcePage => ({
  content: '/A gs /X Do',
  resources: '/ExtGState<</A<</ca -0.5>>>>/XObject<</X 5 0 R>>',
  objects: [
    {
      number: 5,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Group<</S/Transparency>>/Resources<</ExtGState<</B<</ca -1>>>>/XObject<</Y 6 0 R>>>>',
        content,
      ),
    },
    ...objects,
  ],
});
// A square stroked, or filled and stroked, at `width`.
const wide = (width: string, operator: string): PageItems => convert({ content: `${CMYK} 0 0 0 1 K ${width} w 0 0 10 10 re ${operator}` });

// The one placement at the origin, holding `items`, with the approximations made.
const placed = (
  items: ReadonlyArray<Item>,
  approximated: ReadonlyArray<{ readonly approximation: Approximation; readonly count: number }> = [],
): PageItems['placements'] => [{ item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items }, refused: [], approximated }];
const ICC_FILL = spotFill('[/ICCBased 5 0 R]', '0 0.25 0.75 0.125', [ICC_PROFILE(4)]);
const ICC_SQUARE = paintedSquare({ kind: 'process', cmyk: [0, 0.25, 0.75, 0.125] });
// K = t², so that at 0.5 the alternate is 0.25 while the full tint gives 1 and twice the painted alternate 0.5.
const SQUARED = (number = 5): TestObject => ({
  number,
  body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', '{ dup mul 0 exch 0 exch 0 exch }'),
});
const BLACK = { name: 'Black ink', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } } as const satisfies SpotColor;

const overprintingIcc = (mode: number, components = '0 0.25 0.75 0.125'): SourcePage => ({
  ...ICC_FILL,
  content: `/G gs ${spotFill('', components).content}`,
  resources: `${ICC_FILL.resources ?? ''}/ExtGState<</G<</op true/OPM ${String(mode)}>>>>`,
});
// The bits of the double after `value`, towards positive infinity.
const nextAbove = (value: number): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + 1n);
  return view.getFloat64(0);
};
const TOLERANCE = 0.5 / 100_000;

// K = 2t at tint 0.5 or K = t, with K's range 0 to 2.
const scaledTint = (program: string): SourcePage =>
  spotFill(separation('Gold', '/DeviceCMYK 5 0 R'), '0.5', [{ number: 5, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 2]', program) }]);
// Gold as A, then B, a colorant of the same name whose alternate at 1.0 is `second`, painted by `content`.
const twice = (second: string, content = `/A cs 1 sc ${SQUARE} /B cs 1 sc 20 0 10 10 re f`): SourcePage => ({
  content,
  resources: `/ColorSpace<</A ${separation('Gold')}/B ${separation('Gold', `/DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${second}]/N 1>>`)}>>`,
});

// A positive number below 1 as a PDF real, which has no exponent (ISO 32000-1:2008, 7.3.3), in as many digits as tell it from every other double.
const plainDecimal = (value: number): string => {
  const [mantissa = '', exponent = '0'] = value.toExponential().split('e');
  return `0.${'0'.repeat(-Number(exponent) - 1)}${mantissa.replace('.', '')}`;
};

// A cyan in an ICCBased CMYK space whose Range runs to 2.
const ranged = (cyan: number): SourcePage => ({
  content: `/I cs ${String(cyan)} 0 0 0 sc ${SQUARE}`,
  resources: '/ColorSpace<</I[/ICCBased 5 0 R]>>',
  objects: [{ number: 5, body: streamBody('/N 4/Range[0 2 0 2 0 2 0 2]', '') }],
});

// A stroke in Gold in the style given, then a fill in a colorant of the same name with another alternate.
const strokedThenFilled = (style: string): SourcePage => twice('0 0.25 0.75 0.5', `/A CS 1 SC ${style} 0 0 10 10 re S /B cs 1 sc 20 0 10 10 re f`);

// The constructs each placement refuses and how many items it holds.
const outcomes = (page: SourcePage, ...placements: ReadonlyArray<PagePlacement>) =>
  convert(page, { placements }).placements.map(placement => [placement.refused.map(({ construct }) => construct), placement.item?.items.length]);

// How often the path of one thin stroke is mapped under a placement's matrix.
const mapped = (matrix: PagePlacement['matrix']): number => {
  vi.mocked(strokeGeometryOf).mockClear();
  convert({ content: '0 0 0 1 K 0.1 w 10 10 30 20 re S' }, { placements: [{ matrix, clip: rectangle(0, 0, 200, 100) }] });
  return vi.mocked(strokeGeometryOf).mock.calls.length;
};

// Two sides of a right triangle 10 pt on a side, from `left` along the bottom.
const corner = (left: number): Subpath => ({
  start: [left, 0],
  segments: [
    { kind: 'line', to: [left + 10, 0] },
    { kind: 'line', to: [left + 10, 10] },
  ],
});

describe('convertPageToItems', () => {
  it.each(ROWS)('converts or refuses as $construct: $case', ({ construct, converts, kept = SQUARE_ITEM, refuses }) => {
    expect(convert(converts).placements).toStrictEqual([{ item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [kept] }, refused: [], approximated: [] }]);
    expect(convert(refuses).placements).toStrictEqual([{ item: undefined, refused: [{ construct, count: 1 }], approximated: [] }]);
  });

  it('refuses the paints of a printable annotation by default and converts the page content alone with annotations none', () => {
    const page: SourcePage = {
      content: `${CMYK} ${SQUARE}`,
      entries: '/Annots[5 0 R]',
      objects: [
        { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]', `${CMYK} 0 0 50 50 re f`) },
      ],
    };
    expect(convert(page).placements).toStrictEqual(annotated([{ construct: 'annotation', count: 1 }]));
    expect(convert(page, { annotations: 'none' }).placements).toStrictEqual(annotated([]));
  });

  it('counts each construct over the page in the order first met', () => {
    expect(convert({ content: `1 0 0 rg ${SQUARE} /S sh ${SQUARE} /S sh 1 0 0 rg ${SQUARE}`, resources: `/Shading<</S ${FOCAL}>>` }).placements).toStrictEqual([
      {
        item: undefined,
        refused: [
          { construct: 'color-space', count: 3 },
          { construct: 'shading', count: 2 },
        ],
        approximated: [],
      },
    ]);
  });

  it('refuses a paint two rows refuse under the earlier, blend mode before colour space', () => {
    expect(convert({ content: `/G gs 1 0 0 rg ${SQUARE}`, resources: '/ExtGState<</G<</BM/HardLight>>>>' }).placements[0]?.refused).toStrictEqual([
      { construct: 'blend-mode', count: 1 },
    ]);
  });

  it.each([
    { op: true, OP: false },
    { op: false, OP: true },
  ])('carries overprint under OPM 1 on fills and strokes, op $op and OP $OP', ({ op, OP }) => {
    const page: SourcePage = {
      content: `/G gs ${CMYK} 0 1 0 0 K 0 0 10 10 re B`,
      resources: `/ExtGState<</G<</op ${String(op)}/OP ${String(OP)}/OPM 1>>>>`,
    };
    const fill = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
    const stroke = { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 1 } as const;
    expect(convert(page).placements[0]?.item?.items).toStrictEqual([
      { ...SQUARE_ITEM, fill: op ? { ...fill, overprint: true } : fill, stroke: OP ? { ...stroke, overprint: true } : stroke },
    ]);
  });

  it('takes the walk complete flag and warnings', () => {
    // No EI ends the inline image, whose data the walk reads to the end of the stream.
    expect(convert({ content: `BI /IM true /W 8 /H 1 ID A ${CMYK} ${SQUARE}` })).toStrictEqual({
      placements: [{ item: undefined, refused: [{ construct: 'inline-image', count: 1 }], approximated: [] }],
      complete: false,
      warnings: [expect.objectContaining({ code: 'renderers-differ' })],
    });
    expect(convert({ content: `${CMYK} ${SQUARE}` })).toStrictEqual({ placements: annotated([]), complete: true, warnings: [] });
  });

  it('reads the box and the optional content the options name', () => {
    const cropped: SourcePage = { content: `${CMYK} 30 40 10 10 re f`, entries: '/CropBox[10 20 110 70]' };
    expect(convert(cropped, { placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 100, 50) }] }).placements[0]?.item?.items).toStrictEqual([
      filled([0, 0, 0, 1], 20, 20, 30, 30),
    ]);
    expect(convert(cropped, { box: 'MediaBox' }).placements[0]?.item?.items).toStrictEqual([filled([0, 0, 0, 1], 30, 40, 40, 50)]);
    // The catalog turns L1 off, and the selection turns L1 on and L2 off.
    expect(
      convert(layered('/OFF[5 0 R]'), { placements: [scaled], optionalContent: { on: [{ kind: 'reference', objectNumber: 5, generation: 0 }] } }).placements[0]
        ?.item?.items,
    ).toStrictEqual([
      {
        kind: 'clipGroup',
        clip: rectangle(10, 20, 310, 180),
        items: [{ kind: 'clipGroup', clip: rectangle(30, 40, 230, 160), items: [filled([1, 0, 0, 0], 50, 60, 110, 120)] }],
      },
      filled([0, 0, 1, 0], 10, 20, 30, 40),
    ]);
  });

  it('refuses an annotation that is not printed only when annotations is all', () => {
    const page: SourcePage = {
      content: `${CMYK} ${SQUARE}`,
      entries: '/Annots[5 0 R]',
      objects: [
        { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]', `${CMYK} 0 0 50 50 re f`) },
      ],
    };
    expect(convert(page).placements).toStrictEqual(annotated([]));
    expect(convert(page, { annotations: 'all' }).placements).toStrictEqual(annotated([{ construct: 'annotation', count: 1 }]));
  });

  describe('clips and optional content', () => {
    it('nests the clip chain outermost first across an optional content boundary', () => {
      expect(convert(layered(''), { placements: [scaled] }).placements).toStrictEqual([
        {
          item: {
            kind: 'clipGroup',
            clip: scaled.clip,
            items: [
              {
                kind: 'clipGroup',
                clip: rectangle(10, 20, 310, 180),
                items: [
                  {
                    kind: 'clipGroup',
                    clip: rectangle(30, 40, 230, 160),
                    items: [filled([1, 0, 0, 0], 50, 60, 110, 120), filled([0, 1, 0, 0], 130, 60, 190, 120)],
                  },
                ],
              },
              filled([0, 0, 1, 0], 10, 20, 30, 40),
            ],
          },
          refused: [],
          approximated: [],
        },
      ]);
    });

    it('gives no item for a paint under a clip of subpaths without a segment, which encloses no area', () => {
      expect(convert({ content: `0 0 m 5 5 m W n ${CMYK} ${SQUARE}` }).placements).toStrictEqual([{ item: undefined, refused: [], approximated: [] }]);
    });

    it('gives no item for a paint optional content hides while the clip set in its layer still clips the next layer', () => {
      expect(convert(layered('/OFF[5 0 R]'), { placements: [scaled] }).placements[0]?.item?.items).toStrictEqual([
        {
          kind: 'clipGroup',
          clip: rectangle(10, 20, 310, 180),
          items: [{ kind: 'clipGroup', clip: rectangle(30, 40, 230, 160), items: [filled([0, 1, 0, 0], 130, 60, 190, 120)] }],
        },
        filled([0, 0, 1, 0], 10, 20, 30, 40),
      ]);
    });

    it('drops a clip with nothing painted under it and gives no item for a paint at alpha 0', () => {
      expect(convert({ content: `q 0 0 50 50 re W n Q /G gs ${CMYK} ${SQUARE}`, resources: '/ExtGState<</G<</ca 0>>>>' }).placements).toStrictEqual([
        { item: undefined, refused: [], approximated: [] },
      ]);
    });

    // `depth` counts the placement's clip, the box, the clips and the groups around the item.
    it.each([
      { case: 'a fill', page: (count: number) => nested(count), placement: AT_ORIGIN, deepest: 25, depth: 26, count: 1 },
      {
        case: 'a fill in a group of its alpha, which spends three levels',
        page: (count: number) => nested(count, '/A gs '),
        placement: AT_ORIGIN,
        deepest: 22,
        depth: 24,
        count: 1,
      },
      { case: 'a fill inside the page box clip', page: (count: number) => nested(count), placement: PAST_BOX, deepest: 24, depth: 26, count: 1 },
      {
        case: 'B, its fill and stroke one item, inside the page box clip',
        page: (count: number) => nested(count, '', '0 0 10 10 re B'),
        placement: PAST_BOX,
        deepest: 24,
        depth: 26,
        count: 2,
      },
      { case: 'a fill inside a transparency group of alpha 0.5 and its BBox', page: nestedInGroup, placement: AT_ORIGIN, deepest: 21, depth: 24, count: 1 },
    ])('writes $case under the most clips the page nests and refuses it under one more', ({ page, placement, deepest, depth: levels, count }) => {
      const kept = convert(page(deepest), { placements: [placement] }).placements[0];
      expect([kept?.refused, depth(kept?.item === undefined ? [] : [kept.item])]).toStrictEqual([[], levels]);
      expect(convert(page(deepest + 1), { placements: [placement] }).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'nesting-depth', count }], approximated: [] },
      ]);
    });
  });

  it('reads each node of a clip chain the walk shares between paints once', () => {
    const document = loadDocument(sourcePdf({ content: `${'0 0 200 100 re W n '.repeat(30)}${CMYK} ${`${SQUARE} `.repeat(40)}` }));
    vi.mocked(hasSegment).mockClear();
    // 30 nodes under 40 fills: each node once plus each fill's own path once, 70 reads, where reading the chain for each paint reads 1,240.
    expect(converted(document, { placements: [AT_ORIGIN, AT_ORIGIN] }).result.placements[0]?.refused).toStrictEqual([
      { construct: 'nesting-depth', count: 40 },
    ]);
    expect(vi.mocked(hasSegment)).toHaveBeenCalledTimes(70);
  });

  // Two fills, B as a fill and a stroke, and a fill and a stroke of a path without a segment, which paint nothing.
  it.each([
    { count: 25, held: true, refused: [[], [{ construct: 'nesting-depth', count: 4 }]] },
    { count: 26, held: false, refused: [[{ construct: 'nesting-depth', count: 4 }], [{ construct: 'nesting-depth', count: 4 }]] },
  ])('holds the paints under $count clips only where a placement can write them', ({ count, held, refused }) => {
    const document = loadDocument(sourcePdf(nested(count, '', `${SQUARE} ${SQUARE} 0 0 10 10 re B 0 0 m f 0 0 m S`)));
    vi.mocked(areaOf).mockClear();
    const result = convertPageToItems(document, 0, { placements: [AT_ORIGIN, PAST_BOX] });
    // The placements map the area of each fill they hold; a paint refused for the page is never mapped.
    expect(vi.mocked(areaOf).mock.calls.length > 0).toBe(held);
    expect(result.placements.map(placement => placement.refused)).toStrictEqual(refused);
  });

  describe('alpha and transparency groups', () => {
    it('writes B at alpha constants 1 as one item', () => {
      expect(filledAndStroked('/ca 1/CA 1')).toStrictEqual([{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL, stroke: MAGENTA_STROKE }]);
    });

    it('keeps a fill and a stroke of the same path apart when a clip is set between them', () => {
      expect(convert({ content: `${CMYK} 0 1 0 0 K 0 0 10 10 re f 0 0 5 5 re W n 0 0 10 10 re S` }).placements[0]?.item?.items).toStrictEqual([
        { kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL },
        { kind: 'clipGroup', clip: rectangle(0, 0, 5, 5), items: [{ kind: 'path', geometry: SQUARE_GEOMETRY, stroke: MAGENTA_STROKE }] },
      ]);
    });

    it('writes B* at alpha constants 1 as one item under the even-odd rule, though its fill and stroke differ in rule', () => {
      expect(convert({ content: `${CMYK} 0 1 0 0 K 0 0 10 10 re B*` }).placements[0]?.item?.items).toStrictEqual([
        { kind: 'path', geometry: { ...SQUARE_GEOMETRY, fillRule: 'evenodd' }, fill: BLACK_FILL, stroke: MAGENTA_STROKE },
      ]);
    });

    // ISO 32000-1:2008, 11.7.4.4: one operator that fills and strokes composites them as one group, in which the stroke knocks the fill out.
    it.each([
      { case: 'without overprint', state: '/ca 0.5/CA 0.5', fill: null, stroke: null },
      { case: 'both overprinting', state: '/ca 0.5/CA 0.5/OP true/op true/OPM 1', fill: { overprint: true }, stroke: { overprint: true } },
      { case: 'its fill alone overprinting', state: '/ca 0.5/CA 0.5/OP false/op true/OPM 1', fill: { overprint: true }, stroke: null },
    ])('writes B at one alpha constant, $case, as one item in one group of that alpha', ({ state, fill, stroke }) => {
      expect(filledAndStroked(state)).toStrictEqual([
        {
          kind: 'group',
          opacity: 0.5,
          items: [{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: { ...BLACK_FILL, ...fill }, stroke: { ...MAGENTA_STROKE, ...stroke } }],
        },
      ]);
    });

    it.each([
      { state: '/ca 0.5/CA 0.25', count: 2 },
      { state: '/ca 1/CA 0.5', count: 2 },
      { state: '/ca 0.5/CA 1/OP true/op true/OPM 1', count: 2 },
      { state: '/ca 0.5/CA 0.5/OP true/op false/OPM 1', count: 2 },
      // The stroke leaves no mark of its own, but knocks the fill out below it.
      { state: '/ca 0.5/CA 0', count: 1 },
    ])('refuses B under $state, and not the paints beside it, as knockout', ({ state, count }) => {
      const page = { content: `${CMYK} 0 1 0 0 K 0 0 10 10 re f /G gs 0 0 10 10 re B 50 40 20 30 re f`, resources: `/ExtGState<</G<<${state}>>>>` };
      const [converted] = convert(page).placements;
      expect([converted?.item?.items.length, converted?.refused]).toStrictEqual([2, [{ construct: 'knockout', count }]]);
    });

    // ISO 32000-1:2008, 11.7.4.4: the stroke knocks out the fill of its operator, which a stroke refused for a construct of its own does too, unless an opaque stroke would hide the fill under it.
    it.each([
      { stroke: '0 1 0 0 K', state: '/ca 1/CA 0.5/OP true/op false/OPM 0', construct: 'overprint-mode', kept: false },
      { stroke: '0 1 0 0 K', state: '/ca 0.5/CA 1/OP true/op false/OPM 0', construct: 'overprint-mode', kept: false },
      { stroke: '1 0 0 RG', state: '/ca 0.5/CA 0.5', construct: 'color-space', kept: false },
      { stroke: '1 0 0 RG', state: '/ca 0.5/CA 1', construct: 'color-space', kept: true },
      { stroke: '0 1 0 0 K', state: '/ca 1/CA 1/OP true/op false/OPM 0', construct: 'overprint-mode', kept: true },
    ])('refuses the fill of B with its stroke $stroke refused under $state: $construct, unless it is kept: $kept', ({ stroke, state, construct, kept }) => {
      const page = { content: `${CMYK} ${stroke} /G gs 0 0 10 10 re B 50 40 20 30 re f`, resources: `/ExtGState<</G<<${state}>>>>` };
      const [converted] = convert(page).placements;
      expect([converted?.item?.items.length, converted?.refused]).toStrictEqual([
        kept ? 2 : 1,
        kept
          ? [{ construct, count: 1 }]
          : [
              { construct: 'knockout', count: 1 },
              { construct, count: 1 },
            ],
      ]);
    });

    // The walk gives a stroke in a tiling pattern's colour as the paints of its cell alone.
    describe("the fill of B whose stroke is in a tiling pattern's colour", () => {
      const CELL = '1 g 0 0 5 5 re f';
      // The pattern, object 5, whose cell of `content` finds a state for each case, the group 6 and the pattern 7 painting a square, and the images 8, without a soft mask, 9, with one, and 10, with one in its data.
      const tiled = (content: string): SourcePage => ({
        content: `${CMYK} /Pattern CS /P SCN /G gs 0 0 10 10 re B 50 40 20 30 re f`,
        objects: [
          {
            number: 5,
            body: streamBody(
              '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</Half<</ca 0.5>>/None<</ca 0>>/Over<</op true/OPM 1>>/Multiply<</BM/Multiply>>/Masked<</SMask<</S/Luminosity/G 6 0 R>>>>>>/XObject<</X 6 0 R/Plain 8 0 R/Soft 9 0 R/Inner 10 0 R>>/Pattern<</Q 7 0 R>>>>',
              content,
            ),
          },
          { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 5 5]/Group<</S/Transparency/CS/DeviceGray>>', CELL) },
          { number: 7, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', CELL) },
          ...['/SMaskInData 0', '/SMask 8 0 R', '/SMaskInData 1/Filter/JPXDecode'].map((entries, at) => ({
            number: 8 + at,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray${entries}`, '\u0040'),
          })),
        ],
      });

      it.each([
        { state: '/ca 1/CA 0.5', cell: CELL, paints: 1, kept: false },
        { state: '/ca 1/CA 0', cell: CELL, paints: 1, kept: false },
        { state: '/ca 0.5/CA 0.5', cell: CELL, paints: 1, kept: false },
        { state: '/ca 0.5/CA 1/OP true/op false/OPM 1', cell: CELL, paints: 1, kept: false },
        // A cell that paints nothing, as in the Pattern space's initial colour (8.6.8, Table 74), knocks nothing out.
        { state: '/ca 1/CA 0.5', cell: '', paints: 0, kept: true },
        { state: '/ca 1/CA 0.5', cell: '/Pattern cs 0 0 5 5 re f', paints: 0, kept: true },
        // An opaque stroke hides the fill under it wherever its cell paints, unless a paint of the cell lets what is below show.
        { state: '/ca 0.5/CA 1', cell: `${CELL} /Plain Do /X Do`, paints: 3, kept: true },
        { state: '/ca 0.5/CA 1', cell: '1 g 0 0 2 5 re f /Half gs 2 0 3 5 re f', paints: 2, kept: false },
        { state: '/ca 0.5/CA 1', cell: `/None gs ${CELL}`, paints: 0, kept: false },
        { state: '/ca 0.5/CA 1', cell: `/Over gs ${CELL}`, paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: `/Multiply gs ${CELL}`, paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: '1 g 0 0 2 5 re f /Masked gs 2 0 3 5 re f', paints: 2, kept: false },
        { state: '/ca 0.5/CA 1', cell: '/Half gs /X Do', paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: '/Half gs /Pattern cs /Q scn 0 0 5 5 re f', paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: '/Multiply gs /Pattern cs /Q scn 0 0 5 5 re f', paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: '/Pattern cs /Q scn 0 0 5 5 re f', paints: 1, kept: true },
        { state: '/ca 0.5/CA 1', cell: '/Soft Do', paints: 1, kept: false },
        { state: '/ca 0.5/CA 1', cell: '/Inner Do', paints: 1, kept: false },
        // At alpha constants of 1 the stroke composites over the fill as over any paint below it.
        { state: '/ca 1/CA 1/OP true/op true/OPM 1', cell: `/Half gs ${CELL}`, paints: 1, kept: true },
      ])('is refused with it under $state and a cell of $cell, unless it is kept: $kept', ({ state, cell, paints, kept }) => {
        const [converted] = convert({ ...tiled(cell), resources: `/Pattern<</P 5 0 R>>/ExtGState<</G<<${state}>>>>` }).placements;
        const refused = [...(kept ? [] : [{ construct: 'knockout', count: 1 }]), ...(paints === 0 ? [] : [{ construct: 'tiling-pattern', count: paints }])];
        expect([converted?.item?.items.length, converted?.refused]).toStrictEqual([kept ? 2 : 1, refused]);
      });

      it('is kept before a stroke of the same path in that colour that another operator paints', () => {
        const page = { ...tiled(CELL), content: `${CMYK} /Pattern CS /P SCN /G gs 0 0 10 10 re f 0 0 10 10 re S` };
        const [converted] = convert({ ...page, resources: '/Pattern<</P 5 0 R>>/ExtGState<</G<</CA 0.5>>>>' }).placements;
        expect([converted?.item?.items, converted?.refused]).toStrictEqual([
          [{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL }],
          [{ construct: 'tiling-pattern', count: 1 }],
        ]);
      });
    });

    it.each([
      { state: '/ca 0.5/CA 0.5', refused: ['stroke-transform', 'knockout'], kept: 0 },
      { state: '/ca 1/CA 1', refused: ['stroke-transform'], kept: 1 },
    ])('leaves the fill of B out of a placement that refuses its pen under $state only where the stroke knocks it out', ({ state, refused, kept }) => {
      const uneven: PagePlacement = { matrix: [2, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 400, 100) };
      const page = { content: `${CMYK} 0 1 0 0 K /G gs 0 0 10 10 re B`, resources: `/ExtGState<</G<<${state}>>>>` };
      const { placements } = convert(page, { placements: [uneven, AT_ORIGIN] });
      expect(placements.map(placement => [placement.item?.items.length ?? 0, placement.refused])).toStrictEqual([
        [kept, refused.map(construct => ({ construct, count: 1 }))],
        [1, []],
      ]);
    });

    it('keeps apart a fill and a stroke of one path painted by two operators at one alpha constant below 1', () => {
      expect(
        convert({ content: `/G gs ${CMYK} 0 1 0 0 K 0 0 10 10 re f 0 0 10 10 re S`, resources: '/ExtGState<</G<</ca 0.5/CA 0.5>>>>' }).placements[0]?.item
          ?.items,
      ).toStrictEqual([
        { kind: 'group', opacity: 0.5, items: [{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL }] },
        { kind: 'group', opacity: 0.5, items: [{ kind: 'path', geometry: SQUARE_GEOMETRY, stroke: MAGENTA_STROKE }] },
      ]);
    });

    it('keeps the fill before a stroke at CA 0 that another operator paints', () => {
      const content = `/G gs ${CMYK} 0 0 10 10 re f 0 0 10 10 re S 10 10 m S`;
      expect(convert({ content, resources: '/ExtGState<</G<</CA 0>>>>' }).placements[0]?.item?.items).toStrictEqual([
        { kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL },
      ]);
    });

    it('splits B at ca 0.5 and CA 1, the stroke outside any group', () => {
      expect(filledAndStroked('/ca 0.5')).toStrictEqual([
        { kind: 'group', opacity: 0.5, items: [{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL }] },
        { kind: 'path', geometry: SQUARE_GEOMETRY, stroke: MAGENTA_STROKE },
      ]);
    });

    it.each([
      { case: 'a paint at ca -1', page: negative(`/B gs ${CMYK} ${SQUARE}`) },
      {
        case: 'a paint at ca 1 in a second group drawn at ca -1',
        page: negative('/B gs /Y Do', [
          { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Group<</S/Transparency>>', `${CMYK} ${SQUARE}`) },
        ]),
      },
    ])('gives no item for $case in a group drawn at ca -0.5, though the product of the alphas is positive', ({ page }) => {
      expect(convert(page).placements).toStrictEqual([{ item: undefined, refused: [], approximated: [] }]);
    });

    it('writes B at alpha constants above 1 as one item, as at 1', () => {
      expect(filledAndStroked('/ca 2/CA 2')).toStrictEqual([{ kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL, stroke: MAGENTA_STROKE }]);
    });

    it('puts the paints of one draw of a group in one group inside the clip it is drawn under, holding its BBox and inner clips', () => {
      expect(grouped(1)).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 120, 90), items: [GROUP_ITEM] }]);
    });

    it('carries the isolated attribute of a group', () => {
      expect(grouped(1, '/I true')).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 120, 90), items: [{ ...GROUP_ITEM, isolated: true }] }]);
    });

    // Form 5 fills one square and then another over it, in a graphics state that overprints or not, and form 6 draws form 5.
    const SECOND = rectangle(20, 20, 30, 30);
    const OVERPRINTS = '/ExtGState<</O<</OP true/op true/OPM 1>>>>';
    const inGroups = (inner: string, outer: string, state = '/O gs'): ReadonlyArray<Item> | undefined =>
      convert({
        content: '/F Do',
        resources: '/XObject<</F 6 0 R>>',
        objects: [
          {
            number: 5,
            body: streamBody(
              `/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<<${OVERPRINTS}>>${inner}`,
              `0 1 0 0 k 0 0 10 10 re f ${state} ${CMYK} 20 20 10 10 re f`,
            ),
          },
          { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<</XObject<</G 5 0 R>>>>${outer}`, '/G Do') },
        ],
      }).placements[0]?.item?.items;
    const PAGE_BOX = rectangle(0, 0, 200, 100);
    const paints = (overprint: { readonly overprint?: boolean }): ReadonlyArray<Item> => [
      { kind: 'path', geometry: SQUARE_GEOMETRY, fill: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } } },
      { kind: 'path', geometry: SECOND, fill: { ...BLACK_FILL, ...overprint } },
    ];
    const ISOLATED = '/Group<</S/Transparency/I true>>';
    const boxes = (items: ReadonlyArray<Item>): ReadonlyArray<Item> => [
      { kind: 'clipGroup', clip: PAGE_BOX, items: [{ kind: 'clipGroup', clip: PAGE_BOX, items }] },
    ];
    it.each<[string, ReadonlyArray<Item> | undefined, ReadonlyArray<Item>]>([
      [
        'the isolated group a paint overprints in, with every paint of the group',
        inGroups(ISOLATED, ''),
        [
          {
            kind: 'clipGroup',
            clip: PAGE_BOX,
            items: [{ kind: 'group', opacity: 1, isolated: true, items: [{ kind: 'clipGroup', clip: PAGE_BOX, items: paints({ overprint: true }) }] }],
          },
        ],
      ],
      ['no isolated group in which nothing overprints', inGroups(ISOLATED, '', ''), boxes(paints({}))],
      ['no group that is not isolated', inGroups('/Group<</S/Transparency>>', ''), boxes(paints({ overprint: true }))],
      [
        'the isolated group around one that is not isolated',
        inGroups('/Group<</S/Transparency>>', ISOLATED),
        [{ kind: 'group', opacity: 1, isolated: true, items: boxes(paints({ overprint: true })) }],
      ],
      ['the innermost of two isolated groups', inGroups(ISOLATED, ISOLATED), inGroups(ISOLATED, '') ?? []],
    ])('keeps at alpha 1 %s', (_, items, expected) => {
      expect(items).toStrictEqual(expected);
    });

    describe('blend modes', () => {
      const MULTIPLY = '/ExtGState<</M<</BM/Multiply>>/H<</BM/Multiply/ca 0.5/CA 0.5>>/S<</BM/Screen>>>>';
      const blendedItems = (content: string): ReadonlyArray<Item> | undefined => convert({ content, resources: MULTIPLY }).placements[0]?.item?.items;
      const FILLED: Item = { kind: 'path', geometry: SQUARE_GEOMETRY, fill: BLACK_FILL };
      const STROKED: Item = { kind: 'path', geometry: SQUARE_GEOMETRY, stroke: MAGENTA_STROKE };

      it.each<[string, string, ReadonlyArray<Item>]>([
        ['a fill', `/M gs ${CMYK} ${SQUARE}`, [{ kind: 'group', opacity: 1, blendMode: 'Multiply', items: [FILLED] }]],
        ['a fill at ca 0.5', `/H gs ${CMYK} ${SQUARE}`, [{ kind: 'group', opacity: 0.5, blendMode: 'Multiply', items: [FILLED] }]],
        ['a stroke', '/M gs 0 1 0 0 K 0 0 10 10 re S', [{ kind: 'group', opacity: 1, blendMode: 'Multiply', items: [STROKED] }]],
        [
          'a fill and a stroke of the same path that two operators paint',
          `/M gs ${CMYK} ${SQUARE} 0 1 0 0 K 0 0 10 10 re S`,
          [
            { kind: 'group', opacity: 1, blendMode: 'Multiply', items: [FILLED] },
            { kind: 'group', opacity: 1, blendMode: 'Multiply', items: [STROKED] },
          ],
        ],
        [
          'a fill, but not the stroke of the same path in Normal after it',
          `q /M gs ${CMYK} ${SQUARE} Q 0 1 0 0 K 0 0 10 10 re S`,
          [{ kind: 'group', opacity: 1, blendMode: 'Multiply', items: [FILLED] }, STROKED],
        ],
      ])('puts %s in Multiply in a group of its own in that mode', (_, content, expected) => {
        expect(blendedItems(content)).toStrictEqual(expected);
      });

      it.each([
        ['a fill and stroke at alpha constants of 1', '/M gs'],
        ['a fill and stroke at alpha constants of 0.5', '/H gs'],
      ])('refuses %s of one operator in Multiply, the stroke of which knocks the fill out', (_, state) => {
        expect(convert({ content: `${state} ${CMYK} 0 1 0 0 K 0 0 10 10 re B`, resources: MULTIPLY }).placements).toStrictEqual([
          { item: undefined, refused: [{ construct: 'knockout', count: 2 }], approximated: [] },
        ]);
      });

      // Form 5 fills a square over another under `state`, in a group with the entries `inner`, which form 6 draws under `drawn` in one with the entries `outer`; the page draws form 6 over a square of its own.
      const scene = ({ state = '', drawn = '', inner = '', outer = '' }: { state?: string; drawn?: string; inner?: string; outer?: string }): SourcePage => ({
        content: `0 0 1 0 k 0 0 25 25 re f /F Do`,
        resources: '/XObject<</F 6 0 R>>',
        entries: '/Group<</S/Transparency/CS/DeviceCMYK>>',
        objects: [
          {
            number: 5,
            body: streamBody(
              `/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<<${MULTIPLY}>>/Group<</S/Transparency${inner}>>`,
              `0 0.75 0 0 k 0 0 10 10 re f ${state} 0.5 0 0 0 k 5 5 25 25 re f`,
            ),
          },
          {
            number: 6,
            body: streamBody(
              `/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<<${MULTIPLY}/XObject<</G 5 0 R>>>>/Group<</S/Transparency${outer}>>`,
              `${drawn} /G Do`,
            ),
          },
        ],
      });
      const isolatedPage = (options: Parameters<typeof scene>[0]): SourcePage => ({
        ...scene(options),
        entries: '/Group<</S/Transparency/I true/CS/DeviceCMYK>>',
      });
      const groupsIn = (items: ReadonlyArray<Item>): ReadonlyArray<string> =>
        items.flatMap(item =>
          item.kind === 'group'
            ? [`${item.blendMode ?? 'Normal'}${item.isolated === true ? ' isolated' : ''}`, ...groupsIn(item.items)]
            : item.kind === 'clipGroup'
              ? groupsIn(item.items)
              : [],
        );
      const SCENES = [
        { case: 'a paint in Multiply in no isolated group', page: scene({ state: '/M gs' }), groups: ['Multiply'] },
        { case: 'a paint in Multiply in an isolated group', page: scene({ state: '/M gs', inner: '/I true' }), groups: ['Normal isolated', 'Multiply'] },
        {
          case: 'a paint in Multiply in a group in an isolated one',
          page: scene({ state: '/M gs', outer: '/I true' }),
          groups: ['Normal isolated', 'Multiply'],
        },
        { case: 'a group in Multiply', page: scene({ drawn: '/M gs' }), groups: ['Multiply'] },
        { case: 'a group in Multiply in an isolated one', page: scene({ drawn: '/M gs', outer: '/I true' }), groups: ['Normal isolated', 'Multiply'] },
        { case: 'an isolated group in Multiply', page: scene({ drawn: '/M gs', inner: '/I true' }), groups: ['Multiply isolated'] },
        {
          case: 'a paint in Screen in a group in Multiply at ca 0.5',
          page: scene({ state: '/S gs', drawn: '/H gs' }),
          groups: ['Multiply', 'Screen'],
        },
        { case: 'an isolated group in which nothing blends', page: scene({ inner: '/I true', outer: '/I true' }), groups: [] },
        { case: 'a paint in Multiply on a page whose own group is isolated', page: isolatedPage({ state: '/M gs' }), groups: ['Normal isolated', 'Multiply'] },
        { case: 'a group in Multiply on a page whose own group is isolated', page: isolatedPage({ drawn: '/M gs' }), groups: ['Normal isolated', 'Multiply'] },
        { case: 'an isolated group in Normal on a page whose own group is isolated', page: isolatedPage({ inner: '/I true' }), groups: [] },
      ];

      it.each([
        { group: '/I true', groups: ['Normal isolated'] },
        { group: '', groups: [] },
      ])('puts an overprinting paint in an isolated group only where the page has one of its own: $group', ({ group, groups }) => {
        const page = {
          content: `/O gs ${CMYK} ${SQUARE}`,
          resources: '/ExtGState<</O<</op true/OPM 1>>>>',
          entries: `/Group<</S/Transparency/CS/DeviceCMYK${group}>>`,
        };
        expect(groupsIn(convert(page).placements[0]?.item?.items ?? [])).toStrictEqual(groups);
      });

      it.each([
        ['a paint in Multiply', { state: '/M gs' }],
        ['a group in Multiply', { drawn: '/M gs' }],
      ])('refuses %s on a page whose own group is a knockout one', (_, options) => {
        const page = { ...scene(options), entries: '/Group<</S/Transparency/I true/K true/CS/DeviceCMYK>>' };
        const [placed] = convert(page).placements;
        expect([groupsIn(placed?.item?.items ?? []), placed?.refused.map(({ construct }) => construct)]).toStrictEqual([[], ['knockout']]);
      });

      it.each([
        ['inside the text', '/M gs BT /T 10 Tf (A) Tj ET', '/X Do', `${CMYK} 0 0 1000 1000 re f`],
        ['around the text', '/M gs /X Do', '0 0 1000 1000 re f', `${CMYK} BT /T 10 Tf (A) Tj ET`],
      ])('refuses the paint of a Type 3 glyph under a group in Multiply %s', (_, content, glyph, drawn) => {
        const resources = `${MULTIPLY}/Font<</T 6 0 R>>/XObject<</X 5 0 R>>`;
        const page = {
          content,
          resources,
          objects: [
            {
              number: 5,
              body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<</Font<</T 6 0 R>>>>/Group<</S/Transparency>>`, drawn),
            },
            {
              number: 6,
              body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 7 0 R>>/Encoding<</Differences[65/a]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<</XObject<</X 5 0 R>>>>>>',
            },
            { number: 7, body: streamBody('', `1000 0 d0 ${glyph}`) },
          ],
        };
        expect(convert(page).placements).toStrictEqual([{ item: undefined, refused: [{ construct: 'text-transparency', count: 1 }], approximated: [] }]);
      });

      it.each([
        ['Normal', ''],
        ['Multiply', '/M gs'],
      ])('keeps the fill under an opaque stroke it refuses in a group in %s', (_, state) => {
        expect(
          convert({
            content: `${state} /X Do`,
            resources: `${MULTIPLY}/XObject<</X 5 0 R>>`,
            objects: [form('/Group<</S/Transparency>>/Resources<</ExtGState<</F<</ca 0.5/CA 1>>>>>>', `/F gs ${CMYK} 1 0 0 RG 0 0 10 10 re B`)],
          }).placements[0]?.refused,
        ).toStrictEqual([{ construct: 'color-space', count: 1 }]);
      });

      it.each(SCENES)('keeps for $case the groups that change what it mixes with', ({ page, groups }) => {
        expect(groupsIn(convert(page).placements[0]?.item?.items ?? [])).toStrictEqual(groups);
      });

      it.each(SCENES)('draws $case with the pixels of the source page', ({ page }) => {
        const { files } = converted(loadDocument(sourcePdf(page)), { placements: [AT_ORIGIN] }, [200, 100]);
        expect(files.map(file => pixels(file))).toStrictEqual([pixels(sourcePdf(page))]);
      });
    });

    // The page draws form 5, which fills one square in DeviceCMYK and one in a Separation, in the groups `page` and `form` give them. Object 7 is an ICCBased space of four components and 8 one of three.
    it.each([
      { case: 'no group', page: '', form: '', count: 0 },
      { case: 'a DeviceRGB page group', page: '/CS/DeviceRGB', form: undefined, count: 1 },
      { case: 'a DeviceGray page group', page: '/CS/DeviceGray', form: undefined, count: 1 },
      { case: 'a DeviceCMYK page group', page: '/CS/DeviceCMYK', form: undefined, count: 0 },
      { case: 'a DeviceCMYK page group given as an array', page: '/CS[/DeviceCMYK]', form: undefined, count: 0 },
      { case: 'a DeviceRGB page group given as an array', page: '/CS[/DeviceRGB]', form: undefined, count: 1 },
      { case: 'a page group without CS', page: '/I true', form: undefined, count: 0 },
      // Its profile's colours are converted to the press's, unless the profile is the press's, which four components do not show (8.6.5.7, 11.7.5.3).
      { case: 'an ICCBased page group of four components', page: '/CS 7 0 R', form: undefined, count: 1 },
      { case: 'an isolated ICCBased group of four components', page: undefined, form: '/I true/CS 7 0 R', count: 1 },
      { case: 'an ICCBased page group of three components', page: '/CS 8 0 R', form: undefined, count: 1 },
      { case: 'an isolated DeviceRGB group', page: undefined, form: '/I true/CS/DeviceRGB', count: 1 },
      { case: 'an isolated CalRGB group', page: '/CS/DeviceCMYK', form: '/I true/CS[/CalRGB<</WhitePoint[1 1 1]>>]', count: 1 },
      { case: 'an isolated DeviceCMYK group on a DeviceRGB page', page: '/CS/DeviceRGB', form: '/I true/CS/DeviceCMYK', count: 1 },
      // Its CS is its parent's, whatever it gives.
      { case: 'a DeviceRGB group that is not isolated', page: undefined, form: '/CS/DeviceRGB', count: 0 },
    ])('lists the process colour, and not the spot, that $case converts, as blending-space-dropped', ({ page, form, count }) => {
      const source: SourcePage = {
        content: '/F Do',
        entries: transparencyGroup(page),
        resources: '/XObject<</F 5 0 R>>',
        objects: [
          {
            number: 5,
            body: streamBody(
              `/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<</ColorSpace<</S${separation('Gold')}>>>>${transparencyGroup(form)}`,
              `${CMYK} 0 0 10 10 re f /S cs 1 scn 20 20 10 10 re f`,
            ),
          },
          { number: 7, body: '[/ICCBased 9 0 R]' },
          { number: 8, body: '[/ICCBased 10 0 R]' },
          { number: 9, body: streamBody('/N 4', '') },
          { number: 10, body: streamBody('/N 3', '') },
        ],
      };
      const [converted] = convert(source).placements;
      expect([converted?.refused, converted?.approximated]).toStrictEqual([[], count === 0 ? [] : [{ approximation: 'blending-space-dropped', count }]]);
    });

    it('gives each draw of a group a group of its own', () => {
      expect(grouped(2)).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 120, 90), items: [GROUP_ITEM, GROUP_ITEM] }]);
    });
  });

  describe('placements', () => {
    // A closed stroke of width 1 beside a fill.
    const page: SourcePage = { content: `${CMYK} 0 1 0 0 K 10 10 30 20 re f 50 10 30 20 re S` };
    const QUARTER = 6.123233995736766e-17;

    it('converts each placement and refuses a stroke where the placement scales it unevenly', () => {
      const { placements } = convert(page, {
        placements: [
          { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) },
          // A quarter turn as Math.cos and Math.sin give it, whose box the outline meets to within 1e-14.
          { matrix: [QUARTER, 1, -1, QUARTER, 300, 0], clip: rectangle(200, 0, 300, 200) },
          { matrix: [2, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 400, 100) },
        ],
      });
      // x' = 300 − y + 6.1e-17·x, y' = x + 6.1e-17·y: the off-axis terms leave 2e-15 in one corner of the fill.
      expect(placements).toStrictEqual([
        {
          item: { kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items: [blackFill(rectangle(10, 10, 40, 30)), magentaStroke(rectangle(50, 10, 80, 30))] },
          refused: [],
          approximated: [],
        },
        {
          item: {
            kind: 'clipGroup',
            clip: rectangle(200, 0, 300, 200),
            items: [blackFill(turned(270, 10, 290, 40, 10.000000000000002)), magentaStroke(turned(270, 50, 290, 80, 50))],
          },
          refused: [],
          approximated: [],
        },
        {
          item: { kind: 'clipGroup', clip: rectangle(0, 0, 400, 100), items: [blackFill(rectangle(20, 10, 80, 30))] },
          refused: [{ construct: 'stroke-transform', count: 1 }],
          approximated: [],
        },
      ]);
    });

    // The joins are round, since the tip of a right angle's miter moves by √2 times as much.
    it('converts a stroke whose pen edge moves by exactly 0.01 pt at the mean width and refuses one just over', () => {
      // Under x 1.5, y 1 the axes of a pen of width w differ by w × 0.5, so its edge moves by w × 0.5 / 4.
      const stretched = (width: string): PageItems =>
        convert({ content: `0 0 0 1 K 1 j ${width} w 10 10 30 20 re S` }, { placements: [{ matrix: [1.5, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 300, 100) }] });
      expect(stretched('0.08').placements[0]?.item?.items).toStrictEqual([
        { kind: 'path', geometry: rectangle(15, 10, 60, 30), stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.1, join: 'round' } },
      ]);
      expect(stretched('0.0800001').placements).toStrictEqual([{ item: undefined, refused: [{ construct: 'stroke-transform', count: 1 }], approximated: [] }]);
    });

    // ISO 32000-1:2008, 8.5.3.1 and 8.5.3.2: a fill closes every subpath, while a stroke leaves the ends of one that h does not close apart.
    it('keeps the subpaths a stroke leaves open, alone or painted with a fill under either rule, and closes those of a fill alone', () => {
      const path = '0 0 m 10 0 l 10 10 l 20 0 m 30 0 l 30 10 l h';
      const open = [{ ...corner(0), closed: false }, corner(20)];
      const closed = [corner(0), corner(20)];
      const black = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
      const items = (operator: string, style = '') => convert({ content: `${CMYK} 0 0 0 1 K ${style} ${path} ${operator}` }).placements[0]?.item?.items;
      const stroke = { ...black, width: 1 };
      expect(items('S')).toStrictEqual([{ kind: 'path', geometry: { subpaths: open }, stroke }]);
      expect(items('B')).toStrictEqual([{ kind: 'path', geometry: { subpaths: open }, fill: black, stroke }]);
      expect(items('B*')).toStrictEqual([{ kind: 'path', geometry: { subpaths: open, fillRule: 'evenodd' }, fill: black, stroke }]);
      expect(items('f')).toStrictEqual([{ kind: 'path', geometry: { subpaths: closed }, fill: black }]);
      expect(items('B', '0.9 M')).toStrictEqual([{ kind: 'path', geometry: { subpaths: closed }, fill: black }]);
    });

    it.each([
      { case: 'round caps', operators: '1 J', style: { cap: 'round' } },
      { case: 'projecting caps', operators: '2 J', style: { cap: 'projecting' } },
      { case: 'round joins', operators: '1 j', style: { join: 'round' } },
      { case: 'bevel joins', operators: '2 j', style: { join: 'bevel' } },
      { case: 'a miter limit of 9', operators: '9 M', style: { miterLimit: 9 } },
      { case: 'a dash of three lengths with a phase', operators: '[3 2 1] 1.5 d', style: { dash: { array: [3, 2, 1], phase: 1.5 } } },
      { case: 'an empty dash with a phase, a solid line', operators: '[] 3 d', style: {} },
      { case: 'the initial values', operators: '0 J 0 j 10 M [] 0 d', style: {} },
    ] as const satisfies ReadonlyArray<{ case: string; operators: string; style: Partial<Stroke> }>)('converts a stroke with $case', ({ operators, style }) => {
      expect(convert(stroked(operators)).placements).toStrictEqual(placed([styledSquare(style)]));
    });

    // ISO 32000-1:2008, 8.4.3.2, 8.4.3.5 and 8.4.3.6: the width and the dash are lengths in user space, which the matrix in force and the placement both scale, and the miter limit is a ratio, which neither does.
    it('scales the width, dash lengths and phase of a stroke by the matrix in force and the placement, and not its miter limit', () => {
      const scaled = convert(
        { content: '2 0 0 2 0 0 cm 0 0 0 1 K 1.5 w 1 J 2 j 4 M [3 2] 1 d 5 5 10 10 re S' },
        { placements: [{ matrix: [0, 5, -5, 0, 500, 0], clip: rectangle(0, 0, 500, 500) }] },
      );
      expect(scaled.placements[0]?.item?.items).toStrictEqual([
        {
          kind: 'path',
          geometry: turned(350, 50, 450, 150, 50),
          stroke: {
            paint: { kind: 'process', cmyk: [0, 0, 0, 1] },
            width: 15,
            cap: 'round',
            join: 'bevel',
            miterLimit: 4,
            dash: { array: [30, 20], phase: 10 },
          },
        },
      ]);
    });

    // Under x 1 + 2⁻¹⁰, y 1 a dash end t along the path moves by up to t · 2⁻¹¹ from where the mean scale puts it, which passes 0.01 pt at t = 20.48. Each subpath starts the pattern anew (ISO 32000-1:2008, 8.4.3.6), and its closing line carries it on.
    it.each([
      { case: 'a subpath 20 pt round', path: '0 0 m 0 10 l h', converts: true },
      { case: 'a subpath 20.6 pt round, 10.3 of them its closing line', path: '0 0 m 0 10.3 l h', converts: false },
      { case: 'two subpaths 20 pt round', path: '0 0 m 0 10 l h 5 0 m 5 10 l h', converts: true },
      { case: 'a short subpath before one 20.6 pt round', path: '0 0 m 0 10 l h 5 0 m 5 10.3 l h', converts: false },
      { case: 'an open subpath 20.3 pt long', path: '0 0 m 0 20.3 l', converts: true },
      { case: 'an open subpath 20.6 pt long', path: '0 0 m 0 20.6 l', converts: false },
      { case: 'a curve whose control polygon is 20.6 pt round', path: '0 0 m 0 3 0 7 0 10.3 c h', converts: false },
    ])('converts a dashed stroke an uneven placement scales only while its dashes stay within 0.01 pt: $case', ({ path, converts }) => {
      const uneven: PagePlacement = { matrix: [1 + 2 ** -10, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) };
      const outcome = (dash: string, operator: string) =>
        convert({ content: `${CMYK} 0 0 0 1 K 0 w ${dash} ${path} ${operator}` }, { placements: [uneven] }).placements[0]?.refused;
      for (const operator of ['S', 'B']) {
        expect(outcome('[3 2] 0 d', operator)).toStrictEqual(converts ? [] : [{ construct: 'stroke-transform', count: 1 }]);
        expect(outcome('', operator)).toStrictEqual([]);
      }
    });

    // ISO 32000-1:2008, 8.4.3.5: the source decides between a miter and a bevel by the angle in user space. A right angle's ratio of √2 is below the limit of 1.4143 there and above it at the side corners as stretched, and the tip of the narrow spike lies about 40 pt up.
    it.each([
      {
        case: 'a corner the source miters and the written stroke would bevel',
        content: '10 w 1.4143 M 100 10 m 140 50 l 100 90 l 60 50 l h S',
        stretch: 1.001,
      },
      { case: 'a miter tip that would move by 0.75 pt', content: '1 w 100 M 99 10 m 100 50 l 101 10 l h S', stretch: 1.039 },
    ])('refuses an unevenly placed stroke with $case, and converts it mirrored or with round joins', ({ content, stretch }) => {
      const outcome = (style: string, a: number, e: number) =>
        convert({ content: `0 0 0 1 K ${style} ${content}` }, { placements: [{ matrix: [a, 0, 0, 1, e, 0], clip: rectangle(0, 0, 200, 100) }] }).placements[0]
          ?.refused;
      expect(outcome('', stretch, 0)).toStrictEqual([{ construct: 'stroke-transform', count: 1 }]);
      expect(outcome('1 j', stretch, 0)).toStrictEqual([]);
      expect(outcome('', -1, 200)).toStrictEqual([]);
    });

    it('lists a round-capped dot that is all a stroke paints, and drops it under butt caps, which paint nothing', () => {
      expect(convert(stroked('1 J', '5 5 m h')).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'stroke-style', count: 1 }], approximated: [] },
      ]);
      expect(convert(stroked('', '5 5 m h')).placements).toStrictEqual([{ item: undefined, refused: [], approximated: [] }]);
    });

    // The joints of a circle of four curves turned by 30° and 45° and an anchor on a straight side go straight on but for the rounding of their coordinates, so their miters have no tip to move.
    it('converts an unevenly placed circle and a path with an anchor on a straight side', () => {
      const squashed: PagePlacement = { matrix: [1, 0, 0, 0.97, 0, 0], clip: rectangle(0, 0, 200, 97) };
      const refused = (content: string) => convert({ content: `0 0 0 1 K 1 w ${content} h S` }, { placements: [squashed] }).placements[0]?.refused;
      const curves = [1, 0, 1, 0.5522847498, 0.5522847498, 1, 0, 1, -0.5522847498, 1, -1, 0.5522847498, -1, 0, -1, -0.5522847498, -0.5522847498, -1, 0, -1];
      curves.push(0.5522847498, -1, 1, -0.5522847498, 1, 0);
      const circle = (cos: number, sin: number): string => {
        const points = Array.from({ length: curves.length / 2 }, (_, at) => {
          const [x = 0, y = 0] = curves.slice(2 * at, 2 * at + 2);
          return `${(100 + 40 * (cos * x - sin * y)).toFixed(5)} ${(50 + 40 * (sin * x + cos * y)).toFixed(5)}`;
        });
        return points.map((point, at) => (at === 0 ? `${point} m` : at % 3 === 0 ? `${point} c` : point)).join(' ');
      };
      expect([refused(circle(0.8660254037844387, 0.5)), refused(circle(Math.SQRT1_2, Math.SQRT1_2))]).toStrictEqual([[], []]);
      expect(refused('2 j 20 20 m 60 43 l 100 66 l 40 90 l')).toStrictEqual([]);
      // Without the bevels, the three corners themselves move by more.
      expect(refused('20 20 m 100 66 l 40 90 l')).toStrictEqual([{ construct: 'stroke-transform', count: 1 }]);
    });

    // A regular octagon of circumradius 40 about 100 50, its vertices at 0°, 45° and on, whose miter tips each stay within 0.01 pt of the other stroke's outline along the miter, while those of a rectangle pass it by 0.0105 and 0.0106 pt.
    it('converts a regular octagon 1 pt wide whose sides an uneven placement scales by 1 and 0.97, and refuses a rectangle', () => {
      const squashed: PagePlacement = { matrix: [1, 0, 0, 0.97, 0, 0], clip: rectangle(0, 0, 200, 97) };
      const outcome = (path: string) => convert({ content: `0 0 0 1 K 1 w ${path} S` }, { placements: [squashed] }).placements;
      const octagon =
        '140 50 m 128.2842712474619 78.2842712474619 l 100 90 l 71.7157287525381 78.2842712474619 l 60 50 l 71.7157287525381 21.7157287525381 l 100 10 l 128.2842712474619 21.7157287525381 l h';
      const [right, left, top, bottom] = [128.2842712474619, 71.7157287525381, 75.93574311003805, 21.064256889961957];
      const geometry: PathGeometry = {
        subpaths: [
          {
            start: [140, 48.5],
            segments: (
              [
                [right, top],
                [100, 87.3],
                [left, top],
                [60, 48.5],
                [left, bottom],
                [100, 9.7],
                [right, bottom],
              ] as const satisfies Array<Point>
            ).map(to => ({ kind: 'line', to })),
          },
        ],
      };
      expect(outcome(octagon)).toStrictEqual([
        {
          item: {
            kind: 'clipGroup',
            clip: squashed.clip,
            items: [{ kind: 'path', geometry, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.985 } }],
          },
          refused: [],
          approximated: [],
        },
      ]);
      expect(outcome('20 20 50 50 re')).toStrictEqual([{ item: undefined, refused: [{ construct: 'stroke-transform', count: 1 }], approximated: [] }]);
    });

    // A dash of 1,000 lengths on 20 strokes in 2 placements: the writer's rule for its phase, or the edge of the canvas, refuses each, for which the two lengths of its range are scaled and not the 1,000.
    it.each([
      { case: 'a negative phase', style: `[${'1 '.repeat(1000)}] -1 d`, at: 0, construct: 'stroke-style' },
      { case: 'a place off the canvas', style: `[${'1 '.repeat(1000)}] 0 d`, at: 9000, construct: 'off-canvas' },
    ])('scales no long dash for strokes refused for $case', ({ style, at, construct }) => {
      const content = `0 0 0 1 K ${style} ${`${String(at)} 0 10 10 re S `.repeat(20)}`;
      vi.mocked(scaledDash).mockClear();
      const { placements } = convert({ content }, { placements: [AT_ORIGIN, AT_ORIGIN] });
      expect(placements.map(({ refused }) => refused)).toStrictEqual([[{ construct, count: 20 }], [{ construct, count: 20 }]]);
      expect(vi.mocked(scaledDash).mock.calls.map(([dash]) => dash.array.length)).toStrictEqual(Array.from({ length: 40 }, () => 2));
    });

    it('counts a dash against maxItemPoints before scaling it', () => {
      vi.mocked(scaledDash).mockClear();
      const page = loadDocument(sourcePdf(stroked(`[${'1 '.repeat(1000)}] 0 d`)));
      expect(() => convertPageToItems(page, 0, { placements: [AT_ORIGIN], maxItemPoints: 1003 })).toThrow(
        expect.objectContaining({ illustratorReason: 'max-item-points' }),
      );
      expect(vi.mocked(scaledDash).mock.calls.map(([dash]) => dash.array.length)).toStrictEqual([2]);
    });

    it('maps the path of a stroke again to judge it only under an uneven matrix', () => {
      const even = mapped([0.6, 0.8, -0.8, 0.6, 100, 0]);
      expect(mapped([1, 0, 0, 0.97, 0, 0])).toBe(even + 1);
    });

    it('keeps the fill B paints with a stroke whose dash the writer refuses', () => {
      expect(convert({ content: `${CMYK} 0 0 0 1 K [3 2] -1 d ${SQUARE.replace('f', 'B')}` }).placements).toStrictEqual([
        { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [SQUARE_ITEM] }, refused: [{ construct: 'stroke-style', count: 1 }], approximated: [] },
      ]);
    });

    it('refuses a stroke of a width above 0 that the page writes as 0, 0.000005 pt wide, against one of 0.0000051 pt and one of 0', () => {
      const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
      expect([wide('0.0000051', 'S'), wide('0', 'S')].map(({ placements }) => placements[0]?.item?.items)).toStrictEqual(
        [0.0000051, 0].map(width => [{ kind: 'path', geometry: SQUARE_GEOMETRY, stroke: { paint: black, width } }]),
      );
      expect(wide('0.000005', 'S').placements).toStrictEqual([{ item: undefined, refused: [{ construct: 'stroke-width', count: 1 }], approximated: [] }]);
    });

    it('converts a stroke written 14400 pt wide and refuses one wider, keeping the fill B paints with it', () => {
      expect(wide('14400', 'S').placements[0]?.item?.items).toStrictEqual([
        { kind: 'path', geometry: SQUARE_GEOMETRY, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 14_400 } },
      ]);
      expect(wide('14400.001', 'S').placements).toStrictEqual([{ item: undefined, refused: [{ construct: 'stroke-width', count: 1 }], approximated: [] }]);
      expect(wide('14400.001', 'B').placements).toStrictEqual([
        { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [SQUARE_ITEM] }, refused: [{ construct: 'stroke-width', count: 1 }], approximated: [] },
      ]);
    });

    it.each([
      { case: 'a fill under a clip far outside the page', content: `-20000 -20000 40000 40000 re W n ${CMYK} ${SQUARE}`, placement: AT_ORIGIN },
      { case: 'a fill far outside the page', content: `${CMYK} -100000 -100000 200000 200000 re f`, placement: AT_ORIGIN },
      { case: 'a fill under an outline past 8192', content: `${CMYK} ${SQUARE}`, placement: { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 9000, 100) } },
      // The outline leaves the box at its left edge, so the box, which ends past 8192, clips the fill.
      { case: 'a fill under a box past 8192', content: `${CMYK} ${SQUARE}`, placement: { matrix: [1, 0, 0, 1, 8000, 0], clip: rectangle(7990, 0, 8100, 100) } },
    ] satisfies ReadonlyArray<{ readonly case: string; readonly content: string; readonly placement: PagePlacement }>)(
      'refuses $case as off the canvas',
      ({ content, placement }) => {
        expect(convert({ content }, { placements: [placement] }).placements).toStrictEqual([
          { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] },
        ]);
      },
    );

    it.each([
      // An artboard 1 pt wide puts the highest coordinate at 8192, and one 14400 pt wide the lowest at -991.
      { edge: 'highest', at: 7992, past: 7992.01, artboard: [1, 1] as const },
      { edge: 'lowest', at: -991, past: -991.01, artboard: [14_400, 14_400] as const },
    ])('writes a fill at the $edge coordinate every artboard admits and refuses one past it', ({ at, past, artboard }) => {
      const page = sourcePdf({ content: `${CMYK} 0 0 200 100 re f` });
      // An outline inside the page box, so that no box clip is added.
      const placed = (offset: number): PagePlacement => ({ matrix: [1, 0, 0, 1, offset, offset], clip: rectangle(at + 1, at + 1, at + 199, at + 99) });
      const kept = convertPageToItems(loadDocument(page), 0, { placements: [placed(at)] }).placements[0];
      expect(kept).toStrictEqual({
        item: { kind: 'clipGroup', clip: placed(at).clip, items: [filled([0, 0, 0, 1], at, at, at + 200, at + 100)] },
        refused: [],
        approximated: [],
      });
      expect(write(kept?.item, artboard)).toBeInstanceOf(Uint8Array);
      expect(convert({ content: `${CMYK} 0 0 200 100 re f` }, { placements: [placed(past)] }).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'off-canvas', count: 1 }], approximated: [] },
      ]);
    });

    it('adds the page box as a clipping group only where the outline leaves it', () => {
      expect(boxed(rectangle(-5, 0, 200, 100))).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items: [SQUARE_ITEM] }]);
      expect(boxed(rectangle(0, 0, 200, 100.02))).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items: [SQUARE_ITEM] }]);
      expect(boxed(rectangle(1, 1, 199, 99))).toStrictEqual([SQUARE_ITEM]);
      // The tolerance is 0.01 / (2·σ1) in the box's space: 0.005 at the identity, and 0.0025 under x 2, y 1.
      expect(boxed(rectangle(0, 0, 200, 100.005))).toStrictEqual([SQUARE_ITEM]);
      expect(boxed(rectangle(0, 0, 200, 100.0051))).toStrictEqual([{ kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items: [SQUARE_ITEM] }]);
      const stretched = filled([0, 0, 0, 1], 0, 0, 20, 10);
      expect(boxed(rectangle(1, 1, 399, 100.0025), [2, 0, 0, 1, 0, 0])).toStrictEqual([stretched]);
      expect(boxed(rectangle(1, 1, 399, 100.0026), [2, 0, 0, 1, 0, 0])).toStrictEqual([
        { kind: 'clipGroup', clip: rectangle(0, 0, 400, 100), items: [stretched] },
      ]);
      // 10.3 + 200 is 210.3 only to the nearest double, which the box's own edge then misses by 2.8e-14.
      expect(boxed(rectangle(10.3, 0.7, 210.3, 100.7), [1, 0, 0, 1, 10.3, 0.7])).toStrictEqual([
        { kind: 'path', geometry: rectangle(10.3, 0.7, 20.3, 10.7), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } },
      ]);
    });

    it('places a page with Rotate 90, UserUnit 2 and an offset CropBox where placePage and content.form draw it', () => {
      const rotated: SourcePage = { content: `${CMYK} 50 60 40 20 re f`, mediaBox: '0 0 300 200', entries: '/CropBox[20 30 220 180]/Rotate 90/UserUnit 2' };
      const matrix = [1, 0, 0, 1, 10, 20] satisfies [number, number, number, number, number, number];
      // The page's lower-left corner 20 30 lands at the top-left of the rotated box, 300 by 400 after UserUnit 2, which the matrix moves by 10 20.
      const expected = [70, 360, 70, 280, 110, 280, 110, 360];
      const source = loadDocument(sourcePdf(rotated));
      const target = createDocument();
      const placed = placePage(target, source, 0);
      target.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(500)) }).draw(content => {
        content.form(placed, matrix);
      });
      const drawn: Array<GeometryPaint | GeometryClip> = [];
      walkGeometry(loadDocument(target.save().toBytes()), 0, paint => {
        drawn.push(paint);
        return undefined;
      });
      const paths = drawn.flatMap(paint => (paint.operation === 'fill' ? [paint.path?.points] : []));
      const { result, files } = converted(source, { placements: [{ matrix, clip: rectangle(10, 20, 310, 420) }] });
      expect([paths, result.placements[0]?.item?.items]).toStrictEqual([
        [expected],
        [
          {
            kind: 'path',
            geometry: {
              subpaths: [
                {
                  start: [70, 360],
                  segments: [
                    { kind: 'line', to: [70, 280] },
                    { kind: 'line', to: [110, 280] },
                    { kind: 'line', to: [110, 360] },
                  ],
                },
              ],
            },
            fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
          },
        ],
      ]);
      // The reader gives each closed subpath the line back to its start that the writer adds.
      expect(pointsOf(readBack(files[0])).map(thousandths)).toStrictEqual([10, 20, 310, 20, 310, 420, 10, 420, 10, 20, ...expected, 70, 360]);
    });

    it('writes coordinates that read back within 0.01 pt of the page-space ones under the placement', () => {
      // A curve and a line under x' = 400 − 1.5y, y' = 30 + 2x, so that swapping the axes or a sign moves every point by far more than 0.01.
      const { result, files } = converted(loadDocument(sourcePdf({ content: `${CMYK} 10.25 20.5 m 30.125 20 40 30.75 45.5 55 c 12 60 l h f` })), {
        placements: [{ matrix: [0, 2, -1.5, 0, 400, 30], clip: rectangle(250, 30, 400, 430) }],
      });
      expect(result.placements[0]?.refused).toStrictEqual([]);
      expect(pointsOf(readBack(files[0])).map(thousandths)).toStrictEqual([
        250, 30, 400, 30, 400, 430, 250, 430, 250, 30, 369.25, 50.5, 370, 90.25, 353.875, 110, 317.5, 121, 310, 54, 369.25, 50.5,
      ]);
    });

    it.each([
      { case: 'an entry that is not finite', matrix: [1, 0, 0, Number.NaN, 0, 0] },
      { case: 'a determinant of 0', matrix: [1, 2, 2, 4, 0, 0] },
    ] as const)('throws InvalidArgumentError for a matrix with $case', ({ matrix }) => {
      const call = (): PageItems => convert({ content: SQUARE }, { placements: [AT_ORIGIN, { matrix, clip: AT_ORIGIN.clip }] });
      expect(call).toThrow(InvalidArgumentError);
      expect(call).toThrow(expect.objectContaining({ argument: 'options.placements[1].matrix' }));
    });
  });

  describe('colours', () => {
    it('converts DeviceGray 0.3 fills and strokes as process 0 0 0 0.7 with no approximation', () => {
      expect(convert({ content: `0.3 g ${SQUARE} 0.3 G 0 0 10 10 re S` }).placements).toStrictEqual(
        placed([{ ...paintedSquare({ kind: 'process', cmyk: [0, 0, 0, 0.7] }), stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.7] }, width: 1 } }]),
      );
    });

    it('converts a four-component ICCBased colour as process components, listed as icc-profile-dropped', () => {
      expect(convert(ICC_FILL).placements).toStrictEqual(placed([ICC_SQUARE], [{ approximation: 'icc-profile-dropped', count: 1 }]));
    });

    it('converts an ICCBased CMYK component of 1 under a Range to 2 and refuses the next double past it', () => {
      expect(convert(ranged(1)).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'process', cmyk: [1, 0, 0, 0] })], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      );
      expect(convert(ranged(nextAbove(1))).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'color-space', count: 1 }], approximated: [] },
      ]);
    });

    it('refuses an overprinting ICCBased CMYK fill under OPM 0 and carries its overprint under OPM 1, but for white, which no plate would hold', () => {
      expect(convert(overprintingIcc(0)).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'overprint-mode', count: 1 }], approximated: [] },
      ]);
      expect(convert(overprintingIcc(1)).placements).toStrictEqual(
        placed(
          [paintedSquare({ kind: 'process', cmyk: [0, 0.25, 0.75, 0.125] }, true)],
          [
            { approximation: 'icc-profile-dropped', count: 1 },
            { approximation: 'icc-overprint-assumed', count: 1 },
          ],
        ),
      );
      expect(convert(overprintingIcc(1, '0 0 0 0')).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'overprint-mode', count: 1 }], approximated: [] },
      ]);
      // ISO 32000-1:2008, 8.6.7: mode 1 leaves the plates of components of 0 alone, so that a colour without one paints every plate in any reader.
      expect(convert(overprintingIcc(1, '0.5 0.25 0.75 0.125')).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'process', cmyk: [0.5, 0.25, 0.75, 0.125] }, true)], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      );
    });

    it('carries the overprint of a Separation fill under OPM 0, which applies only to process colours', () => {
      const page = spotFill(separation('Gold'));
      expect(
        convert({ ...page, content: `/G gs ${page.content}`, resources: `${page.resources ?? ''}/ExtGState<</G<</op true/OPM 0>>>>` }).placements,
      ).toStrictEqual(placed([paintedSquare({ kind: 'spot', spot: GOLD, tint: 1 }, true)]));
    });

    it('converts a Separation painted at 0.5 through a linear Type 2 transform exactly and through a non-linear Type 4 one with the full-tint alternate, listed', () => {
      expect(convert(spotFill(separation('Gold'), '0.5')).placements).toStrictEqual(placed([paintedSquare({ kind: 'spot', spot: GOLD, tint: 0.5 })]));
      expect(convert(spotFill(separation('Black#20ink', '/DeviceCMYK 5 0 R'), '0.5', [SQUARED()])).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'spot', spot: BLACK, tint: 0.5 })], [{ approximation: 'tint-transform-linearized', count: 1 }]),
      );
    });

    it('converts a Separation with a DeviceGray alternate as 0 0 0 1−g at full tint, comparing its tints in that black', () => {
      // At 0.5 the grey is 0.7, black 0.3, half the full tint's black 0.6, while half the full tint's grey 0.4 is 0.2.
      expect(convert(spotFill(separation('Gold', '/DeviceGray <</FunctionType 2/Domain[0 1]/C0[1]/C1[0.4]/N 1>>'), '0.5')).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0, 0, 0.6] } }, tint: 0.5 })]),
      );
    });

    it.each([
      { case: 'exactly the tolerance, converted', cyan: TOLERANCE, approximated: [] },
      { case: 'the next double past it, listed', cyan: nextAbove(TOLERANCE), approximated: [{ approximation: 'tint-transform-linearized', count: 1 }] },
    ] as const)('takes a cyan at 0.5 that differs from 0.5 × 0 by $case', ({ cyan, approximated }) => {
      // C = 4·cyan·t·(1 − t) and K = t: cyan at 0.5 and 0 at 1, with every product exact.
      const program = `{ dup dup 1 exch sub mul ${plainDecimal(4 * cyan)} mul exch 0 exch 0 exch }`;
      const page = spotFill(separation('Gold', '/DeviceCMYK 5 0 R'), '0.5', [
        { number: 5, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', program) },
      ]);
      const alternates: Array<ReadonlyArray<number> | undefined> = [];
      walkGeometry(loadDocument(sourcePdf(page)), 0, paint => {
        alternates.push(paint.operation !== 'clip' && paint.mark === 'color' ? paint.color.alternate?.components : undefined);
        return undefined;
      });
      expect(alternates).toStrictEqual([[cyan, 0, 0, 0.5]]);
      expect(convert(page).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } }, tint: 0.5 })], approximated),
      );
    });

    it('refuses a Separation whose alternate at tint 1.0 leaves the alternate space, against one that stays in it', () => {
      // K = 2t is 1 at the painted tint 0.5 and 2 at 1.0, past DeviceCMYK's range, while K = t is 0.5 and 1.
      expect(convert(scaledTint('{ 2 mul 0 exch 0 exch 0 exch }')).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'color-space', count: 1 }], approximated: [] },
      ]);
      expect(convert(scaledTint('{ 0 exch 0 exch 0 exch }')).placements).toStrictEqual(
        placed([paintedSquare({ kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } }, tint: 0.5 })]),
      );
    });

    it('refuses the later of two colorants of one name with different full-tint alternates and converts two with the same one', () => {
      expect(convert(twice('0 0.25 0.75 0.5')).placements).toStrictEqual([
        { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [GOLD_SQUARE] }, refused: [{ construct: 'spot-identity', count: 1 }], approximated: [] },
      ]);
      expect(convert(twice('0 0.25 0.75 0.125')).placements).toStrictEqual(placed([GOLD_SQUARE, { ...GOLD_SQUARE, geometry: rectangle(20, 0, 30, 10) }]));
    });

    it('refuses a stroke of a colorant whose full-tint alternate differs from an earlier stroke or fill of its name', () => {
      const goldStroke: PathItem = { kind: 'path', geometry: rectangle(0, 0, 10, 10), stroke: { paint: { kind: 'spot', spot: GOLD, tint: 1 }, width: 1 } };
      expect(convert(twice('0 0.25 0.75 0.5', '/A CS 1 SC 0 0 10 10 re S /B CS 1 SC 20 0 10 10 re S')).placements).toStrictEqual([
        { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [goldStroke] }, refused: [{ construct: 'spot-identity', count: 1 }], approximated: [] },
      ]);
      expect(convert(twice('0 0.25 0.75 0.5', `/A cs 1 sc ${SQUARE} /B CS 1 SC 20 0 10 10 re S`)).placements).toStrictEqual([
        { item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [GOLD_SQUARE] }, refused: [{ construct: 'spot-identity', count: 1 }], approximated: [] },
      ]);
    });

    it.each([
      { case: 'a stroke at CA 0.5', content: '/G gs /A cs 1 sc 0 0 10 10 re B', state: '/ca 1/CA 0.5', outcome: [['knockout'], 1] },
      { case: 'a stroke at CA 0', content: '/G gs /A cs 1 sc 0 0 10 10 re B', state: '/ca 1/CA 0', outcome: [['knockout'], 1] },
      {
        case: 'a stroke whose colorant has another alternate',
        content: '/G gs /A cs 1 sc /B CS 1 SC 0 0 10 10 re B',
        state: '/ca 0.5/CA 0.5',
        outcome: [['knockout', 'spot-identity'], 1],
      },
      {
        case: 'a stroke at CA 0.5, after a fill that keeps the colorant',
        content: `/G gs /A cs 1 sc ${SQUARE} 0 0 10 10 re B`,
        state: '/ca 1/CA 0.5',
        outcome: [['knockout', 'spot-identity'], 1],
      },
      {
        case: "a stroke in a tiling pattern's colour, known by the second paint of its cell",
        content: '/G gs /A cs 1 sc /Pattern CS /P SCN 0 0 10 10 re B',
        state: '/ca 0.5/CA 1',
        outcome: [['knockout', 'tiling-pattern'], 1],
      },
    ])('takes no colorant from a fill refused as knockout for $case', ({ content, state, outcome }) => {
      const page = twice('0 0.25 0.75 0.5', `${content} /B cs 1 sc 20 0 10 10 re f`);
      const cell = '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</H<</ca 0.5>>>>>>';
      const objects = [{ number: 5, body: streamBody(cell, '0 0 2 5 re f /H gs 2 0 3 5 re f') }];
      const resources = `${page.resources ?? ''}/Pattern<</P 5 0 R>>/ExtGState<</G<<${state}>>>>`;
      expect(outcomes({ ...page, objects, resources }, AT_ORIGIN)).toStrictEqual([outcome]);
    });

    // The first stroke is refused by the writer's rule for miter limits, then by the placement for its uneven pen, and then by one placement of two.
    it('takes a colorant from a stroke only where some placement writes it', () => {
      const uneven: PagePlacement = { matrix: [2, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 400, 100) };
      expect(outcomes(strokedThenFilled('1.000011 M'), AT_ORIGIN)).toStrictEqual([[['stroke-style'], 1]]);
      expect(outcomes(strokedThenFilled(''), uneven)).toStrictEqual([[['stroke-transform'], 1]]);
      expect(outcomes(strokedThenFilled(''), uneven, AT_ORIGIN)).toStrictEqual([
        [['stroke-transform', 'spot-identity'], undefined],
        [['spot-identity'], 1],
      ]);
    });

    it('takes no colorant or approximation from a fill or stroke of a path without a segment, which paints nothing', () => {
      const halfK = paintedSquare({ kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.25, 0.75, 0.5] } }, tint: 1 });
      expect(convert(twice('0 0.25 0.75 0.5', `/A cs 1 sc 0 0 m f /B cs 1 sc ${SQUARE}`)).placements).toStrictEqual(placed([halfK]));
      expect(convert(twice('0 0.25 0.75 0.5', `/A CS 1 SC 0 0 m S /B cs 1 sc ${SQUARE}`)).placements).toStrictEqual(placed([halfK]));
      expect(convert({ ...ICC_FILL, content: '/S cs 0 0.25 0.75 0.125 sc 0 0 m f' }).placements).toStrictEqual([
        { item: undefined, refused: [], approximated: [] },
      ]);
    });

    it('refuses a Shift_JIS colorant whose name reads as the text of an earlier UTF-8 one', () => {
      // 金 as UTF-8, E9 87 91, and as Shift_JIS, 8B E0.
      const page: SourcePage = {
        content: `/A cs 1 sc ${SQUARE} /B cs 1 sc 20 0 10 10 re f`,
        resources: `/ColorSpace<</A ${separation('#E9#87#91')}/B ${separation('#8B#E0')}>>`,
      };
      expect(convert(page).placements).toStrictEqual([
        {
          item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items: [paintedSquare({ kind: 'spot', spot: { ...GOLD, name: '金' }, tint: 1 })] },
          refused: [{ construct: 'spot-identity', count: 1 }],
          approximated: [],
        },
      ]);
    });

    it('writes a Shift_JIS colorant name with its exact bytes, which read back', () => {
      // 金色 in Shift_JIS.
      const bytes = Uint8Array.of(0x8b, 0xe0, 0x90, 0x46);
      const spot: SpotColor = { ...GOLD, name: '金色', nameBytes: bytes };
      const { result, files } = converted(loadDocument(sourcePdf(spotFill(separation('#8B#E0#90#46'), '0.5'))), { placements: [AT_ORIGIN] });
      expect(result.placements).toStrictEqual(placed([paintedSquare({ kind: 'spot', spot, tint: 0.5 })]));
      const [group] = readBack(files[0]);
      const [path] = group?.kind === 'clipGroup' ? group.items : [];
      expect(path?.kind === 'path' ? path.fill?.paint : undefined).toStrictEqual({ kind: 'spot', spot, tint: 0.5 });
    });

    it('lists an approximation only in the placements that write its paint, once for each paint of B', () => {
      const page: SourcePage = {
        content: '/I cs 0 0.25 0.75 0.125 sc /T CS 0.5 SC 0 0 10 10 re B 20 0 10 10 re S',
        resources: `/ColorSpace<</I[/ICCBased 5 0 R]/T ${separation('Black#20ink', '/DeviceCMYK 6 0 R')}>>`,
        objects: [ICC_PROFILE(4), SQUARED(6)],
      };
      const offCanvas: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 9000, 100) };
      expect(convert(page, { placements: [AT_ORIGIN, offCanvas] }).placements).toStrictEqual([
        {
          item: {
            kind: 'clipGroup',
            clip: AT_ORIGIN.clip,
            items: [
              { ...ICC_SQUARE, stroke: { paint: { kind: 'spot', spot: BLACK, tint: 0.5 }, width: 1 } },
              { kind: 'path', geometry: rectangle(20, 0, 30, 10), stroke: { paint: { kind: 'spot', spot: BLACK, tint: 0.5 }, width: 1 } },
            ],
          },
          refused: [],
          approximated: [
            { approximation: 'icc-profile-dropped', count: 1 },
            { approximation: 'tint-transform-linearized', count: 2 },
          ],
        },
        { item: undefined, refused: [{ construct: 'off-canvas', count: 3 }], approximated: [] },
      ]);
    });
  });
});

// The layer items of a file the package wrote, read back.
const readBack = (file: Uint8Array | undefined): ReadonlyArray<Item> =>
  file === undefined ? [] : (readIllustratorPdf(file, { zstandard: decodeZstandard }).document.layers[0]?.items ?? []);

const geometryPoints = (geometry: PathGeometry): Array<number> =>
  geometry.subpaths.flatMap(({ start, segments }) => [
    ...numbers(start),
    ...segments.flatMap(segment =>
      segment.kind === 'line'
        ? numbers(segment.to)
        : segment.kind === 'curve'
          ? [...numbers(segment.control1), ...numbers(segment.control2), ...numbers(segment.to)]
          : [...numbers(segment.control), ...numbers(segment.to)],
    ),
  ]);

const numbers = ([x, y]: Point): Array<number> => [Number(x), Number(y)];

// A coordinate to the nearest 0.001, so that literals check what was written to well within 0.01.
const thousandths = (value: number): number => Math.round(value * 1000) / 1000;

// Every coordinate of the items in paint order, each clip before what it clips.
const pointsOf = (items: ReadonlyArray<Item>): Array<number> =>
  items.flatMap(item =>
    item.kind === 'path'
      ? geometryPoints(item.geometry)
      : item.kind === 'clipGroup'
        ? [...geometryPoints(item.clip), ...pointsOf(item.items)]
        : item.kind === 'group'
          ? pointsOf(item.items)
          : [],
  );
