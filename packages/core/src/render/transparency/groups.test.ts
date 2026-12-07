import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { imageObject } from '../../testing/imagePage.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

type Pixel = ReadonlyArray<number>;

interface Spec {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly entries?: string;
  readonly catalog?: string;
  readonly box?: string;
}

// The page is 6 by 1 points unless it says otherwise, so that one point is one pixel and `x 0 w 1 re` is the columns x to x + w - 1.
const bytesOf = ({ content, resources, objects = [], entries = '', catalog = '', box = '0 0 6 1' }: Spec): Uint8Array =>
  textPdfBytes({
    pages: [resources === undefined ? { content, entries: `/CropBox[${box}]${entries}` } : { content, resources, entries: `/CropBox[${box}]${entries}` }],
    objects,
    catalog,
  });

const render = (spec: Spec, options: RenderPageOptions = {}): RenderedPage => renderPage(loadDocument(bytesOf(spec)), 0, { size: PPI_72, ...options });

// The processed bytes one render of the page charges.
const charged = (spec: Spec, options: RenderPageOptions = {}): number => {
  const document = loadDocument(bytesOf(spec));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72, ...options }));
  return budget.processedBytes.spent;
};

// Every pixel of the page as its red, green, blue and alpha, in reading order.
const pixelsOf = (page: RenderedPage): Array<Pixel> =>
  Array.from({ length: page.width * page.height }, (_, index) => Array.from(page.rgba.subarray(index * 4, index * 4 + 4)));

const form = (number: number, dictionary: string, content: string, box = '0 0 6 1'): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

const GROUP = '/Group<</S/Transparency>>';

const WHITE = [255, 255, 255, 255] as const;
const RED = [255, 0, 0, 255] as const;
const BLUE = [0, 0, 255, 255] as const;

// Red over columns 1 to 3, then blue over columns 3 and 4, both opaque: they overlap in column 3.
const RED_THEN_BLUE = '1 0 0 rg 1 0 3 1 re f 0 0 1 rg 3 0 2 1 re f';

// The page the shape of RED_THEN_BLUE is drawn on, a group at ca 0.3 over white. ISO 32000-1:2008, 11.4.8: the group's buffer holds red in columns 1 and 2 and blue in columns 3 and 4, each opaque, and is composited at round(0.3 × 255) = 77 of 255, so that red over white gives green and blue 255 - 77 = 178, and so does blue over white give red and green. Drawn as two paints each at 0.3, column 3 would be red at 0.3 and then blue at 0.3 over it.
const THIRD = '/ExtGState<</Third<</ca 0.3>>>>';
const THIRD_ROW: ReadonlyArray<Pixel> = [WHITE, [255, 178, 178, 255], [255, 178, 178, 255], [178, 178, 255, 255], [178, 178, 255, 255], WHITE];

const groupDetail = (reference: string): string =>
  `the transparency group ${reference} is drawn directly, the paints at the folded alpha, without the blend mode, soft mask or knockout`;

const unitDetail = (reference: string, items: string): string => `the transparency group ${reference} is composited as a unit at its alpha, ${items}`;

const warned = (detail: string) => ({ kind: 'transparency-approximated', detail });

// A real numeral of `digits` followed by `zeros` zeros, since content numbers have no exponent and an integer past 2^53 - 1 is invalid.
const big = (digits: string, zeros: number): string => `${digits}${'0'.repeat(zeros)}.`;

// A group whose content ends its path with `operator`, drawn under ca 0.
const zeroGroup = (operator: string): Spec => ({
  content: '/Zero gs /Fm Do',
  resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Zero<</ca 0>>>>',
  objects: [form(100, GROUP, `1 0 0 rg 1 0 3 1 re ${operator}`)],
});

// A group over the 6 by 2 page that paints a 4 by 2 rectangle, drawn under ca `alpha`.
const paintedGroup = (alpha: string): Spec => ({
  content: '/A gs /Fm Do',
  resources: `/XObject<</Fm 100 0 R>>/ExtGState<</A<</ca ${alpha}>>>>`,
  objects: [form(100, GROUP, '1 0 0 rg 0 0 4 2 re f', '0 0 6 2')],
  box: '0 0 6 2',
});

const numeral = (value: number): string => String(Number(value.toFixed(6)));

const re = ({ x, y, width, height }: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): string =>
  `${numeral(x)} ${numeral(y)} ${numeral(width)} ${numeral(height)} re`;

