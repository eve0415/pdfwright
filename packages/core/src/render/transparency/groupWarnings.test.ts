import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

type Pixel = ReadonlyArray<number>;

interface Spec {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
}

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// The page is 6 by 1 points on white paper, rendered at 72 pixels per inch, so that one point is one pixel and `x 0 w 1 re` covers the columns x to x + w - 1.
const bytesOf = ({ content, resources, objects }: Spec): Uint8Array =>
  textPdfBytes({ pages: [{ content, resources, entries: '/CropBox[0 0 6 1]' }], objects, catalog: '' });

const render = (spec: Spec): RenderedPage => renderPage(loadDocument(bytesOf(spec)), 0, { size: PPI_72 });

// The processed bytes one render of the page charges.
const charged = (spec: Spec): number => {
  const document = loadDocument(bytesOf(spec));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// Every pixel of the page as its red, green, blue and alpha, in reading order.
const pixelsOf = (page: RenderedPage): Array<Pixel> =>
  Array.from({ length: page.width * page.height }, (_, index) => Array.from(page.rgba.subarray(index * 4, index * 4 + 4)));

const form = (number: number, dictionary: string, content: string, box = '0 0 6 1'): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

const WHITE: Pixel = [255, 255, 255, 255];
const WHITE_ROW: ReadonlyArray<Pixel> = Array.from({ length: 6 }, () => WHITE);

// Opaque blue drawn at coverage c over white is (255 - c, 255 - c, 255): 11.3.6 source-over keeps 255 - c of the white.
const blue = (coverage: number): Pixel => [255 - coverage, 255 - coverage, 255, 255];

const warned = (detail: string) => ({ kind: 'transparency-approximated', detail });

const zeroDetail = (items: string): string => `the transparency group 100 0 R is drawn as nothing at alpha 0, ${items}`;

const GROUP = '/Group<</S/Transparency>>';
const KNOCKOUT = '/Group<</S/Transparency/K true>>';

// A page that draws a group painting red over columns 1 to 3 at alpha 0 after `before`, whose last paint operator is `operator`, which is `f` to paint and `n` to end the path with no paint.
const zeroGroup = (group: string, before: string, operator: string, states = '', objects: ReadonlyArray<TestObject> = []): Spec => ({
  content: `${before} /Zero gs /Fm Do`,
  resources: `/XObject<</Fm 100 0 R>>/ExtGState<</Zero<</ca 0>>/Mul<</BM/Multiply>>/Neg<</ca -0.5>>${states}>>`,
  objects: [form(100, group, `1 0 0 rg 1 0 3 1 re ${operator}`), ...objects],
});

describe('a transparency group at alpha 0', () => {
  // ISO 32000-1:2008, 11.4.8: a group composited at alpha 0 leaves the backdrop as it was, as Normal, unmasked and non-knockout compositing of nothing would.
  // The group's content is `f` in one page and `n` in the other, a paint that ends the path without drawing it, so that the content has the same length and the interpreter charges the same, and only drawing could charge the difference.
  it.each([
    ['ca 0', ''],
    ['ca -0.5, which is clamped to 0', '/Neg gs'],
  ])('draws nothing for a Normal, unmasked, non-knockout group at %s, with no warning, and charges nothing for drawing it', (_name, before) => {
    const page = render(zeroGroup(GROUP, before, 'f'));
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([]);
    expect(charged(zeroGroup(GROUP, before, 'f'))).toBe(charged(zeroGroup(GROUP, before, 'n')));
  });

  // ISO 32000-1:2008, 11.4.6: a knockout group's elements composite against its initial backdrop, and 11.3.5 gives the blend mode of the group's compositing. Neither changes the result at alpha 0, but the warning says the group was not composited as written.
  it.each([
    ['a knockout group', KNOCKOUT, '', 'as a non-knockout group'],
    ['the blend mode Multiply', GROUP, '/Mul gs', 'under Normal in place of the blend mode Multiply'],
    ['a knockout group under the blend mode Multiply', KNOCKOUT, '/Mul gs', 'as a non-knockout group, under Normal in place of the blend mode Multiply'],
  ])('draws nothing for %s at ca 0, warns once of what it approximates, and charges nothing for drawing it', (_name, group, before, items) => {
    const page = render(zeroGroup(group, before, 'f'));
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([warned(zeroDetail(items))]);
    expect(charged(zeroGroup(group, before, 'f'))).toBe(charged(zeroGroup(group, before, 'n')));
  });

  it('warns once for a knockout group however often it is drawn, and for each group by its own reference', () => {
    const page = render({
      content: '/Zero gs /Fm Do /Fm2 Do /Fm Do',
      resources: '/XObject<</Fm 100 0 R/Fm2 101 0 R>>/ExtGState<</Zero<</ca 0>>>>',
      objects: [form(100, KNOCKOUT, '1 0 0 rg 0 0 1 1 re f'), form(101, KNOCKOUT, '1 0 0 rg 1 0 1 1 re f')],
    });
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([
      warned('the transparency group 100 0 R is drawn as nothing at alpha 0, as a non-knockout group'),
      warned('the transparency group 101 0 R is drawn as nothing at alpha 0, as a non-knockout group'),
    ]);
  });

  it('warns that a soft mask that was never begun is not applied to a group at ca 0, with the other items after it in order', () => {
    // The mask's G is the number 5, not a stream, so the mask is never begun and the group under it is drawn without it.
    const page = render(zeroGroup(KNOCKOUT, '/Sm gs /Mul gs', 'f', '/Sm<</SMask<</S/Luminosity/G 5>>>>'));
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([
      warned(zeroDetail('as a non-knockout group, under Normal in place of the blend mode Multiply, without its soft mask')),
    ]);
  });

  it('warns only of the soft mask for a Normal, non-knockout group at ca 0 under a mask that was never begun', () => {
    const spec = zeroGroup(GROUP, '/Sm gs', 'f', '/Sm<</SMask<</S/Luminosity/G 5>>>>');
    const page = render(spec);
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([warned(zeroDetail('without its soft mask'))]);
    expect(charged(spec)).toBe(charged(zeroGroup(GROUP, '/Sm gs', 'n', '/Sm<</SMask<</S/Luminosity/G 5>>>>')));
  });

  it('draws nothing and warns of nothing for a Normal, non-knockout group at ca 0 under a soft mask that is built', () => {
    const mask = form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 3 1 re f');
    const page = render(zeroGroup(GROUP, '/Sm gs', 'f', '/Sm<</SMask<</S/Luminosity/G 101 0 R>>>>', [mask]));
    expect(pixelsOf(page)).toStrictEqual(WHITE_ROW);
    expect(page.warnings).toStrictEqual([]);
  });
});

// A blue fill over the whole page through a luminosity mask whose group, with the group colour space `space`, paints grey 0.6 over columns 1 and 2 of a BBox that covers columns 0 to 3, on the backdrop colour `backdrop`.
const maskedBlue = (space: string, backdrop: string): Spec => ({
  content: '/Sm gs 0 0 1 rg 0 0 6 1 re f',
  resources: `/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R${backdrop}>>>>>>`,
  objects: [form(101, `/Group<</S/Transparency${space}>>`, '0.6 g 1 0 2 1 re f', '0 0 4 1')],
});

const IDENTITY_FUNCTION = '<</FunctionType 2/Domain[0 1]/N 1>>';

const unusableDetail =
  "the soft mask whose group is 101 0 R has a group colour space that a luminosity mask's group cannot use, so its group is read in DeviceGray, DeviceRGB and DeviceCMYK without calibration and its backdrop colour as one grey";

describe("the colour space of a luminosity mask's group", () => {
  // ISO 32000-1:2008, 11.6.5.2 and Table 147: the group colour space of a luminosity mask's group may be any device or CIE-based space, but not Lab, Pattern, Indexed, Separation or DeviceN, nor a name that is no colour space.
  // The group is read in DeviceGray, so that its backdrop BC 0.2 0.9 0.9 is the one grey 0.2, which is 51, wherever the group paints nothing and beyond its BBox, and the grey 0.6 it paints, 153, replaces it over columns 1 and 2. Read as a DeviceRGB colour the backdrop would have luminosity 176.
  it.each([
    ['an unknown name', '/Foo'],
    ['Indexed', '[/Indexed /DeviceRGB 1 <FF000000FF00>]'],
    ['Lab', '[/Lab <</WhitePoint[0.9505 1 1.089]>>]'],
    ['Pattern', '/Pattern'],
    ['Separation', `[/Separation /Spot /DeviceGray ${IDENTITY_FUNCTION}]`],
    ['DeviceN', `[/DeviceN [/A] /DeviceGray ${IDENTITY_FUNCTION}]`],
  ])('reads a group in %s as DeviceGray, its backdrop as one grey, and warns once', (_name, space) => {
    const page = render(maskedBlue(`/CS${space}`, '/BC[0.2 0.9 0.9]'));
    expect(pixelsOf(page)).toStrictEqual([blue(51), blue(153), blue(153), blue(51), blue(51), blue(51)]);
    expect(page.warnings).toStrictEqual([warned(unusableDetail)]);
  });

  it('warns once of an unusable group colour space however often the mask is set', () => {
    const spec = maskedBlue('/CS/Foo', '/BC[0.2 0.9 0.9]');
    const page = render({ ...spec, content: '/Sm gs 0 0 1 rg 0 0 3 1 re f /Sm gs 3 0 3 1 re f' });
    expect(pixelsOf(page)).toStrictEqual([blue(51), blue(153), blue(153), blue(51), blue(51), blue(51)]);
    expect(page.warnings).toStrictEqual([warned(unusableDetail)]);
  });

  it.each([
    ['DeviceGray', '/CS/DeviceGray', '/BC[0.2]', 51],
    // The backdrop 0.2 0.9 0.9 is the bytes (51, 230, 230), of luminosity ⌊(1,530 + 13,570 + 2,530 + 50) / 100⌋ = 176 (11.5.3, NOTE 3).
    ['DeviceRGB', '/CS/DeviceRGB', '/BC[0.2 0.9 0.9]', 176],
  ])('reads a group in %s with its own backdrop and warns of nothing', (_name, space, backdrop, mask) => {
    const page = render(maskedBlue(space, backdrop));
    expect(pixelsOf(page)).toStrictEqual([blue(mask), blue(153), blue(153), blue(mask), blue(mask), blue(mask)]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('keeps its own warning for a group with no group colour space, and reads its backdrop as one grey', () => {
    const page = render(maskedBlue('', '/BC[0.2 0.9 0.9]'));
    expect(pixelsOf(page)).toStrictEqual([blue(51), blue(153), blue(153), blue(51), blue(51), blue(51)]);
    expect(page.warnings).toStrictEqual([
      warned(
        'the soft mask whose group is 101 0 R has no group colour space, which a luminosity mask requires, so its group is read in DeviceGray, DeviceRGB and DeviceCMYK without calibration',
      ),
    ]);
  });
});
