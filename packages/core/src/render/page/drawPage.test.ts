import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Spec {
  readonly content?: string | ReadonlyArray<string>;
  readonly resources?: string;
  readonly entries?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  readonly box?: string;
}

// The page box is 10 by 6 points, so one point is one pixel, and a rectangle `x y w h re` with y 4 or 5 lies in the top rows: device row r covers the page's y from 5 - r to 6 - r.
const pageOf = ({ content, resources, entries = '', box: cropBox = '0 0 10 6' }: Spec): TestPage => {
  const box = `/CropBox[${cropBox}]${entries}`;
  if (content === undefined) {
    return resources === undefined ? { entries: box } : { resources, entries: box };
  }
  return resources === undefined ? { content, entries: box } : { content, resources, entries: box };
};

const render = (spec: Spec, options: RenderPageOptions = {}): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [pageOf(spec)], objects: spec.objects ?? [], catalog: spec.catalog ?? '' })), 0, { size: PPI_72, ...options });

type Ink = readonly [column: number, row: number, red: number, green: number, blue: number, alpha: number];

// Every pixel that is not opaque white, in reading order: the whole output of a page that is mostly paper.
const ink = (page: RenderedPage): Array<Ink> => {
  const found: Array<Ink> = [];
  for (let index = 0; index < page.width * page.height; index++) {
    const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(index * 4, index * 4 + 4);
    if (red !== 255 || green !== 255 || blue !== 255 || alpha !== 255) {
      found.push([index % page.width, Math.floor(index / page.width), red, green, blue, alpha]);
    }
  }
  return found;
};