describe('transparency groups below alpha 1', () => {
  it('composites a group at ca 0.3 as one unit, the later opaque paint replacing the earlier where they overlap', () => {
    const page = render({ content: '/Third gs /Fm Do', resources: `/XObject<</Fm 100 0 R>>${THIRD}`, objects: [form(100, GROUP, RED_THEN_BLUE)] });
    expect(pixelsOf(page)).toStrictEqual(THIRD_ROW);
    expect(page.warnings).toStrictEqual([]);
  });

  it('composites a group at ca 0.5 holding a group at ca 0.4 nested in it, each level as a unit', () => {
    // ISO 32000-1:2008, 11.4.8. The page is white, and the outer group at 0.4, composited at 102 of 255, holds green in columns 0 to 3, then the inner group at 0.5, composited at 128 of 255, holding red in columns 2 to 4 and yellow in columns 4 and 5, then blue in columns 1 and 2.
    // Column 3 is the inner red at 128 of 255 over green, (128, 128, 0) once rounded half up, and over white at 102 of 255 it is (204, 204, 153). Columns 1 and 2 are blue over everything below, (153, 153, 255) over white. Columns 4 and 5 hold the inner yellow alone, which over white at 102 of 255 is (255, 255, 204).
    const outer = '0 1 0 rg 0 0 4 1 re f q /Half gs /Inner Do Q 0 0 1 rg 1 0 2 1 re f';
    const page = render({
      content: '/Two gs /Outer Do',
      resources: '/XObject<</Outer 100 0 R>>/ExtGState<</Two<</ca 0.4>>>>',
      objects: [
        form(100, `${GROUP}/Resources<</XObject<</Inner 101 0 R>>/ExtGState<</Half<</ca 0.5>>>>>>`, outer),
        form(101, GROUP, '1 0 0 rg 2 0 3 1 re f 1 1 0 rg 4 0 2 1 re f'),
      ],
    });
    expect(pixelsOf(page)).toStrictEqual([
      [153, 255, 153, 255],
      [153, 153, 255, 255],
      [153, 153, 255, 255],
      [204, 204, 153, 255],
      [255, 255, 204, 255],
      [255, 255, 204, 255],
    ]);
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    ['isolated', '/I true'],
    ['not isolated', '/I false'],
    ['of unstated isolation', ''],
  ])('draws a group %s as the same unit, over a white page', (_name, isolated) => {
    const page = render({
      content: '/Third gs /Fm Do',
      resources: `/XObject<</Fm 100 0 R>>${THIRD}`,
      objects: [form(100, `/Group<</S/Transparency${isolated}>>`, RED_THEN_BLUE)],
    });
    expect(pixelsOf(page)).toStrictEqual(THIRD_ROW);
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    ['knockout', '/Third gs', '/Group<</S/Transparency/K true>>', 'as a non-knockout group'],
    ['the blend mode Multiply', '/Mul gs /Third gs', GROUP, 'under Normal in place of the blend mode Multiply'],
    [
      'knockout and the blend mode Multiply',
      '/Mul gs /Third gs',
      '/Group<</S/Transparency/K true>>',
      'as a non-knockout group, under Normal in place of the blend mode Multiply',
    ],
  ])('composites a group at ca 0.3 with %s as the unit it is without it, and warns once of what it approximates', (_name, content, group, items) => {
    const page = render({
      content: `${content} /Fm Do`,
      resources: `/XObject<</Fm 100 0 R>>/ExtGState<</Third<</ca 0.3>>/Mul<</BM/Multiply>>>>`,
      objects: [form(100, group, RED_THEN_BLUE)],
    });
    expect(pixelsOf(page)).toStrictEqual(THIRD_ROW);
    expect(page.warnings).toStrictEqual([warned(unitDetail('100 0 R', items))]);
  });

  it('names each group it approximates by its own reference, once however often it is drawn', () => {
    const page = render({
      content: '/Third gs /Fm Do /Fm2 Do /Fm Do',
      resources: `/XObject<</Fm 100 0 R/Fm2 101 0 R>>${THIRD}`,
      objects: [form(100, '/Group<</S/Transparency/K true>>', '1 0 0 rg 0 0 1 1 re f'), form(101, '/Group<</S/Transparency/K true>>', '1 0 0 rg 1 0 1 1 re f')],
    });
    expect(page.warnings).toStrictEqual([warned(unitDetail('100 0 R', 'as a non-knockout group')), warned(unitDetail('101 0 R', 'as a non-knockout group'))]);
  });

  it.each([
    ['the blend mode Multiply', '/Mul gs /Fm Do', GROUP],
    ['knockout', '/Fm Do', '/Group<</S/Transparency/K true>>'],
  ])('draws a group at alpha 1 with %s directly, and warns that it is drawn directly', (_name, content, group) => {
    const page = render({
      content,
      resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Mul<</BM/Multiply>>>>',
      objects: [form(100, group, RED_THEN_BLUE)],
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, RED, RED, BLUE, BLUE, WHITE]);
    expect(page.warnings).toStrictEqual([warned(groupDetail('100 0 R'))]);
  });

  it('draws nothing for a group at ca 0, with no warning, and charges nothing for drawing it', () => {
    // The group's content is `f` in one page and `n` in the other, a paint that ends the path without drawing it, so that the content is the same length and the interpreter charges the same, and only drawing could charge the difference.
    const page = render(zeroGroup('f'));
    expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 6 }, () => WHITE));
    expect(page.warnings).toStrictEqual([]);
    expect(charged(zeroGroup('f'))).toBe(charged(zeroGroup('n')));
  });

  it.each([
    ['a BBox outside the page', '/Third gs /Fm Do', '20 20 30 30'],
    ['a clip with no area', '/Third gs 0 0 0 0 re W n /Fm Do', '0 0 6 1'],
  ])('draws nothing for a group at ca 0.3 with %s, with no warning, and draws on after it', (_name, content, box) => {
    const page = render({
      content: `q ${content} Q 1 0 0 rg 0 0 1 1 re f`,
      resources: `/XObject<</Fm 100 0 R>>${THIRD}`,
      objects: [form(100, GROUP, '0 0 1 rg 0 0 6 1 re f', box)],
    });
    expect(pixelsOf(page)).toStrictEqual([RED, WHITE, WHITE, WHITE, WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a page whose own Group entry is a knockout group as it draws the page without it, with no warning', () => {
    const content = '0 0 1 rg 1 0 3 1 re f';
    const plain = render({ content });
    const grouped = render({ content, entries: '/Group<</S/Transparency/K true>>' });
    expect(pixelsOf(grouped)).toStrictEqual([WHITE, BLUE, BLUE, BLUE, WHITE, WHITE]);
    expect(grouped.rgba).toStrictEqual(plain.rgba);
    expect(grouped.warnings).toStrictEqual([]);
  });
});

