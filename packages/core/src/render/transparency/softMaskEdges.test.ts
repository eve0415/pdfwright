import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

type Background = 'paper' | 'transparent';
type Pixel = ReadonlyArray<number>;

// ISO 32000-1:2008, 11.6.5.2: a luminosity mask's group is drawn on a backdrop of its own; this one is DeviceGray, its BBox and its white fill run 1,000 points past the page on every side, so the mask is 255 over the whole page and the mask's own edge plays no part.
const WHITE_MASK: TestObject = {
  number: 101,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[-1000 -1000 3000 3000]/Group<</S/Transparency/CS/DeviceGray>>', '1 g -1000 -1000 4000 4000 re f'),
};
// A luminosity mask's group of grey `grey` over the whole page with no rectangle for a BBox, none at all or a number, which is read as no BBox: the group's content then runs under no clip node.
const unboxedMask = (bbox: string, grey: 0 | 1): TestObject => ({
  number: 101,
  body: streamBody(`/Type/XObject/Subtype/Form${bbox}/Group<</S/Transparency/CS/DeviceGray>>`, `${String(grey)} g -1000 -1000 4000 4000 re f`),
});
const UNBOXED = [
  { unboxed: 'no BBox', bbox: '' },
  { unboxed: 'a BBox of 5', bbox: '/BBox 5' },
] as const;
const STATES = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>/None<</SMask/None>>>>';

// A red fill 100 points past the page on every side.
const RED_FILL = '1 0 0 rg -100 -100 300 300 re f';

const render = (
  content: string,
  mediaBox: string,
  entries: string,
  pixelsPerInch: number,
  background: Background,
  mask: TestObject = WHITE_MASK,
): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, mediaBox, entries, resources: STATES }], objects: [mask] })), 0, {
    size: { kind: 'resolution', pixelsPerInch },
    background,
  });

const pixelAt = (page: RenderedPage, x: number, y: number): Pixel => Array.from(page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4));

// An opaque paint of colour (r, g, b), each channel 0 or 255, at coverage c over the background: alpha c over a transparent one, and over paper (11.3.6 source-over) c of the colour plus 255 − c of white, which keeps a channel of 255 at 255 and makes a channel of 0 255 − c.
const over = ([r = 0, g = 0, b = 0]: Pixel, coverage: number, background: Background): Pixel =>
  background === 'transparent' ? [r, g, b, coverage] : [r, g, b].map(channel => (channel === 255 ? 255 : 255 - coverage)).concat(255);

const RED: Pixel = [255, 0, 0];
const BLUE: Pixel = [0, 0, 255];

interface Edges {
  // The buffer's size, and an opaque paint's coverage of a pixel in the last column, the last row and their corner: 255 × the pixel's area inside the page, rounded.
  readonly width: number;
  readonly height: number;
  readonly column: number;
  readonly row: number;
  readonly corner: number;
}

interface Box {
  readonly name: string;
  readonly mediaBox: string;
  readonly entries: string;
  readonly at: Readonly<Record<72 | 144, Edges>>;
}

// Each page's device width and height have a fraction of at least 0.5 at both resolutions, so the buffer rounds up and its last column and row are partly inside the page.
const MEDIA_BOX = {
  name: 'a MediaBox of 10.8 by 5.88 points',
  mediaBox: '0 0 10.8 5.88',
  entries: '',
  at: {
    // 10.8 by 5.88 pixels in an 11 by 6 buffer: 0.8 of column 10 is 204, 0.88 of row 5 is 224.4, rounded to 224, and 0.8 × 0.88 = 0.704 of the corner is 179.52, rounded to 180.
    72: { width: 11, height: 6, column: 204, row: 224, corner: 180 },
    // 21.6 by 11.76 pixels in a 22 by 12 buffer: 0.6 of column 21 is 153, 0.76 of row 11 is 193.8, rounded to 194, and 0.6 × 0.76 = 0.456 of the corner is 116.28, rounded to 116.
    144: { width: 22, height: 12, column: 153, row: 194, corner: 116 },
  },
} as const satisfies Box;

const CROP_BOX = {
  name: 'a CropBox of 10.8 by 7.82 points from 3.25 2.5',
  mediaBox: '0 0 20 12',
  entries: '/CropBox[3.25 2.5 14.05 10.32]',
  at: {
    // 10.8 by 7.82 pixels in an 11 by 8 buffer: 0.8 of column 10 is 204, 0.82 of row 7 is 209.1, rounded to 209, and 0.8 × 0.82 = 0.656 of the corner is 167.28, rounded to 167.
    72: { width: 11, height: 8, column: 204, row: 209, corner: 167 },
    // 21.6 by 15.64 pixels in a 22 by 16 buffer: 0.6 of column 21 is 153, 0.64 of row 15 is 163.2, rounded to 163, and 0.6 × 0.64 = 0.384 of the corner is 97.92, rounded to 98.
    144: { width: 22, height: 16, column: 153, row: 163, corner: 98 },
  },
} as const satisfies Box;

const BOXES = [MEDIA_BOX, CROP_BOX] as const satisfies Array<Box>;

// Red covers the page up to x 3 points and blue from x 5 points past the right edge, both past the top and bottom, under a clip that runs past the page; `state` is drawn before the red.
const paints = (state: string): string => `q -50 -50 500 500 re W n ${state}1 0 0 rg -100 -100 103 300 re f /None gs 0 0 1 rg 5 -100 200 300 re f Q`;

const RESOLUTIONS = [72, 144] as const;
const BACKGROUNDS = ['transparent', 'paper'] as const;

const MATRIX = BOXES.flatMap(box =>
  RESOLUTIONS.flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ ...box, pixelsPerInch, background, edges: box.at[pixelsPerInch] }))),
);

// A page whose right and bottom sides end inside a pixel at 72 and 144 ppi, its box as a BBox, that BBox moved 0.1 point past the page's right and bottom sides in device space, inside the last pixel, and its box as the operands of `re`.
interface EdgePage {
  readonly name: string;
  readonly mediaBox: string;
  readonly entries: string;
  readonly pageBBox: string;
  readonly pastBBox: string;
  readonly rect: string;
  readonly unitSquare: string;
}