// The pixels of a block of `width` by `height` pixels whose top left pixel is at (`column`, `row`), in reading order.
const block = (column: number, row: number, width: number, height: number, colour: readonly [number, number, number]): Array<Ink> =>
  Array.from({ length: width * height }, (_, index): Ink => [column + (index % width), row + Math.floor(index / width), colour[0], colour[1], colour[2], 255]);

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 6]${dictionary}`, content),
});

const GROUP = '/Group<</S/Transparency>>';
const KNOCKOUT = '/Group<</S/Transparency/K true>>';

const groupDetail = (reference: string): string =>
  `the transparency group ${reference} is drawn directly, the paints at the folded alpha, without the soft mask or knockout`;

const approximated = (count: number, text: string): Array<{ readonly kind: string; readonly detail: unknown }> => {
  const detail: unknown = expect.stringContaining(text);
  return Array.from({ length: count }, () => ({ kind: 'transparency-approximated', detail }));
};

describe('transparency groups', () => {
  it('composites a group drawn under ca 0.5 as a unit at its alpha, its paint at its own alpha inside, with no warning however often it is drawn', () => {
    // ISO 32000-1:2008, 11.4.8 and 11.6.4.4: the paint, whose own alpha is 0.3, is drawn into the group's transparent buffer at round(0.3 × 255) = 77 of 255, leaving red at alpha 77; the buffer is composited at round(0.5 × 255) = 128 of 255, a source alpha of 128 × 77 / 255 out of 255, 9,856 out of 65,025.
    // Over white the result is opaque, and green and blue are round(255 × (65,025 − 9,856) / 65,025) = round(216.35) = 216, where drawing the paint directly at 0.5 × 0.3 = 0.15, 38 of 255, would give 217.
    // The rectangle 1 4 2 2 is columns 1 and 2, rows 0 and 1, and the second Do is moved 4 right, to columns 5 and 6.
    const page = render({
      content: '/Half gs /Fm Do 1 0 0 1 4 0 cm /Fm Do',
      resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Half<</ca 0.5>>/Third<</ca 0.3>>>>',
      objects: [form(100, GROUP, '1 0 0 rg /Third gs 1 4 2 2 re f')],
    });
    expect(ink(page)).toStrictEqual(
      [...block(1, 0, 2, 2, [255, 216, 216]), ...block(5, 0, 2, 2, [255, 216, 216])].toSorted((a, b) => a[1] - b[1] || a[0] - b[0]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('warns once for a knockout group drawn at alpha 1, and draws its paints directly', () => {
    const page = render({
      content: '/Fm Do',
      resources: '/XObject<</Fm 100 0 R>>',
      objects: [form(100, KNOCKOUT, '1 0 0 rg 1 4 2 2 re f')],
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 0, 0]));
    expect(page.warnings).toStrictEqual(approximated(1, 'transparency group'));
  });

  it('names each transparency group by its reference', () => {
    const page = render({
      content: '/Fm Do /Fm2 Do /Fm Do',
      resources: '/XObject<</Fm 100 0 R/Fm2 101 0 R>>',
      objects: [form(100, KNOCKOUT, '1 0 0 rg 1 4 2 2 re f'), form(101, KNOCKOUT, '1 0 0 rg 5 4 2 2 re f')],
    });
    expect(page.warnings).toStrictEqual([
      { kind: 'transparency-approximated', detail: groupDetail('100 0 R') },
      { kind: 'transparency-approximated', detail: groupDetail('101 0 R') },
    ]);
  });

  it('draws a group of alpha 1, Normal blend, no soft mask and no knockout with no warning, its paints at their own alpha', () => {
    // The paint's ca 0.3 is round(0.3 × 255) = 77 of 255 (0.3 × 255 is 76.5): red over white gives green and blue 255 - 77 = 178.
    const page = render({
      content: '/Plain gs /Fm Do',
      resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Plain<</ca 1/CA 1/BM/Normal/SMask/None>>/Third<</ca 0.3>>>>',
      objects: [form(100, '/Group<</S/Transparency/I true/K false>>', '1 0 0 rg /Third gs 1 4 2 2 re f')],
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 178, 178]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a form that is not a transparency group at the alpha it is drawn under, with no warning', () => {
    // Without a Group entry the form's paints keep ca 0.5, 128 of 255: green and blue are 255 - 128 = 127.
    const page = render({
      content: '/Half gs /Fm Do',
      resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
      objects: [form(100, '', '1 0 0 rg 1 4 2 2 re f')],
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 127, 127]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a group an optional content group hides as nothing, with no warning, and draws it when optional content is ignored', () => {
    // The form's OC entry names an optional content group that the default configuration turns off (ISO 32000-1:2008, 8.11.3.3).
    const spec: Spec = {
      content: '/Half gs /Fm Do',
      resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
      objects: [form(100, `${GROUP}/OC 101 0 R`, '1 0 0 rg 1 4 2 2 re f'), { number: 101, body: '<</Type/OCG/Name(Off)>>' }],
      catalog: '/OCProperties<</OCGs[101 0 R]/D<</OFF[101 0 R]>>>>',
    };
    const hidden = render(spec);
    expect([ink(hidden), hidden.warnings]).toStrictEqual([[], []]);
    // The opaque red fill in the group composited at 0.5, 128 of 255, over white: green and blue are 255 - 128 = 127.
    const shown = render(spec, { optionalContent: 'ignore' });
    expect(ink(shown)).toStrictEqual(block(1, 0, 2, 2, [255, 127, 127]));
    expect(shown.warnings).toStrictEqual([]);
  });

  it('draws a group in hidden marked content as nothing, with no warning', () => {
    const page = render({
      content: '/OC /Off BDC /Half gs /Fm Do EMC',
      resources: '/XObject<</Fm 100 0 R>>/Properties<</Off 101 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
      objects: [form(100, GROUP, '1 0 0 rg 1 4 2 2 re f'), { number: 101, body: '<</Type/OCG/Name(Off)>>' }],
      catalog: '/OCProperties<</OCGs[101 0 R]/D<</OFF[101 0 R]>>>>',
    });
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });
});

describe('soft masks and blend modes', () => {
  const MASK_GROUP = form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0 1 0 rg 0 0 10 6 re f');

  it.each([
    // ISO 32000-1:2008, 11.6.5.2 and 11.5.3: the green the group paints has the luminosity ⌊(59 × 255 + 50) / 100⌋ = 150, so the red is drawn at 150 of 255 over white, green and blue 255 - 150 = 105.
    ['Luminosity', [255, 105, 105]],
    // The green is opaque, so the mask is 255 and the red is drawn whole.
    ['Alpha', [255, 0, 0]],
  ] as const)('draws the paint under a %s soft mask through the mask and does not draw the mask group', (subtype, colour) => {
    // The mask group paints green over the whole page; none of it may reach the page.
    const page = render({
      content: '/Sm gs 1 0 0 rg 1 4 2 2 re f',
      resources: `/ExtGState<</Sm<</SMask<</S/${subtype}/G 101 0 R>>>>>>`,
      objects: [MASK_GROUP],
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, colour));
    expect(page.warnings).toStrictEqual([]);
  });

  it('names the group of each soft mask it cannot apply, one warning for each group', () => {
    // Table 144: S is Luminosity or Alpha, so a mask of another S fails, and the paints under it are drawn unmasked.
    const page = render({
      content: '/Sm gs 1 0 0 rg 1 4 2 2 re f /Sm2 gs 5 4 2 2 re f /Sm gs 0 0 1 1 re f',
      resources: '/ExtGState<</Sm<</SMask<</S/Other/G 101 0 R>>>>/Sm2<</SMask<</S/Other/G 102 0 R>>>>>>',
      objects: [MASK_GROUP, form(102, '/Group<</S/Transparency/CS/DeviceGray>>', '0 1 0 rg 0 0 10 6 re f')],
    });
    expect(page.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask is not applied, and the paints under the mask whose group is 101 0 R are drawn unmasked',
        reason: 'soft-mask-subtype',
      },
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask is not applied, and the paints under the mask whose group is 102 0 R are drawn unmasked',
        reason: 'soft-mask-subtype',
      },
    ]);
    expect(ink(page)).toStrictEqual(
      [[0, 5, 255, 0, 0, 255], ...block(1, 0, 2, 2, [255, 0, 0]), ...block(5, 0, 2, 2, [255, 0, 0])].toSorted((a, b) => a[1] - b[1] || a[0] - b[0]),
    );
  });

  it('warns once for the soft masks with no group of each content stream, naming the stream', () => {
    const page = render({
      content: '/Sm gs 1 0 0 rg 1 4 2 2 re f 5 4 2 2 re f /Fm Do',
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity>>>>>>/XObject<</Fm 100 0 R>>',
      objects: [form(100, '', '0 0 1 1 re f 2 0 1 1 re f')],
    });
    expect(page.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail: "a soft mask with no group is not applied in the page's content, and the paints under it are drawn unmasked",
      },
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask with no group is not applied in form /Fm (100 0 R), and the paints under it are drawn unmasked',
      },
    ]);
  });

  it('draws nothing and warns of nothing for a soft mask no paint uses, since its group never paints the page', () => {
    // ISO 32000-1:2008, 11.6.5.2: the group makes the mask, so discarding it approximates nothing until a paint is drawn unmasked.
    const page = render({ content: '/Sm gs', resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>', objects: [MASK_GROUP] });
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });

  it('draws with no warning under a gs whose SMask is None', () => {
    const page = render({
      content: '/None gs 1 0 0 rg 1 4 2 2 re f',
      resources: '/ExtGState<</None<</SMask/None>>>>',
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 0, 0]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('composites a transparency group drawn under a soft mask through the mask, with no warning', () => {
    // The group at alpha 1 is composited as a unit through the mask of luminosity 150, as its one paint would be: green and blue 255 - 150 = 105.
    const page = render({
      content: '/Sm gs /Fm Do',
      resources: '/XObject<</Fm 102 0 R>>/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      objects: [MASK_GROUP, form(102, GROUP, '1 0 0 rg 1 4 2 2 re f')],
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 105, 105]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a soft mask set in a form an optional content group hides as nothing, with no warning', () => {
    const page = render({
      content: '/Fm Do',
      resources: '/XObject<</Fm 102 0 R>>/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R>>>>>>',
      objects: [MASK_GROUP, form(102, '/OC 103 0 R', '/Sm gs 1 0 0 rg 1 4 2 2 re f'), { number: 103, body: '<</Type/OCG/Name(Off)>>' }],
      catalog: '/OCProperties<</OCGs[103 0 R]/D<</OFF[103 0 R]>>>>',
    });
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });

  it('blends Multiply with the backdrop at the paint alpha, with no warning', () => {
    // ISO 32000-1:2008, 11.3.6: over green, red at ca 0.3 (77 of 255) under Multiply is 0.7 × green + 0.3 × (green × red), and green × red is black: (0, 178, 0), where Normal gives (77, 178, 0).
    const page = render({
      content: '0 1 0 rg 1 4 2 2 re f /Mul gs 1 0 0 rg 1 4 2 2 re f',
      resources: '/ExtGState<</Mul<</BM/Multiply/ca 0.3>>>>',
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [0, 178, 0]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('blends each paint with the page group, not the paper, with no warning', () => {
    // ISO 32000-1:2008, 11.4.7: the page group is isolated and composited onto the paper afterwards, so red under Multiply or Screen where nothing was painted before it has no backdrop to blend with and is red, where blending with the white paper would make Screen white. Over green, Screen gives yellow and Multiply black.
    const page = render({
      content: '0 1 0 rg 1 4 1 1 re f 5 4 1 1 re f /Mul gs 1 0 0 rg 1 5 1 1 re f 1 4 1 1 re f 3 5 1 1 re f /Scr gs 5 5 1 1 re f 5 4 1 1 re f',
      resources: '/ExtGState<</Mul<</BM/Multiply>>/Scr<</BM/Screen>>>>',
    });
    expect(ink(page)).toStrictEqual([
      ...block(1, 0, 1, 1, [255, 0, 0]),
      ...block(3, 0, 1, 1, [255, 0, 0]),
      ...block(5, 0, 1, 1, [255, 0, 0]),
      ...block(1, 1, 1, 1, [0, 0, 0]),
      ...block(5, 1, 1, 1, [255, 255, 0]),
    ]);
    expect(page.warnings).toStrictEqual([]);
  });

  it.each(['Normal', 'Compatible'])('draws the blend mode %s with no warning', mode => {
    // ISO 32000-1:2008, 11.3.5: Compatible is treated as Normal.
    const page = render({
      content: '/Mode gs 1 0 0 rg 1 4 2 2 re f',
      resources: `/ExtGState<</Mode<</BM/${mode}>>>>`,
    });
    expect(ink(page)).toStrictEqual(block(1, 0, 2, 2, [255, 0, 0]));
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('annotations', () => {
  // Five annotations a point wide in columns 0, 2, 4, 6 and 8 of row 0, each with a normal appearance of one colour.
  // Flags (ISO 32000-1:2008, 12.5.3, Table 165): bit 2 Hidden is 2, bit 3 Print is 4 and bit 6 NoView is 32.
  const annotations = [
    // Red, no F entry: displayed, not printed.
    { colour: '1 0 0', flags: '' },
    // Green, Print: displayed and printed.
    { colour: '0 1 0', flags: '/F 4' },
    // Blue, Print and NoView: printed, not displayed.
    { colour: '0 0 1', flags: '/F 36' },
    // Yellow, Print and Hidden: neither displayed nor printed.
    { colour: '1 1 0', flags: '/F 6' },
    // Magenta, NoView only: neither displayed nor printed.
    { colour: '1 0 1', flags: '/F 32' },
  ] as const;
  const objects: Array<TestObject> = annotations.flatMap(({ colour, flags }, index) => [
    { number: 110 + index, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', `${colour} rg 0 0 1 1 re f`) },
    {
      number: 120 + index,
      body: `<</Type/Annot/Subtype/Square/Rect[${String(2 * index)} 5 ${String(2 * index + 1)} 6]${flags}/AP<</N ${String(110 + index)} 0 R>>>>`,
    },
  ]);
  const entries = '/Annots[120 0 R 121 0 R 122 0 R 123 0 R 124 0 R]';

  it('draws the normal appearance of each annotation that is neither Hidden nor NoView in view mode, which is the default', () => {
    const expected: Array<Ink> = [
      [0, 0, 255, 0, 0, 255],
      [2, 0, 0, 255, 0, 255],
    ];
    expect(ink(render({ entries, objects }, { annotations: 'view' }))).toStrictEqual(expected);
    const page = render({ entries, objects });
    expect(ink(page)).toStrictEqual(expected);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws only the annotations with the Print flag and without the Hidden flag in printable mode', () => {
    expect(ink(render({ entries, objects }, { annotations: 'printable' }))).toStrictEqual([
      [2, 0, 0, 255, 0, 255],
      [4, 0, 0, 0, 255, 255],
    ]);
  });

  it('draws no annotation in none mode', () => {
    const page = render({ entries, objects }, { annotations: 'none' });
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });

  it('draws the appearance a state dictionary and the AS entry select, over the page content', () => {
    // The page is black; the annotation's On appearance is red and its Off appearance green, and AS names On.
    const page = render({
      content: '0 g 0 0 10 6 re f',
      entries: '/Annots[120 0 R]',
      objects: [
        { number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '1 0 0 rg 0 0 1 1 re f') },
        { number: 111, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 1 0 rg 0 0 1 1 re f') },
        { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[3 5 4 6]/AP<</N<</On 110 0 R/Off 111 0 R>>>>/AS/On>>' },
      ],
    });
    const black = block(0, 0, 10, 6, [0, 0, 0]);
    black[3] = [3, 0, 255, 0, 0, 255];
    expect(ink(page)).toStrictEqual(black);
  });
});

describe('optional content', () => {
  // Four paints in row 0: red in a group that is off at column 0, green in one that is on at column 2, and blue and yellow in forms whose own OC entries name the off and the on group at columns 4 and 6.
  const objects: Array<TestObject> = [
    { number: 100, body: '<</Type/OCG/Name(Off)>>' },
    { number: 101, body: '<</Type/OCG/Name(On)>>' },
    form(102, '/OC 100 0 R', '0 0 1 rg 4 5 1 1 re f'),
    form(103, '/OC 101 0 R', '1 1 0 rg 6 5 1 1 re f'),
  ];
  const content = '/OC /Off BDC 1 0 0 rg 0 5 1 1 re f EMC /OC /On BDC 0 1 0 rg 2 5 1 1 re f EMC /Fo Do /Fn Do';
  const resources = '/Properties<</Off 100 0 R/On 101 0 R>>/XObject<</Fo 102 0 R/Fn 103 0 R>>';
  const RED: Ink = [0, 0, 255, 0, 0, 255];
  const GREEN: Ink = [2, 0, 0, 255, 0, 255];
  const BLUE: Ink = [4, 0, 0, 0, 255, 255];
  const YELLOW: Ink = [6, 0, 255, 255, 0, 255];

  it('draws only the content of groups the default configuration leaves on, under the default option', () => {
    const catalog = '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</OFF[100 0 R]>>>>';
    const page = render({ content, resources, objects, catalog }, { optionalContent: 'default' });
    expect(ink(page)).toStrictEqual([GREEN, YELLOW]);
    expect(page.warnings).toStrictEqual([]);
    expect(ink(render({ content, resources, objects, catalog }))).toStrictEqual([GREEN, YELLOW]);
  });

  it('draws the content of every group when optional content is ignored', () => {
    const catalog = '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</OFF[100 0 R]>>>>';
    const page = render({ content, resources, objects, catalog }, { optionalContent: 'ignore' });
    expect(ink(page)).toStrictEqual([RED, GREEN, BLUE, YELLOW]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads a group that the base state turns off and the ON array does not list as off', () => {
    // ISO 32000-1:2008, 8.11.4.3, Table 101: with BaseState OFF every group is off except those in ON.
    const catalog = '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</BaseState/OFF/ON[101 0 R]>>>>';
    expect(ink(render({ content, resources, objects, catalog }))).toStrictEqual([GREEN, YELLOW]);
    expect(ink(render({ content, resources, objects, catalog }, { optionalContent: 'ignore' }))).toStrictEqual([RED, GREEN, BLUE, YELLOW]);
  });

  it('draws everything under the default option when the document has no optional content', () => {
    expect(ink(render({ content, resources, objects }))).toStrictEqual([RED, GREEN, BLUE, YELLOW]);
  });

  it('applies the own PrintState of each group over the default configuration when asked to print', () => {
    // ISO 32000-1:2008, Table 102: the off group prints ON and the on group prints OFF; a third group, on with PrintState ON, paints cyan at column 8 in both modes.
    const printed: Array<TestObject> = [
      { number: 100, body: '<</Type/OCG/Name(Off)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 101, body: '<</Type/OCG/Name(On)/Usage<</Print<</PrintState/OFF>>>>>>' },
      ...objects.slice(2),
      { number: 104, body: '<</Type/OCG/Name(Kept)/Usage<</Print<</PrintState/ON>>>>>>' },
    ];
    const spec = {
      content: `${content} /OC /Kept BDC 0 1 1 rg 8 5 1 1 re f EMC`,
      resources: '/Properties<</Off 100 0 R/On 101 0 R/Kept 104 0 R>>/XObject<</Fo 102 0 R/Fn 103 0 R>>',
      objects: printed,
      catalog: '/OCProperties<</OCGs[100 0 R 101 0 R 104 0 R]/D<</OFF[100 0 R]>>>>',
    };
    const CYAN: Ink = [8, 0, 0, 255, 255, 255];
    const page = render(spec, { optionalContent: 'print' });
    expect([ink(render(spec)), ink(page)]).toStrictEqual([
      [GREEN, YELLOW, CYAN],
      [RED, BLUE, CYAN],
    ]);
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('content that cannot be read', () => {
  const RED = '1 0 0 rg 0 5 1 1 re f';
  const BLUE = '0 0 1 rg 4 5 1 1 re f';
  const GREEN = '0 1 0 rg 2 5 1 1 re f';

  it.each([
    ['a stream whose data does not decode', streamBody('/Filter/FlateDecode', 'not flate data'), { reason: 'stream-data' }],
    ['a stream with a filter the library does not decode', streamBody('/Filter/JPXDecode', BLUE), { reason: 'stream-filter' }],
    ['an object that is not a stream', '<</Length 0>>', {}],
  ])('leaves out %s, warns of it by its place in Contents with the reason of the error behind it, and draws the streams around it', (_name, broken, reason) => {
    // The second of three content streams is unreadable, so its blue is not drawn and the third stream's green is.
    const page = render({
      entries: '/Contents[100 0 R 101 0 R 102 0 R]',
      objects: [
        { number: 100, body: streamBody('', RED) },
        { number: 101, body: broken },
        { number: 102, body: streamBody('', GREEN) },
      ],
    });
    expect(ink(page)).toStrictEqual([
      [0, 0, 255, 0, 0, 255],
      [2, 0, 0, 255, 0, 255],
    ]);
    const detail: unknown = expect.stringContaining('content stream 1');
    expect(page.warnings).toStrictEqual([{ kind: 'content-unreadable', detail, ...reason }]);
  });

  it('draws what precedes a token that cannot be read in a content stream, and nothing after it', () => {
    // A dictionary key must be a name (ISO 32000-1:2008, 7.3.7), so the content ends at the bad dictionary and the green after it is not drawn.
    const page = render({ content: `${RED} ${BLUE} << /A <</B <</C ${GREEN}` });
    expect(ink(page)).toStrictEqual([
      [0, 0, 255, 0, 0, 255],
      [4, 0, 0, 0, 255, 255],
    ]);
    const detail: unknown = expect.stringContaining('cannot be read');
    expect(page.warnings).toStrictEqual([{ kind: 'content-unreadable', detail }]);
  });

  it('ends only a form whose content cannot be read, and draws the page content after it', () => {
    const page = render({
      content: `/Fm Do ${GREEN}`,
      resources: '/XObject<</Fm 100 0 R>>',
      objects: [form(100, '', `${BLUE} << /A <</B <</C ${RED}`)],
    });
    expect(ink(page)).toStrictEqual([
      [2, 0, 0, 255, 0, 255],
      [4, 0, 0, 0, 255, 255],
    ]);
    const detail: unknown = expect.stringContaining('cannot be read');
    expect(page.warnings).toStrictEqual([{ kind: 'content-unreadable', detail }]);
  });
});

describe('a clip that cannot be built', () => {
  it('skips every later paint under the failed clip, under a clip inside it and back under it, with one warning, and draws the rest', () => {
    // On a 20 by 12 page, building the triangle's mask of 20 by 12 = 240 bytes holds its flat path, 512 bytes, the mask and the accumulate scan's 8 bytes a cell, 1,920: 2,672, past the 2,000 maxRenderBytes allows, so each paint under it is skipped.
    // The green 2 by 2 fill holds at most 1,288 bytes, its mapped and flat records while it is flattened, so it is drawn: columns 18 and 19 of rows 0 and 1.
    const page = render(
      {
        content: 'q 0 0 m 20 0 l 0 12 l h W n 1 0 0 rg 0 0 20 12 re f q 0 0 10 6 re W n 0 0 20 12 re f Q 0 0 20 12 re f Q 0 1 0 rg 18 10 2 2 re f',
        box: '0 0 20 12',
      },
      { maxRenderBytes: 2000 },
    );
    const detail: unknown = expect.stringContaining('is not drawn');
    expect(ink(page)).toStrictEqual(block(18, 0, 2, 2, [0, 255, 0]));
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' }]);
  });
});

const warnedOf = (page: RenderedPage): Array<{ readonly kind: string; readonly detail: string }> => page.warnings.map(({ kind, detail }) => ({ kind, detail }));
const containing = (kind: string, text: string) => {
  const detail: unknown = expect.stringContaining(text);
  return { kind, detail };
};

describe('content the interpreter leaves out', () => {
  const RED = '1 0 0 rg 0 5 1 1 re f';
  const GREEN = '0 1 0 rg 2 5 1 1 re f';
  const AROUND: ReadonlyArray<Ink> = [
    [0, 0, 255, 0, 0, 255],
    [2, 0, 0, 255, 0, 255],
  ];
  it.each([
    ['a Do naming no XObject', `${RED} /Missing Do ${GREEN}`, 'the XObject resource Missing is not defined'],
    ['a Do naming an object that is not a stream', `${RED} /Odd Do ${GREEN}`, 'the XObject resource Odd is not a stream'],
    ['an sh naming no shading', `${RED} /Missing sh ${GREEN}`, 'the Shading resource Missing is not defined'],
    ['a gs naming no ExtGState', `${RED} /Missing gs ${GREEN}`, 'the ExtGState resource Missing is not defined'],
    ['a text-showing operator with no font set', `${RED} BT (A) Tj ET ${GREEN}`, 'no font is set'],
  ])('warns of %s with content-unreadable, and draws the rest', (_name, content, text) => {
    const page = render({ content, resources: '/XObject<</Odd 100 0 R>>', objects: [{ number: 100, body: '<</Length 0>>' }] });
    expect([ink(page), warnedOf(page)]).toStrictEqual([AROUND, [containing('content-unreadable', text)]]);
  });

  it('warns of a form that draws itself with content-unreadable, once, and draws what is not recursive', () => {
    const page = render({
      content: `/Fm Do ${GREEN}`,
      resources: '/XObject<</Fm 100 0 R>>',
      objects: [form(100, '/Resources<</XObject<</Fm 100 0 R>>>>', `${RED} /Fm Do`)],
    });
    expect([ink(page), warnedOf(page)]).toStrictEqual([AROUND, [containing('content-unreadable', 'is already being drawn')]]);
  });

  it('warns of a font that cannot be read with font-not-drawn, naming its key, and then of the text that has no font', () => {
    // The Encoding object of font 100 is not a dictionary that parses, so the font cannot be read and the font operator sets none.
    const page = render({
      content: `${RED} BT /F1 10 Tf (A) Tj ET ${GREEN}`,
      resources: '/Font<</F1 100 0 R>>',
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Helvetica/Encoding 101 0 R>>' },
        { number: 101, body: '<<<<' },
      ],
    });
    expect([ink(page), warnedOf(page)]).toStrictEqual([
      AROUND,
      [containing('font-not-drawn', 'font 100.0:'), containing('content-unreadable', 'no font is set')],
    ]);
  });

  it('warns of a Type 0 font whose predefined Encoding CMap is not available with font-not-drawn', () => {
    const page = render({
      content: `${RED} BT /F1 10 Tf <82a0> Tj ET ${GREEN}`,
      resources: '/Font<</F1 100 0 R>>',
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/90ms-RKSJ-H/DescendantFonts[101 0 R]>>' },
        { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/DW 1000>>' },
      ],
    });
    expect([ink(page), warnedOf(page)]).toStrictEqual([AROUND, [containing('font-not-drawn', 'the predefined CMap 90ms-RKSJ-H is not available')]]);
  });

  // ISO 32000-1:2008, 9.3.6 combines the glyph outlines a text object accumulated, "if any", and these are not known.
  it('leaves the clip as it was after a text object in render mode 7 whose string cannot be read, with font-not-drawn', () => {
    const page = render({
      content: `BT /F1 10 Tf 7 Tr <82a0> Tj ET ${RED} ${GREEN}`,
      resources: '/Font<</F1 100 0 R>>',
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/90ms-RKSJ-H/DescendantFonts[101 0 R]>>' },
        { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/DW 1000>>' },
      ],
    });
    expect([ink(page), warnedOf(page)]).toStrictEqual([AROUND, [containing('font-not-drawn', 'the predefined CMap 90ms-RKSJ-H is not available')]]);
  });

  it('says nothing of an operator it does not know or of marked content left open, which leave nothing out', () => {
    const page = render({ content: `${RED} unknownOperator EMC /Tag BMC ${GREEN}` });
    expect([ink(page), page.warnings]).toStrictEqual([AROUND, []]);
  });
});