describe('alpha constants outside 0 to 1', () => {
  // ISO 32000-1:2008, Table 58 defines the effect of ca and CA from 0 to 1, so a constant outside it is drawn as the nearer end.
  const ALPHAS =
    '/ExtGState<</Over<</ca 1.5>>/Under<</ca -0.5/CA -0.5>>/Negated<</CA -0.5>>/Exact<</ca 1>>/Third<</ca 0.3>>/Twice<</ca 2>>/Group<</ca 1.5>>/Negative<</ca -0.5>>/Half<</ca 0.5>>>>';

  // A 1 by 1 red image whose soft mask is one sample of 0x80, drawn over the white 1 by 1 page.
  const maskedImage = (state: string): Spec => ({
    content: `${state} /Im Do`,
    resources: `/XObject<</Im 100 0 R>>${ALPHAS}`,
    objects: [
      imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(255, 0, 0)),
      imageObject(101, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0x80)),
    ],
    box: '0 0 1 1',
  });

  // A mid-grey page of 0.5 g, which is 128 in each channel, for the paints that must leave it as it is.
  const GREY: Pixel = [128, 128, 128, 255];
  const GREY_PAGE = '0.5 g 0 0 6 1 re f';

  // The soft mask's 128 of 255 over white: green and blue are 255 - 128 = 127.
  const HALF_RED: Pixel = [255, 127, 127, 255];

  it('draws an image with a soft mask at ca 1.5 as it draws it at ca 1', () => {
    expect(pixelsOf(render(maskedImage('/Exact gs')))).toStrictEqual([HALF_RED]);
    expect(pixelsOf(render(maskedImage('/Over gs')))).toStrictEqual([HALF_RED]);
  });

  it('draws nothing for an image at ca -0.5, leaving a mid-grey backdrop as it was', () => {
    const page = render({ ...maskedImage('/Under gs'), content: `${GREY_PAGE} /Under gs /Im Do` });
    expect(pixelsOf(page)).toStrictEqual([GREY]);
  });

  it('draws a fill at ca 1.5 as at ca 1, a half-covered pixel at half, not past it', () => {
    // The rectangle covers columns 1 and 2 and half of column 3, which is red at 128 of 255 over white.
    const page = render({ content: '/Over gs 1 0 0 rg 1 0 2.5 1 re f', resources: ALPHAS });
    expect(pixelsOf(page)).toStrictEqual([WHITE, RED, RED, HALF_RED, WHITE, WHITE]);
  });

  it('draws a stroke at CA -0.5 beside a fill as a stroke at alpha 0, knocking the fill out where it covers it', () => {
    // The rectangle from 1.5 to 3.5 is filled red at ca 1 over a mid-grey page, and its stroke of width 1 covers columns 1 and 3 whole and leaves column 2 to the fill.
    const page = render({ content: `${GREY_PAGE} /Negated gs 1 0 0 rg 0 0 1 RG 1 w 1.5 -1 2 3 re B`, resources: ALPHAS });
    expect(pixelsOf(page)).toStrictEqual([GREY, GREY, RED, GREY, GREY, GREY]);
  });

  it('draws a group at ca 1.5 directly as at alpha 1, its paint at its own ca 0.3, with no warning', () => {
    const page = render({
      content: '/Group gs /Fm Do',
      resources: `/XObject<</Fm 100 0 R>>${ALPHAS}`,
      objects: [form(100, `${GROUP}/Resources<<${ALPHAS}>>`, '/Third gs 1 0 0 rg 1 0 3 1 re f')],
    });
    // Red at 77 of 255 over white, not at 1.5 × 0.3 = 0.45.
    expect(pixelsOf(page)).toStrictEqual([WHITE, [255, 178, 178, 255], [255, 178, 178, 255], [255, 178, 178, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws nothing for a group at ca -0.5, as for a group at alpha 0, with no warning', () => {
    const page = render({
      content: '/Negative gs /Fm Do',
      resources: `/XObject<</Fm 100 0 R>>${ALPHAS}`,
      objects: [form(100, GROUP, '1 0 0 rg 1 0 3 1 re f')],
    });
    expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 6 }, () => WHITE));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a paint at ca 2 in a group at ca 0.5 as at ca 1 in the buffer, and composites the group at 0.5', () => {
    const page = render({
      content: '/Half gs /Fm Do',
      resources: `/XObject<</Fm 100 0 R>>${ALPHAS}`,
      objects: [form(100, `${GROUP}/Resources<<${ALPHAS}>>`, '/Twice gs 1 0 0 rg 1 0 2.5 1 re f')],
    });
    // The buffer holds red at 255 of 255 in columns 1 and 2 and at 128 of 255 in column 3. The group is composited at 128 of 255, so red over white gives green and blue 255 - 128 = 127 in columns 1 and 2, and in column 3 at 128 × 128 / 255 = 64.25, which rounds to 64, so 255 - 64 = 191.
    expect(pixelsOf(page)).toStrictEqual([WHITE, HALF_RED, HALF_RED, [255, 191, 191, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a paint at ca 2 in a group at ca 0.5 that is drawn directly at the folded alpha 0.5, not at 1', () => {
    // The group's box is 50 by 20 pixels, 1,000, whose frame is granted at 13 × 1,000 + 1,024 + 1,288 = 15,312 bytes, so one byte less draws it directly.
    const page = render(
      {
        content: '/Half gs /Fm Do',
        resources: `/XObject<</Fm 100 0 R>>${ALPHAS}`,
        objects: [form(100, `${GROUP}/Resources<<${ALPHAS}>>`, '/Twice gs 1 0 0 rg 0 0 30 20 re f', '0 0 50 20')],
        box: '0 0 50 20',
      },
      { maxRenderBytes: 15_311 },
    );
    expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 1000 }, (_, index) => (index % 50 < 30 ? HALF_RED : WHITE)));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail: 'the transparency group 100 0 R is drawn directly at the folded alpha, since its buffer would pass maxRenderBytes',
        reason: 'max-render-bytes',
      },
    ]);
  });
});