const MEDIA_BOX_PAGE = {
  ...MEDIA_BOX,
  pageBBox: '0 0 10.8 5.88',
  pastBBox: '0 -0.1 10.9 5.88',
  rect: '0 0 10.8 5.88',
  unitSquare: '10.8 0 0 5.88 0 0',
} as const satisfies EdgePage;
// Its BBox sides map an ulp inside the page's at some resolutions, the right side at 13 ppi among them.
const CROP_BOX_PAGE = {
  ...CROP_BOX,
  pageBBox: '3.25 2.5 14.05 10.32',
  pastBBox: '3.25 2.4 14.15 10.32',
  rect: '3.25 2.5 10.8 7.82',
  unitSquare: '10.8 0 0 7.82 3.25 2.5',
} as const satisfies EdgePage;
// Turned 90 degrees clockwise, the page's top side is the buffer's right and its right side the buffer's bottom.
const ROTATED_PAGE = {
  name: 'a MediaBox of 10.8 by 5.88 points turned 90 degrees',
  mediaBox: '0 0 10.8 5.88',
  entries: '/Rotate 90',
  pageBBox: '0 0 10.8 5.88',
  pastBBox: '0 0 10.9 5.98',
  rect: '0 0 10.8 5.88',
  unitSquare: '10.8 0 0 5.88 0 0',
} as const satisfies EdgePage;
const EDGE_PAGES = [MEDIA_BOX_PAGE, CROP_BOX_PAGE, ROTATED_PAGE] as const satisfies Array<EdgePage>;

// Pages whose box is turned 180 and 270 degrees, and one of 6.3 by 3.5 units of 1.7 points, 10.71 by 5.95 points, each ending inside a pixel at 72 ppi and the turned ones at 144 ppi too.
const TURNED_AND_SCALED = [
  { ...ROTATED_PAGE, name: 'a MediaBox of 10.8 by 5.88 points turned 180 degrees', entries: '/Rotate 180' },
  { ...ROTATED_PAGE, name: 'a MediaBox of 10.8 by 5.88 points turned 270 degrees', entries: '/Rotate 270' },
  {
    name: 'a MediaBox of 6.3 by 3.5 units of 1.7 points',
    mediaBox: '0 0 6.3 3.5',
    entries: '/UserUnit 1.7',
    pageBBox: '0 0 6.3 3.5',
    pastBBox: '0 0 6.4 3.6',
    rect: '0 0 6.3 3.5',
    unitSquare: '6.3 0 0 3.5 0 0',
  },
] as const satisfies Array<EdgePage>;

const FAR = '-1000 -1000 3000 3000';
const GREY_FILL = '0.5 g -1000 -1000 4000 4000 re f';
const WHITE_BACKDROP_STATES = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[1]>>>>/None<</SMask/None>>>>';

