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
}

const MEDIA_BOX_PAGE = { ...MEDIA_BOX, pageBBox: '0 0 10.8 5.88', pastBBox: '0 -0.1 10.9 5.88', rect: '0 0 10.8 5.88' } as const satisfies EdgePage;
// Its BBox sides map an ulp inside the page's at some resolutions, the right side at 13 ppi among them.
const CROP_BOX_PAGE = {
  ...CROP_BOX,
  pageBBox: '3.25 2.5 14.05 10.32',
  pastBBox: '3.25 2.4 14.15 10.32',
  rect: '3.25 2.5 10.8 7.82',
} as const satisfies EdgePage;
// Turned 90 degrees clockwise, the page's top side is the buffer's right and its right side the buffer's bottom.
const ROTATED_PAGE = {
  name: 'a MediaBox of 10.8 by 5.88 points turned 90 degrees',
  mediaBox: '0 0 10.8 5.88',
  entries: '/Rotate 90',
  pageBBox: '0 0 10.8 5.88',
  pastBBox: '0 0 10.9 5.98',
  rect: '0 0 10.8 5.88',
} as const satisfies EdgePage;
const EDGE_PAGES = [MEDIA_BOX_PAGE, CROP_BOX_PAGE, ROTATED_PAGE] as const satisfies Array<EdgePage>;

const FAR = '-1000 -1000 3000 3000';
const GREY_FILL = '0.5 g -1000 -1000 4000 4000 re f';
const WHITE_BACKDROP_STATES = '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[1]>>>>/None<</SMask/None>>>>';

// A luminosity mask's DeviceGray group with BBox `bbox` drawing `content`.
const maskGroup = (bbox: string, content: string, resources = ''): TestObject => ({
  number: 101,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${bbox}]/Group<</S/Transparency/CS/DeviceGray>>${resources}`, content),
});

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

describe('soft masks at the page edge', () => {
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

  // A group with no BBox clip starts under the page's whole pixels too, so the page edge counts once; a black group, which masks every paint out, shows the mask is built and applied rather than dropped.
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

  // A mask's group whose BBox is the page box, or ends past it inside the last pixel, clips nothing of the page on its right and bottom sides, so the page edge counts once there; mid grey shows the mask applied, and black over a white BC, which on the page's partial edge pixels would let the backdrop through in the part the BBox leaves out, shows nothing drawn.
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

  // Inside a group whose BBox runs past the page, a form whose BBox is the page box and a rectangular clip of the page box clip nothing of the page either.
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

  // At one pixel a point the page is 10.8 by 5.88 pixels; a BBox whose right or bottom side lies a millionth of a pixel inside the page's is taken as on it, and one further inside keeps its own edge, the mask there multiplying the page's coverage once more: column 10 is 0.8 inside the page and the mask 204 there, so the red is (204 × 204 + 127) / 255 = 163.7, rounded down to 163, and the corner, 0.704 inside the page, (180 × 204 + 127) / 255 = 144.5, to 144, the BBox's bottom side being the page's own and the mask whole there; row 5 is 0.88 inside the page and the mask 224 there, (224 × 224 + 127) / 255 = 197.3, to 197, and the corner (180 × 224 + 127) / 255 = 158.6, to 158.
  it.each([
    { side: 'right', inside: 1e-6, edge: undefined },
    { side: 'right', inside: 1.1e-6, edge: { pixels: 163, corner: 144 } },
    { side: 'bottom', inside: 1e-6, edge: undefined },
    { side: 'bottom', inside: 1.1e-6, edge: { pixels: 197, corner: 158 } },
  ] as const)('takes a BBox $side side $inside of a pixel inside the page side as on it only within a millionth of a pixel', ({ side, inside, edge }) => {
    const page = MEDIA_BOX_PAGE;
    const bbox = side === 'right' ? `0 0 ${String(10.8 - inside)} 5.88` : `0 ${inside.toFixed(7)} 10.8 5.88`;
    const masked = renderOf(page, 72, 'paper', `/Sm gs ${RED_FILL}`, [maskGroup(bbox, '1 g -1000 -1000 4000 4000 re f')], STATES);
    const plain = renderOf(page, 72, 'paper', RED_FILL, [], STATES);
    const expected = Uint8ClampedArray.from(plain.rgba);
    if (edge !== undefined) {
      const along = side === 'right' ? Array.from({ length: 6 }, (_, y) => ({ x: 10, y })) : Array.from({ length: 11 }, (_, x) => ({ x, y: 5 }));
      for (const { x, y } of along) {
        expected.set(over(RED, x === 10 && y === 5 ? edge.corner : edge.pixels, 'paper'), (y * 11 + x) * 4);
      }
    }
    expect(Uint8ClampedArray.from(masked.rgba)).toStrictEqual(expected);
    expect(masked.warnings).toStrictEqual([]);
  });

  // Outside a mask's group a clip lies under the page box, so its side is kept as written however near the page's: at one pixel a point a page side 10.5 from the origin covers half its last pixels, 127.5 rounded to 128, and a clip half a millionth of a pixel short of that side 127.49987, rounded to 127.
  it.each([
    { side: 'right', mediaBox: '0 0 10.5 5', clip: `0 0 ${String(10.5 - 0.5e-6)} 5` },
    { side: 'bottom', mediaBox: '0 0 5 10.5', clip: `0 ${(0.5e-6).toFixed(7)} 5 10.5` },
  ] as const)('keeps the $side side of a clip outside a mask within a millionth of a pixel inside the page side', ({ side, mediaBox, clip }) => {
    const page = { ...MEDIA_BOX_PAGE, mediaBox };
    const last = (content: string): ReadonlyArray<Pixel> => {
      const drawn = renderOf(page, 72, 'paper', content, [], STATES);
      return Array.from({ length: 5 }, (_, at) => (side === 'right' ? pixelAt(drawn, drawn.width - 1, at) : pixelAt(drawn, at, drawn.height - 1)));
    };
    expect(last(RED_FILL)).toStrictEqual(Array.from({ length: 5 }, () => over(RED, 128, 'paper')));
    expect(last(`${clip} re W n ${RED_FILL}`)).toStrictEqual(Array.from({ length: 5 }, () => over(RED, 127, 'paper')));
  });

  // The page is 10.8 points wide, so its last pixel column, x 10 to 11, lies partly outside it. A clip from x 10.85 to 10.95 leaves no pixel of the page, as one from x 20.85 to 20.95 does, so the mask set under either is built over no pixel and the fill under it draws nothing: the two pages charge the same processed bytes. Looked up under the page's whole pixels, as the mask's own group is, the first clip would hold part of column 10 and build the mask there.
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
});