describe('the frames of groups across the content', () => {
  it('draws the paints after a group whose clip cannot be built, warning of the group by its draw event', () => {
    // 1e200 × 1e200 overflows, so the second cm makes the clip path's points not finite and its node fails to build when the group begins. The first fill is draw event 0, the clip 1 and the group's begin 2.
    const cm = `${big('1', 200)} 0 0 ${big('1', 200)} 0 0 cm`;
    const page = render({
      content: `/One gs 0 0 1 rg 0 0 1 1 re f /Third gs q ${cm} ${cm} 0 0 1 1 re W n /Fm Do Q /One gs 1 1 0 rg 5 0 1 1 re f /Third gs /Fm2 Do`,
      resources: `/XObject<</Fm 100 0 R/Fm2 101 0 R>>/ExtGState<</Third<</ca 0.3>>/One<</ca 1>>>>`,
      objects: [form(100, GROUP, '1 0 0 rg 0 0 6 1 re f'), form(101, GROUP, RED_THEN_BLUE)],
    });
    expect(pixelsOf(page)).toStrictEqual([BLUE, [255, 178, 178, 255], [255, 178, 178, 255], [178, 178, 255, 255], [178, 178, 255, 255], [255, 255, 0, 255]]);
    const detail: unknown = expect.stringMatching(/^group 2 is not drawn: /);
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail }]);
  });

  it('draws every paint and every group of a page whose groups end between paints', () => {
    // The groups at 0.3 and 0.5 are composited at 77 and 128 of 255 over white: blue at 77 gives red and green 178, and yellow at 128 gives blue 255 - 128 = 127.
    const page = render({
      content: '1 0 0 rg 0 0 1 1 re f /Third gs /Fm Do /One gs 0 1 0 rg 3 0 1 1 re f /Half gs /Fm2 Do /One gs 0 0 0 rg 5 0 1 1 re f',
      resources: '/XObject<</Fm 100 0 R/Fm2 101 0 R>>/ExtGState<</Third<</ca 0.3>>/Half<</ca 0.5>>/One<</ca 1>>>>',
      objects: [form(100, GROUP, '0 0 1 rg 1 0 2 1 re f'), form(101, GROUP, '1 1 0 rg 4 0 1 1 re f')],
    });
    expect(pixelsOf(page)).toStrictEqual([RED, [178, 178, 255, 255], [178, 178, 255, 255], [0, 255, 0, 255], [255, 255, 127, 255], [0, 0, 0, 255]]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('renders one document twice to the same pixels and warnings', () => {
    // The top row (the page's y from 1 to 2) holds the group at 0.3 and the bottom row the groups at 0.4 and 0.5, and the page also draws a knockout group, so that its warning is rendered twice.
    const document = loadDocument(
      bytesOf({
        content: '/Third gs /Fm Do /Two gs /Outer Do /Third gs /Ko Do',
        resources: '/XObject<</Fm 100 0 R/Outer 101 0 R/Ko 103 0 R>>/ExtGState<</Third<</ca 0.3>>/Two<</ca 0.4>>>>',
        objects: [
          form(100, GROUP, `1 0 0 rg 1 1 3 1 re f 0 0 1 rg 3 1 2 1 re f`, '0 0 6 2'),
          form(
            101,
            `${GROUP}/Resources<</XObject<</Inner 102 0 R>>/ExtGState<</Half<</ca 0.5>>>>>>`,
            '0 1 0 rg 0 0 4 1 re f q /Half gs /Inner Do Q 0 0 1 rg 1 0 2 1 re f',
            '0 0 6 2',
          ),
          form(102, GROUP, '1 0 0 rg 2 0 3 1 re f 1 1 0 rg 4 0 2 1 re f', '0 0 6 2'),
          form(103, '/Group<</S/Transparency/K true>>', '0 0 0 rg 0 0 0 0 re f', '0 0 6 2'),
        ],
        box: '0 0 6 2',
      }),
    );
    const first = renderPage(document, 0, { size: PPI_72 });
    const second = renderPage(document, 0, { size: PPI_72 });
    expect(pixelsOf(first)).toStrictEqual([
      ...THIRD_ROW,
      [153, 255, 153, 255],
      [153, 153, 255, 255],
      [153, 153, 255, 255],
      [204, 204, 153, 255],
      [255, 255, 204, 255],
      [255, 255, 204, 255],
    ]);
    expect(first.warnings).toStrictEqual([warned(unitDetail('103 0 R', 'as a non-knockout group'))]);
    expect(second.rgba).toStrictEqual(first.rgba);
    expect(second.warnings).toStrictEqual(first.warnings);
  });
});

// Each spec draws a group at ca `alpha` that paints the whole page red; 0.0, 0.5 and 1.0 are the same length, so the interpreter charges each the same.
const OFF = { number: 101, body: '<</Type/OCG/Name(Off)>>' };
const hiddenGroup = (alpha: string): Spec => ({
  content: '/OC /Off BDC /A gs /Fm Do EMC',
  resources: `/XObject<</Fm 100 0 R>>/Properties<</Off 101 0 R>>/ExtGState<</A<</ca ${alpha}>>>>`,
  objects: [form(100, GROUP, '1 0 0 rg 0 0 6 1 re f'), OFF],
  catalog: '/OCProperties<</OCGs[101 0 R]/D<</OFF[101 0 R]>>>>',
});
const groupInZeroGroup = (alpha: string): Spec => ({
  content: '/Zero gs /Fm Do',
  resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Zero<</ca 0>>>>',
  objects: [
    form(100, `${GROUP}/Resources<</XObject<</In 102 0 R>>/ExtGState<</A<</ca ${alpha}>>>>>>`, '/A gs /In Do'),
    form(102, GROUP, '1 0 0 rg 0 0 6 1 re f'),
  ],
});

describe('what a group at alpha below 1 charges', () => {
  it('charges 256 bytes, a quarter byte for each pixel of its box and a quarter byte for each pixel it painted, beyond what the same group at alpha 1 charges', () => {
    // The group's box is the BBox 0 0 6 2, 12 pixels, 3 bytes; it paints the 4 by 2 rectangle, 8 pixels, 2 bytes; the alpha 1.0 draws it directly, and 0.5 and 1.0 are the same length.
    expect(charged(paintedGroup('0.5')) - charged(paintedGroup('1.0'))).toBe(256 + 3 + 2);
  });

  it.each([
    ['that optional content hides', hiddenGroup],
    ['inside a group at ca 0', groupInZeroGroup],
  ] as const)('charges and warns nothing for a group %s, whatever its alpha', (_name, spec) => {
    for (const alpha of ['0.0', '0.5']) {
      const page = render(spec(alpha));
      expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 6 }, () => WHITE));
      expect(page.warnings).toStrictEqual([]);
      expect(charged(spec(alpha))).toBe(charged(spec('1.0')));
    }
  });
});