// A luminosity mask's DeviceGray group with BBox `bbox` drawing `content`.
const maskGroup = (bbox: string, content: string, resources = ''): TestObject => ({
  number: 101,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${bbox}]/Group<</S/Transparency/CS/DeviceGray>>${resources}`, content),
});

// What a mask's group draws: its content, its resources and the objects they name.
interface MaskContent {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

// The mask's group of BBox `bbox` drawing `drawn`, and the objects it names.
const maskOf = (bbox: string, drawn: MaskContent): ReadonlyArray<TestObject> => [maskGroup(bbox, drawn.content, drawn.resources), ...(drawn.objects ?? [])];

// The shapes a mask over the whole page takes: a filled rectangle, a gradient or an image on the page box, as flat, gradient and raster mask art over a page is written, each in grey 0 or 1, with the warnings each raises and the resolutions it is drawn at. A shading is drawn in one flat colour, with `shading-approximated`; an image covers the pixels whose centres it covers, so it is drawn where no pixel centre lies on the page side, at 72 and 144 ppi and not at 300, where the pages' last row is half on them.
const MASK_CONTENTS = [
  {
    name: 'a fill of the page box',
    warnings: [],
    resolutions: [72, 144, 300],
    of: (page: EdgePage, grey: 0 | 1): MaskContent => ({ content: `${String(grey)} g ${page.rect} re f` }),
  },
  {
    name: 'a fill of the page box inside a clip of it',
    warnings: [],
    resolutions: [72, 144, 300],
    of: (page: EdgePage, grey: 0 | 1): MaskContent => ({ content: `${page.rect} re W n ${String(grey)} g ${page.rect} re f` }),
  },
  {
    name: 'a shading inside a clip of the page box',
    warnings: ['shading-approximated'],
    resolutions: [72, 144, 300],
    of: (page: EdgePage, grey: 0 | 1): MaskContent => ({
      content: `${page.rect} re W n /Sh sh`,
      resources: `/Resources<</Shading<</Sh<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[${String(grey)}]/C1[${String(grey)}]/N 1>>/Extend[true true]>>>>>>`,
    }),
  },
  {
    name: 'an image placed on the page box',
    warnings: [],
    resolutions: [72, 144],
    of: (page: EdgePage, grey: 0 | 1): MaskContent => ({
      content: `q ${page.unitSquare} cm /Im Do Q`,
      resources: '/Resources<</XObject<</Im 102 0 R>>>>',
      objects: [
        {
          number: 102,
          body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', grey === 1 ? '\u00ff' : '\u0000'),
        },
      ],
    }),
  },
  {
    name: 'a form whose BBox is the page box filling it',
    warnings: [],
    resolutions: [72, 144, 300],
    of: (page: EdgePage, grey: 0 | 1): MaskContent => ({
      content: '/Fm Do',
      resources: '/Resources<</XObject<</Fm 102 0 R>>>>',
      objects: [{ number: 102, body: streamBody(`/Type/XObject/Subtype/Form/BBox[${page.pageBBox}]`, `${String(grey)} g ${page.rect} re f`) }],
    }),
  },
  {
    name: 'a fill past the page',
    warnings: [],
    resolutions: [72, 144, 300],
    of: (_page: EdgePage, grey: 0 | 1): MaskContent => ({ content: `${String(grey)} g -1000 -1000 4000 4000 re f` }),
  },
] as const;

// Masks that are one value along each row of the page, not 255, with the pages they are drawn on and the values they take: the luminosity of 0.7 over a backdrop of 0.3, 1 − x of the luminosity of 0.2, 255 − 51, an alpha of 0.6, and an image of two rows, drawn on pages that are not turned so that its rows stay rows.
const UNIFORM_MASKS = [
  {
    name: 'a luminosity mask of grey 0.7 over a backdrop of 0.3',
    states: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.3]>>>>>>',
    pages: EDGE_PAGES,
    of: (page: EdgePage): MaskContent => ({ content: `0.7 g ${page.rect} re f` }),
    inside: [179],
  },
  {
    name: 'a luminosity mask of grey 0.2 through a transfer function of 1 − x',
    states: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>>>',
    pages: EDGE_PAGES,
    of: (page: EdgePage): MaskContent => ({ content: `0.2 g ${page.rect} re f` }),
    inside: [204],
  },
  {
    name: 'an alpha mask drawn at an alpha of 0.6',
    states: '/ExtGState<</Sm<</SMask<</S/Alpha/G 101 0 R>>>>>>',
    pages: EDGE_PAGES,
    of: (page: EdgePage): MaskContent => ({ content: `/A gs 1 g ${page.rect} re f`, resources: '/Resources<</ExtGState<</A<</ca 0.6>>>>>>' }),
    inside: [153],
  },
  {
    name: 'a luminosity mask of an image of two rows, 200 over 90, placed on the page box',
    states: STATES,
    pages: [MEDIA_BOX_PAGE, CROP_BOX_PAGE],
    of: (page: EdgePage): MaskContent => ({
      content: `q ${page.unitSquare} cm /Im Do Q`,
      resources: '/Resources<</XObject<</Im 102 0 R>>>>',
      objects: [{ number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', '\u00c8\u005a') }],
    }),
    inside: [200, 90],
  },
] as const;

const renderOf = (
  page: EdgePage,
  pixelsPerInch: number,
  background: Background,
  content: string,
  objects: ReadonlyArray<TestObject>,
  states: string,
): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, mediaBox: page.mediaBox, entries: page.entries, resources: states }], objects })), 0, {
    size: { kind: 'resolution', pixelsPerInch },
    background,
  });

const BOXED = EDGE_PAGES.flatMap(page =>
  [
    { bbox: 'the page box', box: page.pageBBox },
    { bbox: 'past the page box inside its last pixel', box: page.pastBBox },
  ].flatMap(boxed =>
    [13, ...RESOLUTIONS].flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ ...boxed, name: page.name, page, pixelsPerInch, background }))),
  ),
);

const NESTED = EDGE_PAGES.flatMap(page =>
  (['a form whose BBox is the page box', 'a rectangle clip of the page box'] as const).flatMap(label =>
    RESOLUTIONS.flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ inner: label, name: page.name, page, pixelsPerInch, background }))),
  ),
);

const FULL_PAGES = [
  { page: 'A4 at 144 ppi', width: 595.276, height: 841.89, pixelsPerInch: 144 },
  { page: 'a page 10 by 3.52 points at 72 ppi', width: 10, height: 3.52, pixelsPerInch: 72 },
  { page: 'a page 3.8 by 10 points at 72 ppi', width: 3.8, height: 10, pixelsPerInch: 72 },
] as const;
const FULL_WHITE_ONLY: TestObject = { number: 103, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.999 ge { 1 } { 0 } ifelse }') };
const renderEdgeMask = (box: string, content: string, objects: ReadonlyArray<TestObject>, transfer = false): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [
          {
            content,
            mediaBox: box,
            resources: transfer ? '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/TR 103 0 R>>>>>>' : STATES,
          },
        ],
        objects: transfer ? [...objects, FULL_WHITE_ONLY] : objects,
      }),
    ),
    0,
    { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent' },
  );
const type3Font = (glyph: string): ReadonlyArray<TestObject> => [
  {
    number: 105,
    body: '<</Type/Font/Subtype/Type3/FontBBox[-10000 -10000 2000000 2000000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</g 106 0 R>>/Encoding<</Type/Encoding/Differences[65/g]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
  },
  { number: 106, body: streamBody('', glyph) },
];
const GLYPH = '-10000 -10000 2000000 2000000 re f';
const FULL_PAINTS = [
  { kind: 'a fill', warnings: [], of: (w: number, h: number): MaskContent => ({ content: `1 g 0 0 ${String(w)} ${String(h)} re f` }) },
  {
    kind: 'a fill drawn in overlapping mode',
    warnings: [],
    of: (w: number, h: number): MaskContent => ({ content: `1 g 0 0 ${String(w)} ${String(h)} re 0 0 ${String(w)} ${String(h)} re f` }),
  },
  {
    kind: 'a stroke',
    warnings: [],
    of: (w: number, h: number): MaskContent => ({ content: `1 G ${String(w)} w ${String(w / 2)} 0 m ${String(w / 2)} ${String(h)} l S` }),
  },
  {
    kind: 'a stroke drawn in overlapping mode',
    warnings: [],
    of: (w: number, h: number): MaskContent => ({
      content: `1 G ${String(w)} w ${String(w / 2)} 0 m ${String(w / 2)} ${String(h)} l ${String(w / 2)} 0 l S`,
    }),
  },
  {
    kind: 'a fill and stroke',
    warnings: [],
    of: (w: number, h: number): MaskContent => ({ content: `1 g 1 G 1 w -0.5 -0.5 ${String(w + 1)} ${String(h + 1)} re B` }),
  },
  {
    kind: 'an image',
    warnings: [],
    of: (w: number, h: number): MaskContent => ({
      content: `q ${String(w)} 0 0 ${String(h)} 0 0 cm /Im Do Q`,
      resources: '/Resources<</XObject<</Im 102 0 R>>>>',
      objects: [{ number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u00ff') }],
    }),
  },
  {
    kind: 'a shading',
    warnings: ['shading-approximated'],
    of: (): MaskContent => ({
      content: '/Sh sh',
      resources:
        '/Resources<</Shading<</Sh<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>/Extend[true true]>>>>>>',
    }),
  },
  {
    kind: 'text',
    warnings: [],
    of: (): MaskContent => ({
      content: '1 g BT /F 1 Tf 0 0 Td (A) Tj ET',
      resources: '/Resources<</Font<</F 105 0 R>>>>',
      objects: type3Font(`1000 0 d0 ${GLYPH}`),
    }),
  },
  {
    kind: 'a d1 glyph under a soft mask',
    warnings: [],
    of: (): MaskContent => ({
      content: '/B gs 1 g BT /F 1 Tf 0 0 Td (A) Tj ET',
      resources: '/Resources<</Font<</F 105 0 R>>/ExtGState<</B<</SMask<</S/Luminosity/G 104 0 R>>>>>>>>',
      objects: [
        ...type3Font(`1000 0 -10000 -10000 2000000 2000000 d1 ${GLYPH} ${GLYPH}`),
        { number: 104, body: streamBody(`/Type/XObject/Subtype/Form/BBox[${FAR}]/Group<</S/Transparency/CS/DeviceGray>>`, '1 g -1000 -1000 4000 4000 re f') },
      ],
    }),
  },
] as const;

describe('soft masks at the page edge', () => {
  it.each([
    { edge: 'right', outside: '0.1 0 0 5.8 10.85 0', inside: '0.1 0 0 5.8 10.65 0', pixels: [10, 21, 32, 43, 54, 65], alpha: 204 },
    { edge: 'right, touching', outside: '0.1 0 0 5.8 10.8 0', inside: '0.1 0 0 5.8 10.65 0', pixels: [10, 21, 32, 43, 54, 65], alpha: 204 },
    { edge: 'bottom', outside: '10 0 0 0.1 0 -0.14', inside: '10 0 0 0.1 0 0.04', pixels: [55, 56, 57, 58, 59, 60, 61, 62, 63, 64], alpha: 204 },
    { edge: 'right, rotated', outside: '0.2 2 0.04 -0.004 10.82 2', inside: '0.2 2 0.04 -0.004 10.62 2', pixels: [32, 43], alpha: 204 },
    { edge: 'bottom, rotated', outside: '2 0.2 -0.004 0.04 2.4 -0.25', inside: '2 0.2 -0.004 0.04 2.4 -0.1', pixels: [57, 58], alpha: 204 },
    { edge: 'corner', outside: '0.4 0.4 0.04 -0.04 10.6 -0.25', inside: '0.4 0.4 0.04 -0.04 10.5 -0.25', pixels: [65], alpha: 163 },
  ])('paints an image hairline in a mask only if its square reaches the page at the $edge edge', ({ outside, inside, pixels, alpha }) => {
    const box = '0 0 10.8 5.8';
    const image: TestObject = {
      number: 102,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u00ff'),
    };
    const draw = (matrix: string): RenderedPage =>
      renderEdgeMask(box, `/Sm gs ${RED_FILL}`, [maskGroup(box, `${matrix} cm /Im Do`, '/Resources<</XObject<</Im 102 0 R>>>>'), image], true);
    const blank = new Uint8ClampedArray(11 * 6 * 4);
    const expected = Uint8ClampedArray.from(blank);
    for (const pixel of pixels) {
      expected.set([255, 0, 0, pixel === 65 ? 163 : alpha], pixel * 4);
    }
    const missed = draw(outside);
    const hit = draw(inside);
    expect([missed.rgba, hit.rgba]).toStrictEqual([blank, expected]);
    expect([missed.width, missed.height, hit.width, hit.height]).toStrictEqual([11, 6, 11, 6]);
    expect([missed.warnings, hit.warnings]).toStrictEqual([[], []]);
  });

  it('samples the middle of the visible strip when the first regular subrow midpoint is outside it', () => {
    const draw = (box: string, from: string, height: string): RenderedPage => {
      const rectangle = `-1 ${from} 13 ${height} re`;
      return renderEdgeMask(box, `/Sm gs ${RED_FILL}`, [maskGroup(FAR, `1 g ${rectangle} ${rectangle} f`)], true);
    };
    for (const height of ['0.007', '0.0078125']) {
      const box = `0 0 10.75 ${height}`;
      const plain = renderEdgeMask(box, RED_FILL, []);
      const full = draw(box, '-1', '2');
      const above = draw(box, '0.004', '0.01');
      const below = draw(box, '-0.01', '0.013');
      const blank = new Uint8ClampedArray(11 * 4);
      expect([full.rgba, above.rgba, below.rgba]).toStrictEqual([plain.rgba, blank, blank]);
      expect([full.width, full.height]).toStrictEqual([11, 1]);
      expect([full.warnings, above.warnings, below.warnings]).toStrictEqual([[], [], []]);
    }
    const box = '0 0 10.75 0.0079';
    const firstRegularSample = draw(box, '0', '0.0002');
    expect(firstRegularSample.rgba).toStrictEqual(renderEdgeMask(box, RED_FILL, []).rgba);
    expect(firstRegularSample.warnings).toStrictEqual([]);
  });

  it('takes the clip rectangle’s page share when clipping a mask fill would exceed the segment limit', () => {
    const box = '0 0 10.6 5.7';
    const draw = (extra: string): RenderedPage => {
      // Each retraced line contributes four segments after clipping and no area. The rectangle and the horizontal lines bring that count to 65,536 or 65,537.
      const fill = `1 g 0 -0.2 10.96 6.2 re 0 3 m 1 3 l 2 3 l 3 3 l ${extra}${'10.59 0.001 m 11.1 0.006 l '.repeat(16_382)}f`;
      return renderEdgeMask(box, `/Sm gs ${RED_FILL}`, [maskGroup(box, fill)]);
    };
    const plain = renderEdgeMask(box, RED_FILL, []);
    const atLimit = draw('');
    const pastLimit = draw('4 3 l ');
    const expected = Uint8ClampedArray.from(plain.rgba);
    // The unclipped rectangle covers 0.96 of the last column and 58 of the last row's 64 samples.
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 11; x++) {
        if (x === 10 || y === 5) {
          expected[(y * 11 + x) * 4 + 3] = x === 10 ? (y === 5 ? 93 : 147) : 161;
        }
      }
    }
    expect([atLimit.rgba, pastLimit.rgba]).toStrictEqual([plain.rgba, expected]);
    expect([atLimit.width, atLimit.height, pastLimit.width, pastLimit.height]).toStrictEqual([11, 6, 11, 6]);
    expect([atLimit.warnings, pastLimit.warnings]).toStrictEqual([[], []]);
  });

  // ISO 32000-1:2008, 11.6.4.3: a paint drawn through a soft mask has its shape multiplied by the mask, so a mask of 255 everywhere draws the paint exactly as no mask does; the page edge's partial coverage counts once, in the paint, not again in the mask.
  it.each(MATRIX)(
    'draws the page edge once under a white mask whose BBox runs past the page, on $name at $pixelsPerInch ppi on a $background background',
    ({ mediaBox, entries, pixelsPerInch, background, edges }) => {
      const plain = render(RED_FILL, mediaBox, entries, pixelsPerInch, background);
      expect({ width: plain.width, height: plain.height }).toStrictEqual({ width: edges.width, height: edges.height });
      const last = { x: edges.width - 1, y: edges.height - 1 };
      expect([pixelAt(plain, last.x, 0), pixelAt(plain, 0, last.y), pixelAt(plain, last.x, last.y)]).toStrictEqual([
        over(RED, edges.column, background),
        over(RED, edges.row, background),
        over(RED, edges.corner, background),
      ]);
      const masked = render(`/Sm gs ${RED_FILL}`, mediaBox, entries, pixelsPerInch, background);
      expect(masked.rgba).toStrictEqual(plain.rgba);
      expect(masked.warnings).toStrictEqual([]);
    },
  );

  // A group with no BBox clip is clipped to the page box alone, and the page edge counts once there too; a black group, which masks every paint out, shows the mask is built and applied rather than dropped.
  it.each(UNBOXED.flatMap(unboxed => MATRIX.map(page => ({ ...page, ...unboxed }))))(
    'draws the page edge once under a white mask whose group has $unboxed, on $name at $pixelsPerInch ppi on a $background background',
    ({ mediaBox, entries, pixelsPerInch, background, bbox }) => {
      const plain = render(RED_FILL, mediaBox, entries, pixelsPerInch, background);
      const masked = render(`/Sm gs ${RED_FILL}`, mediaBox, entries, pixelsPerInch, background, unboxedMask(bbox, 1));
      expect(masked.rgba).toStrictEqual(plain.rgba);
      expect(masked.warnings).toStrictEqual([]);
      const hidden = render(`/Sm gs ${RED_FILL}`, mediaBox, entries, pixelsPerInch, background, unboxedMask(bbox, 0));
      expect(hidden.rgba).toStrictEqual(render('', mediaBox, entries, pixelsPerInch, background).rgba);
      expect(hidden.warnings).toStrictEqual([]);
    },
  );

  // The clip set before the mask runs past the page, so it is the page edge that limits every paint under it; the blue fill after `/None gs` is drawn under the same clip with no mask (11.6.4.3) and must keep the page edge's partial coverage too.
  it.each(RESOLUTIONS.flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ pixelsPerInch, background }))))(
    'keeps the page edge of a clip that runs past the page, for paints through a white mask and after it, at $pixelsPerInch ppi on a $background background',
    ({ pixelsPerInch, background }) => {
      const page = MEDIA_BOX;
      const edges = page.at[pixelsPerInch];
      const plain = render(paints(''), page.mediaBox, page.entries, pixelsPerInch, background);
      const last = { x: edges.width - 1, y: edges.height - 1 };
      expect([pixelAt(plain, last.x, 0), pixelAt(plain, 0, last.y), pixelAt(plain, last.x, last.y)]).toStrictEqual([
        over(BLUE, edges.column, background),
        over(RED, edges.row, background),
        over(BLUE, edges.corner, background),
      ]);
      const masked = render(paints('/Sm gs '), page.mediaBox, page.entries, pixelsPerInch, background);
      expect(masked.rgba).toStrictEqual(plain.rgba);
      expect(masked.warnings).toStrictEqual([]);
    },
  );

  // A mask's group whose BBox is the page box, or ends past it inside the last pixel, leaves the page box whole, so the page edge counts once there; mid grey shows the mask applied, and black over a white BC, which on the page's partial edge pixels would let the backdrop through in the part the BBox leaves out, shows nothing drawn.
  it.each(BOXED)(
    'draws the page edge once under a mask whose BBox is $bbox, on $name at $pixelsPerInch ppi on a $background background',
    ({ box, pixelsPerInch, background, page }) => {
      const draw = (mask: ReadonlyArray<TestObject>, states: string): RenderedPage =>
        renderOf(page, pixelsPerInch, background, `/Sm gs ${RED_FILL}`, mask, states);
      const masked = draw([maskGroup(box, GREY_FILL)], STATES);
      expect(masked.rgba).toStrictEqual(draw([maskGroup(FAR, GREY_FILL)], STATES).rgba);
      expect(masked.rgba).not.toStrictEqual(renderOf(page, pixelsPerInch, background, RED_FILL, [], STATES).rgba);
      expect(masked.warnings).toStrictEqual([]);
      const hidden = draw([maskGroup(box, '0 g -1000 -1000 4000 4000 re f')], WHITE_BACKDROP_STATES);
      expect(hidden.rgba).toStrictEqual(renderOf(page, pixelsPerInch, background, '', [], STATES).rgba);
      expect(hidden.warnings).toStrictEqual([]);
    },
  );

  // Inside a group whose BBox runs past the page, a form whose BBox is the page box and a rectangular clip of the page box leave the page box whole too.
  it.each(NESTED)(
    'draws the page edge once under a mask whose group holds $inner, on $name at $pixelsPerInch ppi on a $background background',
    ({ inner, pixelsPerInch, background, page }) => {
      const draw = (mask: ReadonlyArray<TestObject>): RenderedPage => renderOf(page, pixelsPerInch, background, `/Sm gs ${RED_FILL}`, mask, STATES);
      const masked = draw(
        inner === 'a form whose BBox is the page box'
          ? [
              maskGroup(FAR, '/Fm Do', '/Resources<</XObject<</Fm 102 0 R>>>>'),
              { number: 102, body: streamBody(`/Type/XObject/Subtype/Form/BBox[${page.pageBBox}]`, GREY_FILL) },
            ]
          : [maskGroup(FAR, `${page.rect} re W n ${GREY_FILL}`)],
      );
      expect(masked.rgba).toStrictEqual(draw([maskGroup(FAR, GREY_FILL)]).rgba);
      expect(masked.warnings).toStrictEqual([]);
    },
  );

  // ISO 32000-1:2008, 11.6.5.2, 11.6.4.3: a mask whose group's BBox is the page box and whose content covers the page box is 255 on every point of the page, so each paint under it draws as it does unmasked, the page edge counting once, at the paint; mask content clipped to the page box as every paint is covers the page's partial last pixels in part, and the mask takes that part as the whole of the pixel.
  it.each(
    [...EDGE_PAGES, ...TURNED_AND_SCALED].flatMap(page =>
      MASK_CONTENTS.flatMap(content =>
        (['Luminosity', 'Alpha'] as const).flatMap(subtype =>
          content.resolutions.flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ name: page.name, page, content, subtype, pixelsPerInch, background }))),
        ),
      ),
    ),
  )(
    'draws the page edge as unmasked under a white $subtype mask whose BBox is the page box and whose group draws $content.name, on $name at $pixelsPerInch ppi on a $background background',
    ({ page, content, subtype, pixelsPerInch, background }) => {
      const states = `/ExtGState<</Sm<</SMask<</S/${subtype}/G 101 0 R>>>>>>`;
      const draw = (grey: 0 | 1): RenderedPage =>
        renderOf(page, pixelsPerInch, background, `/Sm gs ${RED_FILL}`, maskOf(page.pageBBox, content.of(page, grey)), states);
      const unmasked = renderOf(page, pixelsPerInch, background, RED_FILL, [], states);
      const masked = draw(1);
      expect(masked.rgba).toStrictEqual(unmasked.rgba);
      expect(masked.warnings.map(({ kind }) => kind)).toStrictEqual(content.warnings);
      // Black content is a luminosity mask of 0, which masks the red out, and an alpha mask of 255, which draws it whole.
      const black = draw(0);
      expect(black.rgba).toStrictEqual(subtype === 'Luminosity' ? renderOf(page, pixelsPerInch, background, '', [], states).rgba : unmasked.rgba);
      expect(black.warnings.map(({ kind }) => kind)).toStrictEqual(content.warnings);
    },
  );

  // ISO 32000-1:2008, 11.6.6: a white mask set inside a transparency group drawn at alpha 0.5 applies to the group's content as no mask does, so the group draws the page edge once, at the fill, and composites it at 0.5 as the group unmasked does.
  it.each(
    EDGE_PAGES.flatMap(page => [72, 144].flatMap(pixelsPerInch => BACKGROUNDS.map(background => ({ name: page.name, page, pixelsPerInch, background })))),
  )(
    'draws the page edge as unmasked under a white mask whose BBox is the page box inside a group at alpha 0.5, on $name at $pixelsPerInch ppi on a $background background',
    ({ page, pixelsPerInch, background }) => {
      const states = '/ExtGState<</Half<</ca 0.5>>>>/XObject<</G 103 0 R>>';
      const group = (inside: string): TestObject => ({
        number: 103,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[${FAR}]/Group<</S/Transparency>>/Resources<<${STATES}>>`, inside),
      });
      const draw = (inside: string): RenderedPage =>
        renderOf(page, pixelsPerInch, background, '/Half gs /G Do', [group(inside), ...maskOf(page.pageBBox, { content: `1 g ${page.rect} re f` })], states);
      const masked = draw(`/Sm gs ${RED_FILL}`);
      expect(masked.rgba).toStrictEqual(draw(RED_FILL).rgba);
      expect(masked.rgba).not.toStrictEqual(renderOf(page, pixelsPerInch, background, RED_FILL, [], STATES).rgba);
      expect(masked.warnings).toStrictEqual([]);
    },
  );

  // A mask that is one value m along each row of the page, but not 255, draws an opaque paint at m on every whole pixel of the row and at ⌊(c m + 127) / 255⌋ on a pixel the page covers by c: the page edge counts once, at the paint, and the mask there is the mask inside. The page's last row takes the value of the row above it, which the same sample of the raster covers.
  it.each(UNIFORM_MASKS.flatMap(mask => mask.pages.flatMap(page => [72, 144].map(pixelsPerInch => ({ name: page.name, page, mask, pixelsPerInch })))))(
    'draws the page edge once under $mask.name whose BBox is the page box, on $name at $pixelsPerInch ppi',
    ({ page, mask, pixelsPerInch }) => {
      const plain = renderOf(page, pixelsPerInch, 'transparent', RED_FILL, [], STATES);
      const masked = renderOf(page, pixelsPerInch, 'transparent', `/Sm gs ${RED_FILL}`, maskOf(page.pageBBox, mask.of(page)), mask.states);
      const inside = Array.from({ length: masked.height }, (_, y) => pixelAt(masked, 0, Math.min(y, masked.height - 2))[3] ?? 0);
      expect([...new Set(inside)]).toStrictEqual(mask.inside);
      const expected = Uint8ClampedArray.from(plain.rgba);
      for (let at = 3; at < expected.length; at += 4) {
        expected[at] = Math.floor(((expected[at] ?? 0) * (inside[Math.floor(at / 4 / masked.width)] ?? 0) + 127) / 255);
      }
      expect(Uint8ClampedArray.from(masked.rgba)).toStrictEqual(expected);
      expect(masked.warnings).toStrictEqual([]);
    },
  );

  // Paints of a mask's group that overlap at a pixel the page covers in part composite there as over a whole pixel, each at the share of the part on the page it covers, so the mask there is the mask inside, m, and the red draws ⌊(c m + 127) / 255⌋ where the page covers c: white then black over the whole page is 0 and masks the red out everywhere, grey 0.6 drawn twice over a backdrop of 0.2 is grey 0.6, two white fills at alpha 0.5 are 192, and a group at alpha 0.5 holding 0.9 then 0.1 over a backdrop of 0.3 is 51, its paints inside the group composited as over whole pixels too.
  it.each([
    { name: 'white then black', subtype: 'Luminosity', bc: '', content: '1 g -100 -100 300 300 re f 0 g -100 -100 300 300 re f', resources: '', inside: 0 },
    {
      name: 'grey 0.6 twice over 0.2',
      subtype: 'Luminosity',
      bc: '/BC[0.2]',
      content: '0.6 g -100 -100 300 300 re f 0.6 g -100 -100 300 300 re f',
      resources: '',
      inside: 153,
    },
    {
      name: 'two white fills at alpha 0.5',
      subtype: 'Alpha',
      bc: '',
      content: '/A gs 1 g -100 -100 300 300 re f -100 -100 300 300 re f',
      resources: '/Resources<</ExtGState<</A<</ca 0.5>>>>>>',
      inside: 192,
    },
    {
      name: 'a group at alpha 0.5 holding 0.9 then 0.1 over 0.3',
      subtype: 'Luminosity',
      bc: '/BC[0.3]',
      content: '/H gs /Gr Do',
      resources: '/Resources<</ExtGState<</H<</ca 0.5>>>>/XObject<</Gr 104 0 R>>>>',
      inside: 51,
    },
  ] as const)('composites overlapping paints of a mask group at the page edge as on whole pixels: $name', ({ subtype, bc, content, resources, inside }) => {
    const states = `/ExtGState<</Sm<</SMask<</S/${subtype}/G 101 0 R${bc}>>>>>>`;
    const plain = renderOf(MEDIA_BOX_PAGE, 72, 'transparent', RED_FILL, [], states);
    const innerGroup: TestObject = {
      number: 104,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[${FAR}]/Group<</S/Transparency>>`, '0.9 g -100 -100 300 300 re f 0.1 g -100 -100 300 300 re f'),
    };
    const masked = renderOf(MEDIA_BOX_PAGE, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(FAR, content, resources), innerGroup], states);
    expect(pixelAt(masked, 0, 0)[3]).toBe(inside);
    const expected = Uint8ClampedArray.from(plain.rgba);
    for (let at = 3; at < expected.length; at += 4) {
      expected[at] = Math.floor(((expected[at] ?? 0) * inside + 127) / 255);
      if (expected[at] === 0) {
        expected.fill(0, at - 3, at);
      }
    }
    expect(Uint8ClampedArray.from(masked.rgba)).toStrictEqual(expected);
    expect(masked.warnings).toStrictEqual([]);
  });

  // A fill and stroke painted as one knockout in a mask's group (ISO 32000-1:2008, 11.7.4.4) keep at the page edge the shares they have inside: the band does not vary along x, so the red in column 10, which the page covers by 204, draws ⌊(204 m + 127) / 255⌋ of the mask m in column 0 of the same row, within the level its parts' coverages rounded to a byte can move it where one of their edges crosses the pixel, as the guide's known differences bound it.
  it.each([
    { operator: 'B', content: '0.9 g 0.2 G 0.8 w -100 1.5 400 2.2 re B' },
    { operator: 'b*', content: '0.9 g 0.2 G 1.3 w -100 1.5 400 2.2 re b*' },
  ])('keeps the shares of a knockout of $operator in a mask group at the page edge', ({ content }) => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox: '0 0 10.8 6' };
    const states = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.15]>>>>>>';
    const masked = renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(FAR, content)], states);
    const inside = Array.from({ length: 6 }, (_, y) => pixelAt(masked, 0, y)[3] ?? 0);
    expect(new Set(inside).size).toBeGreaterThan(2);
    const edge = Array.from({ length: 6 }, (_, y) => pixelAt(masked, 10, y)[3] ?? 0);
    const offBy = edge.map((red, y) => Math.abs(red - Math.floor((204 * (inside[y] ?? 0) + 127) / 255)));
    expect(Math.max(...offBy)).toBeLessThanOrEqual(1);
    expect(masked.warnings).toStrictEqual([]);
  });

  // A page 0.02 points wide at 72 ppi is one pixel the page covers by 5 of 255: a grey 0.7 mask over a backdrop of 0.2 through a transfer function that is 0 below 0.75 is 0 there, as inside a wider page, and masks the red out.
  // A knockout's fill and stroke in a mask's group are cut to the page box before they are scanned, so the black stroke 2 points wide of a rectangle whose sides all lie off a page 10.8 points wide, its right side at x 11.9 stroked from x 10.9 to 12.9, adds nothing to the page's last column, which the white fill leaves 255 as inside, and the red there draws as unmasked, 204. Scanned over the column's whole pixel, the stroke would darken the mask there to 0.9 of the part on the page, and the red to 183.
  it('keeps a knockout stroke off the page out of the mask at the page edge', () => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox: '0 0 10.8 5' };
    const masked = renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(FAR, '0 G 1 g 2 w -10 -5 21.9 20 re B')], STATES);
    expect(Array.from({ length: 5 }, (_, y) => pixelAt(masked, 10, y))).toStrictEqual(Array.from({ length: 5 }, () => [255, 0, 0, 204]));
    expect(masked.rgba).toStrictEqual(renderOf(page, 72, 'transparent', RED_FILL, [], STATES).rgba);
  });

  // A knockout whose fill lies wholly off the page, from x 10.9, leaves its stroke to draw alone, and the stroke takes its share of the page's last column as a stroke painted with S does: widened to one pixel, from x 10.4 to 11.4, it covers half the part of the column on the page, so the black stroke over the white fill leaves the mask 128 there and the red 102.
  it('draws the stroke of a knockout whose fill is off the page as a stroke alone at the page edge', () => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox: '0 0 10.8 5' };
    const drawn = (paint: string): RenderedPage =>
      renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(FAR, `1 g -5 -5 30 20 re f 0 G 1 g 0.4 w 10.9 -5 20 20 re ${paint}`)], STATES);
    const alone = drawn('B');
    expect(Array.from({ length: 5 }, (_, y) => pixelAt(alone, 10, y)[3])).toStrictEqual([102, 102, 102, 102, 102]);
    expect(alone.rgba).toStrictEqual(drawn('S').rgba);
  });

  it('masks the red out on a page narrower than half a pixel under a mask that is 0 on it', () => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox: '0 0 0.02 5.88' };
    const states = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.2]/TR 102 0 R>>>>>>';
    const threshold: TestObject = { number: 102, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.75 ge { 1 } { 0 } ifelse }') };
    const masked = renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(FAR, '0.7 g -100 -100 300 300 re f'), threshold], states);
    expect({ width: masked.width, height: masked.height }).toStrictEqual({ width: 1, height: 6 });
    expect(masked.rgba).toStrictEqual(renderOf(page, 72, 'transparent', '', [], states).rgba);
    expect(masked.warnings).toStrictEqual([]);
  });

  // A mask whose BBox is the page box and whose content lies only between the page side and the side of its last pixel, or is a clip a ten-millionth of a point wide ending on the page side, holds nothing on the page, and nor does one whose BBox runs to the side of the last pixel with that content, so the red is masked out everywhere. At one pixel a point the page is 10.5 pixels wide, its last column x 10 to 11. The same content 0.4 of a pixel wide and moved onto the page, at x 9.6 or ending at x 10.5, draws 0.4 of a pixel, 102, in column 9 or 10.
  it.each([
    { bbox: '0 0 10.5 5', content: '1 g 10.6 -5 0.4 20 re f', control: { content: '1 g 9.6 -5 0.4 20 re f', x: 9 } },
    {
      bbox: '0 0 10.5 5',
      content: '10.4999999 -5 0.0000001 20 re W n 1 g -1000 -1000 4000 4000 re f',
      control: { content: '10.1 -5 0.4 20 re W n 1 g -1000 -1000 4000 4000 re f', x: 10 },
    },
    { bbox: '0 0 11 5', content: '1 g 10.6 -5 0.4 20 re f', control: { content: '1 g 9.6 -5 0.4 20 re f', x: 9 } },
  ])('draws nothing through a mask of BBox $bbox drawing $content', ({ bbox, content, control }) => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox: '0 0 10.5 5' };
    const draw = (drawn: string): RenderedPage => renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(bbox, drawn)], STATES);
    const masked = draw(content);
    expect(masked.rgba).toStrictEqual(renderOf(page, 72, 'transparent', '', [], STATES).rgba);
    expect(masked.warnings).toStrictEqual([]);
    const shown = draw(control.content);
    expect(Array.from({ length: 5 }, (_, y) => pixelAt(shown, control.x, y))).toStrictEqual(Array.from({ length: 5 }, () => [255, 0, 0, 102]));
  });

  // A BBox whose side lies inside the page's last pixel covers there the area it shares with the pixel: at one pixel a point the page is 10.8 by 5.88 pixels, a BBox ending at x 10.3 shares 0.3 of column 10, 76.5 rounded half up to 77, where the page covers 0.8, and 0.3 × 0.88 = 0.264 of the corner, 67.32, to 67; one starting at y 0.3 shares 0.58 of row 5, 147.9, to 148, where the page covers 0.88, and 0.8 × 0.58 = 0.464 of the corner, 118.32, to 118. Multiplying the page's coverage once more would give 62 and 44, and 128 and 86.
  it.each([
    { side: 'right', bbox: '0 0 10.3 5.88', edge: 77, corner: 67 },
    { side: 'bottom', bbox: '0 0.3 10.8 5.88', edge: 148, corner: 118 },
  ] as const)('covers the last pixels by the area a BBox whose $side side lies inside them shares with them', ({ side, bbox, edge, corner }) => {
    const page = MEDIA_BOX_PAGE;
    const masked = renderOf(page, 72, 'transparent', `/Sm gs ${RED_FILL}`, [maskGroup(bbox, '1 g -1000 -1000 4000 4000 re f')], STATES);
    const plain = renderOf(page, 72, 'transparent', RED_FILL, [], STATES);
    const expected = Uint8ClampedArray.from(plain.rgba);
    const along = side === 'right' ? Array.from({ length: 6 }, (_, y) => ({ x: 10, y })) : Array.from({ length: 11 }, (_, x) => ({ x, y: 5 }));
    for (const { x, y } of along) {
      expected.set(over(RED, x === 10 && y === 5 ? corner : edge, 'transparent'), (y * 11 + x) * 4);
    }
    expect(Uint8ClampedArray.from(masked.rgba)).toStrictEqual(expected);
    expect(masked.warnings).toStrictEqual([]);
  });

  // The page is 10.8 points wide, so its last pixel column, x 10 to 11, lies partly outside it. A clip from x 10.85 to 10.95 leaves no pixel of the page, as one from x 20.85 to 20.95 does, so the mask set under either is built over no pixel and the fill under it draws nothing: the two pages charge the same processed bytes. Looked up under the page's whole pixels, the first clip would hold part of column 10 and build the mask there.
  it('looks the clip in force at a gs up under the page edge, not under its whole pixels', () => {
    const drawn = (left: string) => {
      const document = loadDocument(
        textPdfBytes({
          pages: [{ content: `${left} 0 0.1 5 re W n /Sm gs ${RED_FILL}`, mediaBox: MEDIA_BOX.mediaBox, resources: STATES }],
          objects: [WHITE_MASK],
        }),
      );
      const budget = createBudget([document]);
      const page = budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
      return { rgba: page.rgba, warnings: page.warnings, spent: budget.processedBytes.spent };
    };
    const near = drawn('10.85');
    expect(near.rgba).toStrictEqual(render('', MEDIA_BOX.mediaBox, '', 72, 'paper').rgba);
    expect(near).toStrictEqual(drawn('20.85'));
  });

  // A paint of a mask's group that covers the part of a partial last pixel on the page covers it by 255, whatever it is and whichever scan mode draws it, so that a transfer function that keeps only full white keeps the page's edge as it keeps the inside, and the red under the mask draws as unmasked. Overlapping mode counts 64 sample midpoints a row, 33 of them in the 3.52-point page's last row, 0.52 of a pixel; the knockout's stroke has its inner side on the page's right and bottom sides, where it leaves part of the pixel off the page; the d1 glyph is drawn under a soft mask of its own, which unites its two paths.
  it.each(FULL_PAGES.flatMap(page => FULL_PAINTS.map(paint => ({ ...page, ...paint }))))(
    'gives 255 on the partial last pixels where $kind in a mask group covers the part on the page, on $page',
    ({ width, height, pixelsPerInch, of, warnings }) => {
      const resources = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/TR 103 0 R>>>>>>';
      // The buffers of A4 at 144 ppi, the page's, the mask's and the d1 glyph's own mask's and union, take more than the default 32 MiB.
      const drawn = (content: string, objects: ReadonlyArray<TestObject>): RenderedPage =>
        renderPage(loadDocument(textPdfBytes({ pages: [{ content, mediaBox: `0 0 ${String(width)} ${String(height)}`, resources }], objects })), 0, {
          size: { kind: 'resolution', pixelsPerInch },
          background: 'transparent',
          maxRenderBytes: 67_108_864,
        });
      const masked = drawn(`/Sm gs ${RED_FILL}`, [...maskOf(FAR, of(width, height)), FULL_WHITE_ONLY]);
      const plain = drawn(RED_FILL, []);
      expect(masked.rgba).toStrictEqual(plain.rgba);
      expect(masked.warnings.map(({ kind }) => kind)).toStrictEqual(warnings);
    },
  );

  // The two paths of one showing of a d1 glyph drawn under a soft mask of its own are united once (ISO 32000-1:2008, 9.6.5, 11.3.7.3), each taking its share of the part of the page's last column on the page before the union: both end at x 3.4, 0.4 of that column, which the page covers by 0.96, so each covers 106 of it and their union 168, as the two paths drawn without that mask cover it, one over the other. Through a transfer function that keeps 0.66 and above, 168 is dropped in either case; uniting the paths' coverages of the whole pixel first, 163, and taking the union's share would keep the column at 170.
  it('takes each path of a d1 glyph under a soft mask to its share of the page edge before uniting them', () => {
    const glyph = '1000 0 -5000 -5000 3400 15000 d1 -5000 -5000 8400 20000 re f -5000 -5000 8400 20000 re f';
    const resources = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/TR 103 0 R>>>>>>';
    const threshold: TestObject = { number: 103, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.66 ge { 1 } { 0 } ifelse }') };
    const nestedMask: TestObject = {
      number: 104,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[${FAR}]/Group<</S/Transparency/CS/DeviceGray>>`, '1 g -1000 -1000 4000 4000 re f'),
    };
    const drawn = (state: string): RenderedPage =>
      renderPage(
        loadDocument(
          textPdfBytes({
            pages: [{ content: `/Sm gs ${RED_FILL}`, mediaBox: '0 0 3.96 3', resources }],
            objects: [
              ...maskOf(FAR, {
                content: `${state}1 g BT /F 1 Tf 0 0 Td (A) Tj ET`,
                resources: '/Resources<</Font<</F 105 0 R>>/ExtGState<</B<</SMask<</S/Luminosity/G 104 0 R>>>>>>>>',
                objects: [...type3Font(glyph), nestedMask],
              }),
              threshold,
            ],
          }),
        ),
        0,
        { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent' },
      );
    const united = drawn('/B gs ');
    expect({ width: united.width, height: united.height }).toStrictEqual({ width: 4, height: 3 });
    expect(Array.from({ length: 3 }, (_, y) => pixelAt(united, 3, y)[3])).toStrictEqual([0, 0, 0]);
    expect(united.rgba).toStrictEqual(drawn('').rgba);
    expect(united.warnings).toStrictEqual([]);
  });

  // A transparency group outside any soft mask keeps the page's partial coverage of its last pixels: a red fill past the page in a group at an alpha of 0.5, on a page 40.3 by 28.3 points at 144 ppi, 80.6 by 56.6 pixels, draws 0.6 of the last column at 128, 77, 0.6 of the last row at 77 and 0.36 of their corner at 46, where taking the page's part as whole pixels would draw 128.
  it('keeps the page edge of a group outside a soft mask at the page part of its pixels', () => {
    const group: TestObject = {
      number: 101,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[-50 -50 200 200]/Group<</S/Transparency>>', RED_FILL),
    };
    const page = renderPage(
      loadDocument(
        textPdfBytes({
          pages: [{ content: '/H gs /Fm Do', mediaBox: '0 0 40.3 28.3', resources: '/ExtGState<</H<</ca 0.5>>>>/XObject<</Fm 101 0 R>>' }],
          objects: [group],
        }),
      ),
      0,
      { size: { kind: 'resolution', pixelsPerInch: 144 }, background: 'transparent' },
    );
    expect({ width: page.width, height: page.height }).toStrictEqual({ width: 81, height: 57 });
    expect([pixelAt(page, 30, 20), pixelAt(page, 80, 20), pixelAt(page, 30, 56), pixelAt(page, 80, 56)]).toStrictEqual([
      [255, 0, 0, 128],
      [255, 0, 0, 77],
      [255, 0, 0, 77],
      [255, 0, 0, 46],
    ]);
  });
});