// A page of 20 by 12 points that draws one group at ca 0.5 after `before`, the group painting red over 10 by 6 and then blue over 10 by 6 of them.
const halfPage = (
  before: string,
  objects: ReadonlyArray<TestObject> = [form(100, GROUP, '1 0 0 rg 2 2 10 6 re f 0 0 1 rg 6 4 10 6 re f', '0 0 20 12')],
): Spec => ({
  content: `${before}/Half gs /Fm Do`,
  resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
  objects,
  box: '0 0 20 12',
});

// A clip by a path of Bézier curves, which is covered by a mask in place of a rectangle: a circle 12 points across, 4 beyond the left and the top edges and 2 beyond the right and the bottom.
const CIRCLE_CLIP = '10 6 m 10 9.3 7.3 12 4 12 c 0.7 12 -2 9.3 -2 6 c -2 2.7 0.7 0 4 0 c 7.3 0 10 2.7 10 6 c h W n ';

describe('what a group at alpha below 1 that gets no buffer charges', () => {
  // Every group at ca 0.5 pays 256 bytes before its clip is looked up (ISO 32000-1:2008, 11.4), the buffer granted or not, so that each figure below holds those 256 bytes, whether the group is drawn directly, not drawn at all or composited as a unit.
  it.each([
    ['whose buffer would pass maxRenderBytes', halfPage(''), { maxRenderBytes: 1500 }, 3959, [['transparency-approximated', 'max-render-bytes']]],
    [
      'whose curved clip cannot be covered within maxRenderBytes',
      halfPage(CIRCLE_CLIP),
      { maxRenderBytes: 100 },
      4600,
      [['paint-not-drawn', 'max-render-bytes']],
    ],
    [
      'under a clip that failed at an earlier paint',
      halfPage(`${CIRCLE_CLIP}0 1 0 rg 0 0 5 5 re f `),
      { maxRenderBytes: 100 },
      4686,
      [['paint-not-drawn', 'max-render-bytes']],
    ],
    ['under a clip that leaves nothing of its box', halfPage('30 30 2 2 re W n '), {}, 4378, []],
  ] as const)('charges the 256 bytes of a group %s', (_name, spec, options, bytes, reasons) => {
    expect(charged(spec, options)).toBe(bytes);
    expect(render(spec, options).warnings.map(({ kind, reason }) => [kind, reason])).toStrictEqual(reasons);
  });
});

// A circle 6 points across at the left edge of the page, 3 points from the bottom: a clip by curves, covered by a mask over the 6 by 6 pixels of its bounds.
const SMALL_CIRCLE_CLIP = '6 6 m 6 7.7 4.7 9 3 9 c 1.3 9 0 7.7 0 6 c 0 4.3 1.3 3 3 3 c 4.7 3 6 4.3 6 6 c h W n ';

// A pixel of the circle: red at ca 0.5 over white with the level of green and blue the clip's coverage leaves.
const pink = (level: number): Pixel => [255, level, level, 255];

// The six pixels of a row across the circle, then the white of the rest of the 20 pixels.
const circleRow = (left: ReadonlyArray<Pixel>): Array<Pixel> => [...left, ...Array.from({ length: 14 }, () => WHITE)];

describe('a group at alpha below 1 under a curved clip', () => {
  // The group's box is the 6 by 6 pixels of the clip's bounds, 36 pixels, not the 240 pixels of the page: the frame is charged a quarter byte for each pixel of the box and a quarter byte for each it painted, so that 204 pixels less are 51 bytes less.
  it('composites a group of the whole page over the clip, and charges for the pixels of the clip alone', () => {
    const spec = halfPage(SMALL_CIRCLE_CLIP, [form(100, GROUP, '1 0 0 rg 0 0 20 12 re f', '0 0 20 12')]);
    const page = render(spec);
    const ring = [251, 184, 140, 140, 184, 251].map(pink);
    const side = [184, 127, 127, 127, 127, 184].map(pink);
    const middle = [140, 127, 127, 127, 127, 140].map(pink);
    expect({ pixels: pixelsOf(page), warnings: page.warnings, charged: charged(spec) }).toStrictEqual({
      pixels: [
        ...Array.from({ length: 3 * 20 }, () => WHITE),
        ...[ring, side, middle, middle, side, ring].flatMap(circleRow),
        ...Array.from({ length: 3 * 20 }, () => WHITE),
      ],
      warnings: [],
      charged: 4927,
    });
  });
});

describe('a group at alpha below 1 inside a group drawn directly', () => {
  // The outer group, at 0.5, is 20 by 12 pixels, whose buffer 3,000 bytes cannot hold, since it needs 13 × 240 + 1,024 + 1,288 = 5,432, so it is drawn directly at 0.5. The inner group, at 0.3, is the 4 by 4 pixels at the left of the page's lowest rows, whose buffer needs 13 × 16 + 1,024 + 1,288 = 2,520, so that it is composited as a unit at 0.3 times the 0.5 folded in from the outer.
  // ISO 32000-1:2008, 11.6.4.4: the alphas multiply before the product is a byte, round(0.15 × 255) = round(38.25) = 38 of 255, which over white is 255 - 38 = 217 in green and blue; each alpha made a byte first would give round(128 × 77 / 255) = round(38.65) = 39, and 216.
  it('composites the inner buffer at the alpha of both groups multiplied', () => {
    const inner = form(101, GROUP, '1 0 0 rg 0 0 4 4 re f', '0 0 4 4');
    const outer = form(100, `${GROUP}/Resources<</ExtGState<</Third<</ca 0.3>>>>/XObject<</In 101 0 R>>>>`, '/Third gs /In Do', '0 0 20 12');
    const page = render(halfPage('', [outer, inner]), { maxRenderBytes: 3000 });
    const row = [...Array.from({ length: 4 }, () => pink(217)), ...Array.from({ length: 16 }, () => WHITE)];
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: [...Array.from({ length: 8 * 20 }, () => WHITE), ...Array.from({ length: 4 }, () => row).flat()],
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'the transparency group 100 0 R is drawn directly at the folded alpha, since its buffer would pass maxRenderBytes',
          reason: 'max-render-bytes',
        },
      ],
    });
  });
});

// Over an opaque backdrop, two roundings of a product of alphas differ by at most one level in a channel.
const withinOne = (grouped: RenderedPage, direct: RenderedPage): Array<boolean> =>
  Array.from(grouped.rgba, (level, index) => Math.abs(level - (direct.rgba[index] ?? -1)) <= 1);

const paperBackdrop = (
  below: { readonly red: number; readonly green: number; readonly blue: number; readonly rectangle: Parameters<typeof re>[0] } | undefined,
): string => (below === undefined ? '' : `${numeral(below.red / 255)} ${numeral(below.green / 255)} ${numeral(below.blue / 255)} rg ${re(below.rectangle)} f `);

describe('properties', () => {
  // A group at alpha a holding one solid fill of its own alpha 1 is that fill drawn at ca a under the group's BBox as a clip.
  const edge = fc.integer({ min: 0, max: 80 }).map(value => value / 10);
  const span = fc.integer({ min: 1, max: 80 }).map(value => value / 10);
  const byte = fc.integer({ min: 0, max: 255 });
  const alpha = fc.integer({ min: 1, max: 254 }).map(value => value / 255);
  const rectangle = fc.record({ x: edge, y: edge, width: span, height: span });
  const clipBox = fc.record({
    x: fc.integer({ min: 0, max: 7 }),
    y: fc.integer({ min: 0, max: 3 }),
    width: fc.integer({ min: 1, max: 8 }),
    height: fc.integer({ min: 1, max: 4 }),
  });
  const backdrop = fc.record({ red: byte, green: byte, blue: byte, alpha: fc.integer({ min: 1, max: 255 }).map(value => value / 255), rectangle });

  it('composites a group at alpha a holding one fill as the fill at ca a clipped to the BBox, over any backdrop', () => {
    fc.assert(
      fc.property(
        alpha,
        rectangle,
        fc.tuple(byte, byte, byte),
        clipBox,
        fc.option(backdrop, { nil: undefined }),
        fc.constantFrom('paper', 'transparent'),
        (groupAlpha, fill, [red, green, blue], clip, below, background) => {
          const colour = `${numeral(red / 255)} ${numeral(green / 255)} ${numeral(blue / 255)} rg`;
          const under =
            below === undefined
              ? ''
              : `/Back gs ${numeral(below.red / 255)} ${numeral(below.green / 255)} ${numeral(below.blue / 255)} rg ${re(below.rectangle)} f `;
          const resources = `/XObject<</Fm 100 0 R>>/ExtGState<</Back<</ca ${String(below?.alpha ?? 1)}>>/A<</ca ${String(groupAlpha)}>>>>`;
          const bbox = `${String(clip.x)} ${String(clip.y)} ${String(clip.x + clip.width)} ${String(clip.y + clip.height)}`;
          const box = '0 0 8 4';
          const grouped = render(
            { content: `${under}/A gs /Fm Do`, resources, objects: [form(100, GROUP, `${colour} ${re(fill)} f`, bbox)], box },
            { background },
          );
          const direct = render(
            {
              content: `${under}q ${String(clip.x)} ${String(clip.y)} ${String(clip.width)} ${String(clip.height)} re W n /A gs ${colour} ${re(fill)} f Q`,
              resources,
              box,
            },
            { background },
          );
          expect(grouped.warnings).toStrictEqual([]);
          expect([...grouped.rgba]).toStrictEqual([...direct.rgba]);
        },
      ),
    );
  });

  const opaqueBackdrop = fc.option(fc.record({ red: byte, green: byte, blue: byte, rectangle }), { nil: undefined });

  it('composites a group at alpha a holding one fill at its own alpha b within one level of the fill at ca a × b, over an opaque backdrop', () => {
    fc.assert(
      fc.property(
        alpha,
        alpha,
        rectangle,
        fc.tuple(byte, byte, byte),
        clipBox,
        opaqueBackdrop,
        (groupAlpha, fillAlpha, fill, [red, green, blue], clip, below) => {
          const colour = `${numeral(red / 255)} ${numeral(green / 255)} ${numeral(blue / 255)} rg`;
          const under = paperBackdrop(below);
          const bbox = `${String(clip.x)} ${String(clip.y)} ${String(clip.x + clip.width)} ${String(clip.y + clip.height)}`;
          const box = '0 0 8 4';
          const grouped = render(
            {
              content: `${under}/A gs /Fm Do`,
              resources: `/XObject<</Fm 100 0 R>>/ExtGState<</A<</ca ${String(groupAlpha)}>>>>`,
              objects: [form(100, `${GROUP}/Resources<</ExtGState<</B<</ca ${String(fillAlpha)}>>>>>>`, `/B gs ${colour} ${re(fill)} f`, bbox)],
              box,
            },
            { background: 'paper' },
          );
          const direct = render(
            {
              content: `${under}q ${String(clip.x)} ${String(clip.y)} ${String(clip.width)} ${String(clip.height)} re W n /P gs ${colour} ${re(fill)} f Q`,
              resources: `/ExtGState<</P<</ca ${numeral(groupAlpha * fillAlpha)}>>>>`,
              box,
            },
            { background: 'paper' },
          );
          expect(grouped.warnings).toStrictEqual([]);
          expect(withinOne(grouped, direct)).toStrictEqual(Array.from({ length: 8 * 4 * 4 }, () => true));
        },
      ),
    );
  });

  it('composites two nested groups at alphas a and a2 holding one opaque fill within one level of the fill at ca a × a2, over an opaque backdrop', () => {
    fc.assert(
      fc.property(
        alpha,
        alpha,
        rectangle,
        fc.tuple(byte, byte, byte),
        clipBox,
        opaqueBackdrop,
        (outerAlpha, innerAlpha, fill, [red, green, blue], clip, below) => {
          const colour = `${numeral(red / 255)} ${numeral(green / 255)} ${numeral(blue / 255)} rg`;
          const under = paperBackdrop(below);
          const bbox = `${String(clip.x)} ${String(clip.y)} ${String(clip.x + clip.width)} ${String(clip.y + clip.height)}`;
          const box = '0 0 8 4';
          const grouped = render(
            {
              content: `${under}/A gs /Outer Do`,
              resources: `/XObject<</Outer 100 0 R>>/ExtGState<</A<</ca ${String(outerAlpha)}>>>>`,
              objects: [
                form(100, `${GROUP}/Resources<</XObject<</Inner 101 0 R>>/ExtGState<</B<</ca ${String(innerAlpha)}>>>>>>`, '/B gs /Inner Do', bbox),
                form(101, GROUP, `${colour} ${re(fill)} f`, bbox),
              ],
              box,
            },
            { background: 'paper' },
          );
          const direct = render(
            {
              content: `${under}q ${String(clip.x)} ${String(clip.y)} ${String(clip.width)} ${String(clip.height)} re W n /P gs ${colour} ${re(fill)} f Q`,
              resources: `/ExtGState<</P<</ca ${numeral(outerAlpha * innerAlpha)}>>>>`,
              box,
            },
            { background: 'paper' },
          );
          expect(grouped.warnings).toStrictEqual([]);
          expect(withinOne(grouped, direct)).toStrictEqual(Array.from({ length: 8 * 4 * 4 }, () => true));
        },
      ),
    );
  });
});
