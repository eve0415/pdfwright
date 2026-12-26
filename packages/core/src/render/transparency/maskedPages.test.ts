import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { imageObject } from '../../testing/imagePage.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

type Pixel = ReadonlyArray<number>;

interface Spec {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  readonly entries?: string;
  readonly box?: string;
}

// The page is 6 by 1 points on white paper unless it says otherwise, rendered at 72 pixels per inch, so that one point is one pixel and `x 0 w 1 re` covers the columns x to x + w - 1.
const render = ({ content, resources = '', objects = [], catalog = '', entries = '', box = '0 0 6 1' }: Spec): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, resources, entries: `/CropBox[${box}]${entries}` }], objects, catalog })), 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
  });

// The processed bytes one render of the page charges.
const charged = ({ content, resources = '', objects = [], catalog = '', entries = '', box = '0 0 6 1' }: Spec): number => {
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources, entries: `/CropBox[${box}]${entries}` }], objects, catalog }));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
  return budget.processedBytes.spent;
};

// Every pixel of the page as its red, green, blue and alpha, in reading order.
const pixelsOf = (page: RenderedPage): Array<Pixel> =>
  Array.from({ length: page.width * page.height }, (_, index) => Array.from(page.rgba.subarray(index * 4, index * 4 + 4)));

const form = (number: number, dictionary: string, content: string, box = '0 0 6 1'): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

// The Group entry of a luminosity soft mask's group in the colour space `space`.
const inSpace = (space: string): string => `/Group<</S/Transparency/CS${space}>>`;

const WHITE: Pixel = [255, 255, 255, 255];
const RED: Pixel = [255, 0, 0, 255];
const BLUE: Pixel = [0, 0, 255, 255];

// Opaque red drawn at coverage c over white is (255, 255 − c, 255 − c): 11.3.6 source-over keeps 255 − c of the white.
const red = (coverage: number): Pixel => [255, 255 - coverage, 255 - coverage, 255];

const RED_FILL = '1 0 0 rg 0 0 6 1 re f';

const warned = (detail: string) => ({ kind: 'transparency-approximated', detail });

// The warning of a soft mask that fails, told from another by its group and from its cause by its reason, and not by the rest of its sentence.
const maskFailed = (reference: string, reason: string) => {
  const detail: unknown = expect.stringContaining(`the mask whose group is ${reference} `);
  return { kind: 'transparency-approximated', detail, reason };
};

// The warnings of a paint, or of the soft mask set after it, that a clip failing with max-render-bytes loses.
const paintLost = (paint: number) => {
  const detail: unknown = expect.stringMatching(new RegExp(`^paint ${String(paint)} is not drawn`));
  return { kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' };
};
const maskLost = (event: number) => {
  const detail: unknown = expect.stringMatching(new RegExp(`^soft mask ${String(event)} is not built`));
  return { kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' };
};

// The luminosity mask most tests draw through: its DeviceGray group fills 0.6 (153) over columns 0 to 2 and 0.2 (51) over column 3 on a black backdrop, so the mask is 153, 153, 153, 51, 0 and 0 (11.5.3: the luminosity of grey g is g).
const PAINT_MASK = form(101, inSpace('/DeviceGray'), '0.6 g 0 0 3 1 re f 0.2 g 3 0 1 1 re f');
const SM = '/Sm<</SMask<</S/Luminosity/G 101 0 R>>>>';
// An opaque paint's coverage of 255 times the mask m is ⌊(255 × m + 127) / 255⌋ = m.
const MASKED_RED: ReadonlyArray<Pixel> = [red(153), red(153), red(153), red(51), WHITE, WHITE];

// Draws `content` after `/Sm gs`, with more ExtGState entries `states`, more resources and objects.
const masked = (
  content: string,
  { states = '', resources = '', objects = [] }: { states?: string; resources?: string; objects?: ReadonlyArray<TestObject> } = {},
) => render({ content: `/Sm gs ${content}`, resources: `/ExtGState<<${SM}${states}>>${resources}`, objects: [PAINT_MASK, ...objects] });

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// A TrueType font whose glyph for A is the unit square with an advance of one em, as objects 110 to 112.
const squareFont = (): Array<TestObject> => {
  const program = syntheticTrueType({
    name: 'Test',
    glyphs: [{ advance: 500 }, { advance: 1000, box: [0, 0, 1000, 1000] }],
    characters: [[0x41, 1]],
    unitsPerEm: 1000,
  });
  return [
    {
      number: 110,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/TrueTest/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[1000]/FontDescriptor 111 0 R>>',
    },
    { number: 111, body: '<</Type/FontDescriptor/FontName/TrueTest/Flags 32/Ascent 800/Descent -200/FontFile2 112 0 R>>' },
    { number: 112, body: streamBody('/Filter/ASCIIHexDecode', hex(program)) },
  ];
};

describe('luminosity masks of device groups', () => {
  // ISO 32000-1:2008, 11.5.3: a device group is read without calibration, grey g as (g, g, g), RGB as written and CMYK as ((1 − C)(1 − K), (1 − M)(1 − K), (1 − Y)(1 − K)), and the mask is the luminosity ⌊(30 R + 59 G + 11 B + 50) / 100⌋ of the result (NOTE 3).
  // Each group paints columns 1 to 3 of a BBox over columns 0 to 4. Columns 0 and 4 show the backdrop, black when BC is absent (8.6.8, Table 74: 0 0 0 1 in DeviceCMYK), and column 5, outside the BBox, the transfer function of that black's luminosity, 0 (11.6.5.2).
  it.each([
    // Grey 0.6 is 153.
    ['DeviceGray', '0.6 g', 153],
    // 0.2 0.6 0.8 is (51, 153, 204), of luminosity ⌊(1,530 + 9,027 + 2,244 + 50) / 100⌋ = 128.
    ['DeviceRGB', '0.2 0.6 0.8 rg', 128],
    // 0.1 0.3 0.5 0.2 is (0.72, 0.56, 0.4), the bytes (184, 143, 102), of luminosity ⌊(5,520 + 8,437 + 1,122 + 50) / 100⌋ = 151.
    ['DeviceCMYK', '0.1 0.3 0.5 0.2 k', 151],
  ] as const)('masks a red fill by the luminosity of a %s group, black around it', (space, colour, mask) => {
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: `/ExtGState<<${SM}>>`,
      objects: [form(101, inSpace(`/${space}`), `${colour} 1 0 3 1 re f`, '0 0 5 1')],
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, red(mask), red(mask), red(mask), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads BC 0.7 of a DeviceGray group as the backdrop inside the BBox and its luminosity outside it', () => {
    // Grey 0.7 is round(178.5) = 179, so the mask is 179 where the group paints nothing and beyond the BBox over columns 0 to 3, and 153 where the group fills 0.6 over columns 1 and 2.
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0.7]>>>>>>',
      objects: [form(101, inSpace('/DeviceGray'), '0.6 g 1 0 2 1 re f', '0 0 4 1')],
    });
    expect(pixelsOf(page)).toStrictEqual([red(179), red(153), red(153), red(179), red(179), red(179)]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads BC 0 0 0 0 of a DeviceCMYK group as white, which masks nothing', () => {
    // Around the 151 the group paints over columns 1 to 3, CMYK 0 0 0 0 is white, of luminosity 255, where the default 0 0 0 1 would be black.
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: '/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/BC[0 0 0 0]>>>>>>',
      objects: [form(101, inSpace('/DeviceCMYK'), '0.1 0.3 0.5 0.2 k 1 0 3 1 re f', '0 0 5 1')],
    });
    expect(pixelsOf(page)).toStrictEqual([RED, red(151), red(151), red(151), RED, RED]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads a group with no CS without calibration, with one warning, the paints under it drawn through the mask', () => {
    // Table 144 requires CS for a luminosity mask. Without one, the CMYK the group paints is read as in a DeviceCMYK group, 151, rather than through the page's CMYK profile; the mask is set twice and warned of once.
    const page = render({
      content: `/Sm gs 1 0 0 rg 0 0 3 1 re f /Sm gs 3 0 3 1 re f`,
      resources: `/ExtGState<<${SM}>>`,
      objects: [form(101, '/Group<</S/Transparency>>', '0.1 0.3 0.5 0.2 k 1 0 3 1 re f', '0 0 5 1')],
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, red(151), red(151), red(151), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([
      warned(
        'the soft mask whose group is 101 0 R has no group colour space, which a luminosity mask requires, so its group is read in DeviceGray, DeviceRGB and DeviceCMYK without calibration',
      ),
    ]);
  });
});

// The luminosity of a pixel, ⌊(30 R + 59 G + 11 B + 50) / 100⌋ (ISO 32000-1:2008, 11.5.3, NOTE 3).
const luminosity = ([r = 0, g = 0, b = 0]: Pixel): number => Math.floor((30 * r + 59 * g + 11 * b + 50) / 100);

describe('luminosity masks of calibrated groups', () => {
  // ISO 32000-1:2008, 11.5.3: the luminosity of a calibrated group's colour is its CIE 1931 Y, which is taken as the luminosity of the sRGB the page converts the colour to. The colour is drawn opaque on a page of its own first, and the mask expected is the luminosity of that pixel.
  it.each([
    ['CalRGB', '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 2.2 2.4]/Matrix[0.4124 0.2126 0.0193 0.3576 0.7152 0.1192 0.1805 0.0722 0.9505]>>]', []],
    ['ICCBased', '[/ICCBased 120 0 R]', [{ number: 120, body: streamBody('/N 3', latin1Text(displayP3Bytes)) }]],
  ] as const)('masks a red fill by the luminosity of the page sRGB of a %s colour', (_, space, objects) => {
    // The group also fills DeviceCMYK over column 4, which a calibrated group converts as the page does too, through the page's CMYK profile.
    const colour = '/C cs 0.2 0.6 0.8 sc';
    const cmyk = '0.1 0.3 0.5 0.2 k';
    const alone = render({ content: `${colour} 0 0 3 1 re f ${cmyk} 3 0 3 1 re f`, resources: `/ColorSpace<</C${space}>>`, objects });
    const [mask = 0, , , device = 0] = pixelsOf(alone).map(pixel => luminosity(pixel));
    // Neither is the luminosity read without calibration, 128 for RGB 0.2 0.6 0.8 and 151 for the CMYK, so these masks are not the device mode's.
    expect(mask).not.toBe(128);
    expect(device).not.toBe(151);
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: `/ExtGState<<${SM}>>`,
      objects: [
        ...objects,
        form(101, `/Group<</S/Transparency/CS${space}>>/Resources<</ColorSpace<</C${space}>>>>`, `${colour} 1 0 3 1 re f ${cmyk} 4 0 1 1 re f`, '0 0 5 1'),
      ],
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, red(mask), red(mask), red(mask), red(device), WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  // ISO 32000-1:2008, 8.6.5.6: the page's DefaultGray, here a CalGray space, replaces the DeviceGray the group names as its colour space, since the group has no Resources and is drawn against the page's (7.8.3); so the group is calibrated, and its DeviceCMYK fill converts as the page converts it.
  it("reads a group with no Resources in the page's DefaultGray, its DeviceCMYK converted as the page converts it", () => {
    const cmyk = '0.5 0 0 0.3 k';
    const [mask = 0] = pixelsOf(render({ content: `${cmyk} 0 0 6 1 re f` })).map(pixel => luminosity(pixel));
    // The luminosity read without calibration, which a group in DeviceGray would give, is 152.
    expect(mask).not.toBe(152);
    const page = render({
      content: '/Sm gs 0 0 1 rg 0 0 6 1 re f',
      resources: `/ColorSpace<</DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]>>/ExtGState<<${SM}>>`,
      objects: [form(101, inSpace('/DeviceGray'), `${cmyk} 0 0 6 1 re f`)],
    });
    // Opaque blue drawn at coverage m over white is (255 − m, 255 − m, 255).
    expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 6 }, () => [255 - mask, 255 - mask, 255, 255]));
    expect(page.warnings).toStrictEqual([]);
  });
});

// A red fill under a luminosity mask whose TR is `transfer`: its DeviceGray group fills 0.6 (153) over columns 1 to 3 of a BBox over columns 0 to 4 on black.
const drawn = (transfer: string, objects: ReadonlyArray<TestObject> = []): RenderedPage =>
  render({
    content: `/Sm gs ${RED_FILL}`,
    resources: `/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R/TR ${transfer}>>>>>>`,
    objects: [form(101, inSpace('/DeviceGray'), '0.6 g 1 0 3 1 re f', '0 0 5 1'), ...objects],
  });

describe('transfer functions', () => {
  // ISO 32000-1:2008, 11.6.5.2: TR maps each mask value k / 255. The group fills 0.6 (153) over columns 1 to 3 of a BBox over columns 0 to 4 on black (0), which also gives the value outside the BBox.
  it.each([
    // 0.2 + 0.7 x² is 0.452 at 0.6, 115.26 and so 115, and 0.2 at 0, 51.
    ['an exponential function of N 2', '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.9]/N 2>>', [], 115, 51],
    // Samples 0, 200 and 255 at 0, 0.5 and 1: 0.6 is a fifth of the way from 200 to 255, 211, and 0 gives 0.
    [
      'a sampled function',
      '130 0 R',
      [{ number: 130, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/BitsPerSample 8/Filter/ASCIIHexDecode', '00C8FF>') }],
      211,
      0,
    ],
    // (1 − x) × 0.4 is 0.16 at 0.6, 40.8 and so 41, and 0.4 at 0, 102.
    ['a calculator function', '130 0 R', [{ number: 130, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub 0.4 mul }') }], 41, 102],
    ['the name Identity', '/Identity', [], 153, 0],
    ['the name Default', '/Default', [], 153, 0],
  ] as const)('maps the mask through %s', (_, transfer, objects, inside, around) => {
    const page = drawn(transfer, objects);
    expect(pixelsOf(page)).toStrictEqual([red(around), red(inside), red(inside), red(inside), red(around), red(around)]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads a TR name other than Identity and Default as the identity, with a warning', () => {
    const page = drawn('/Other');
    expect(pixelsOf(page)).toStrictEqual([WHITE, red(153), red(153), red(153), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([
      warned('the soft mask whose group is 101 0 R reads its transfer function, a name other than Identity and Default, as the identity'),
    ]);
  });
});

describe('alpha masks', () => {
  it('maps the group alpha through an inverting TR, the page outside the BBox showing through TR(0)', () => {
    // ISO 32000-1:2008, 11.6.5.2: the group fills blue at ca 0.6 (153) over columns 1 and 2 of a BBox over columns 0 to 3, and its alpha is 0 elsewhere. TR 1 − x maps 153 to 102 and 0 to 255, and the value outside the BBox is TR(0) = 255.
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: '/ExtGState<</Sm<</SMask<</S/Alpha/G 101 0 R/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>>>',
      objects: [form(101, '/Group<</S/Transparency>>/Resources<</ExtGState<</A<</ca 0.6>>>>>>', '/A gs 0 0 1 rg 1 0 2 1 re f', '0 0 4 1')],
    });
    expect(pixelsOf(page)).toStrictEqual([RED, red(102), red(102), RED, RED, RED]);
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('the paints a mask applies to', () => {
  it('masks a fill', () => {
    const page = masked(RED_FILL);
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks a stroke', () => {
    // A 6 wide stroke along the page's middle covers every pixel.
    const page = masked('1 0 0 RG 6 w 0 0.5 m 6 0.5 l S');
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks the fill and the stroke of B as one object', () => {
    // ISO 32000-1:2008, 11.7.4.4 and 11.6.4.3: B fills red and strokes blue at CA 0.3 (77) as one object through the mask. The rectangle spans x 1 to 4, and its 1 wide stroke covers half of each of columns 0, 1, 3 and 4, a coverage fs of round(127.5) = 128.
    // With fillPart = (255 − fs) × 255 × fill coverage, strokePart = fs × 77 × 255 and the mask m, the weights out of 255² × 65,025 are 255 m fillPart for red, 255 m strokePart for blue and 255 × (255² × 65,025 − m (fillPart + strokePart)) for the white, and the result their mean, rounded half up.
    // Column 0, the stroke alone at m 153: strokePart 128 × 77 × 255 = 2,513,280, the blue weight 255 × 153 × 2,513,280 = 98,055,619,200 and the white 255 × (4,228,250,625 − 153 × 2,513,280) = 980,148,290,175, so red and green 255 × 980,148,290,175 / 1,078,203,909,375 = 231.8, (232, 232, 255).
    // Column 1, the stroke over the fill at m 153: fillPart 127 × 65,025 = 8,258,175, so the red weight is 255 × 153 × 8,258,175 = 322,192,697,625, the blue weight 98,055,619,200 and the white 255 × (4,228,250,625 − 153 × 10,771,455) = 657,955,592,550, of 1,078,203,909,375 in all: green 155.6 and blue 178.8, (232, 156, 179).
    // Column 2, the fill alone at 153: (255, 102, 102). Column 3, the stroke over the fill at m 51: (247, 222, 230). Column 4 lies under a mask of 0.
    // Drawing the fill and then the stroke each through the mask would give (232, 93, 116) in column 1 and (247, 198, 206) in column 3 instead.
    const page = masked('1 0 0 rg 0 0 1 RG 1 w /Stroke gs 1 -1 3 3 re B', { states: '/Stroke<</CA 0.3>>' });
    expect(pixelsOf(page)).toStrictEqual([[232, 232, 255, 255], [232, 156, 179, 255], red(153), [247, 222, 230, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks text drawn in mode 0', () => {
    // At a font size of 1 the two unit squares cover columns 2 and 3, under the mask's 153 and 51.
    const page = masked('1 0 0 rg BT /F1 1 Tf 2 0 Td (AA) Tj ET', { resources: '/Font<</F1 110 0 R>>', objects: squareFont() });
    expect(pixelsOf(page)).toStrictEqual([WHITE, WHITE, red(153), red(51), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks text drawn in mode 2 as one object of fill and stroke', () => {
    // The square glyph spans x 2 to 3, and its 1 wide stroke x 1.5 to 3.5 over the whole row, at CA 0.3: column 1 is the stroke alone over half a pixel, coverage 128, and column 3 the same; column 2 is the fill wholly under the stroke.
    // Column 1 at m 153 is (232, 232, 255) as for B. Column 2, fs 255 at m 153: the stroke alone, blue at 77 × 153 / 255 = 46.2, (209, 209, 255). Column 3 at m 51: the stroke at 128 × 77 × 51 / 65,025 = 7.7 of 255, (247, 247, 255).
    const page = masked('1 0 0 rg 0 0 1 RG 1 w /Stroke gs BT /F1 1 Tf 2 Tr 2 0 Td (A) Tj ET', {
      states: '/Stroke<</CA 0.3>>',
      resources: '/Font<</F1 110 0 R>>',
      objects: squareFont(),
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, [232, 232, 255, 255], [209, 209, 255, 255], [247, 247, 255, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks a stencil mask image in the fill colour', () => {
    // ISO 32000-1:2008, 8.9.6.2: each 0 sample of a stencil mask paints the fill colour.
    const page = masked('1 0 0 rg q 6 0 0 1 0 0 cm /Im1 Do Q', {
      resources: '/XObject<</Im1 100 0 R>>',
      objects: [imageObject(100, '/Width 6/Height 1/ImageMask true/BitsPerComponent 1', Uint8Array.of(0x00))],
    });
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });

  // Six RGB samples: red in columns 0 to 4 and green in column 5.
  const SAMPLES = Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 0);
  const image = (dictionary: string, objects: ReadonlyArray<TestObject> = [], samples = SAMPLES): RenderedPage =>
    masked('q 6 0 0 1 0 0 cm /Im1 Do Q', {
      resources: '/XObject<</Im1 100 0 R>>',
      objects: [imageObject(100, `/Width 6/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8${dictionary}`, samples), ...objects],
    });

  it('masks an image with no mask of its own', () => {
    const page = image('');
    expect(pixelsOf(page)).toStrictEqual([red(153), red(153), red(153), red(51), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws an image with an SMask through that mask alone', () => {
    // ISO 32000-1:2008, 8.9.5, Table 89, SMask: "If present, this entry shall override the current soft mask in the graphics state". The SMask is 255 over columns 0 to 4 and 128 over column 5, where the green is drawn at 128.
    const page = image('/SMask 102 0 R', [
      imageObject(102, '/Width 6/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(255, 255, 255, 255, 255, 128)),
    ]);
    expect(pixelsOf(page)).toStrictEqual([RED, RED, RED, RED, RED, [127, 255, 127, 255]]);
    expect(page.warnings).toStrictEqual([]);
  });

  // ISO 32000-1:2008, 8.9.5, Table 89, SMask: "If SMask is absent, the image shall have no associated soft mask (although the current soft mask in the graphics state may still apply)". A Mask stream (8.9.6.3) or a colour key (8.9.6.4) is part of the image's shape instead, 1 where a sample paints and 0 where it is masked out (11.6.4.2: "This may be further modified by an explicit or colour key mask"), so the graphics state's mask multiplies with it: the coverage is 255 × shape × m / 255 = m where the sample paints and 0 where it is masked out.
  // Six RGB samples: red in every column but column 1, which is green.
  const KEYED = Uint8Array.of(255, 0, 0, 0, 255, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0);

  it('draws an image with a Mask stream through that mask and the graphics state mask both', () => {
    // The 1 sample of column 1 masks the red there out under a mask of 153, and the 0 samples paint: red at 153 in columns 0 and 2 and at 51 in column 3, and the red of column 4 and the green of column 5 under a mask of 0 leave the paper.
    // The Mask stream alone, overriding the graphics state's mask, would give RED, WHITE, RED, RED, RED and green (0, 255, 0); the graphics state's mask alone, the Mask stream dropped, would give red(153) in column 1 as well.
    const page = image('/Mask 102 0 R', [imageObject(102, '/Width 6/Height 1/ImageMask true/BitsPerComponent 1', Uint8Array.of(0x40))]);
    expect(pixelsOf(page)).toStrictEqual([red(153), WHITE, red(153), red(51), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws an image with a colour key Mask through that key and the graphics state mask both', () => {
    // The key masks out the green of column 1 under a mask of 153, and the red samples paint: red at 153 in columns 0 and 2 and at 51 in column 3, and the red of columns 4 and 5 under a mask of 0 leaves the paper.
    // The key alone, overriding the graphics state's mask, would give RED, WHITE, RED, RED, RED and RED; the graphics state's mask alone, the key dropped, would give green at 153 in column 1, (102, 255, 102).
    const page = image('/Mask[0 0 255 255 0 0]', [], KEYED);
    expect(pixelsOf(page)).toStrictEqual([red(153), WHITE, red(153), red(51), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    ['a Mask stream', '/Mask 102 0 R', [imageObject(102, '/Width 6/Height 1/ImageMask true/BitsPerComponent 1', Uint8Array.of(0x40))]],
    ['a colour key Mask', '/Mask[0 0 255 255 0 0]', []],
  ] as const)('draws an image with %s under a mask of 1 on the left half and 0 on the right as the product of both', (_, dictionary, objects) => {
    // The mask's DeviceGray group fills white, 1 g, over columns 0 to 2 on a black backdrop, so the mask is 255, 255, 255, 0, 0 and 0 (11.5.3: the luminosity of grey g is g). The image's own mask removes the green of column 1, so its shape is 1, 0, 1, 1, 1 and 1, and the coverage, 255 × shape × m / 255, is 255, 0, 255, 0, 0 and 0: red in columns 0 and 2 and the paper elsewhere.
    // The image's own mask alone would give RED, WHITE, RED, RED, RED and RED; the graphics state's mask alone would give RED, green, RED, WHITE, WHITE and WHITE.
    const page = render({
      content: '/Half gs q 6 0 0 1 0 0 cm /Im1 Do Q',
      resources: '/ExtGState<</Half<</SMask<</S/Luminosity/G 101 0 R>>>>>>/XObject<</Im1 100 0 R>>',
      objects: [
        form(101, inSpace('/DeviceGray'), '1 g 0 0 3 1 re f'),
        imageObject(100, `/Width 6/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8${dictionary}`, KEYED),
        ...objects,
      ],
    });
    expect(pixelsOf(page)).toStrictEqual([RED, WHITE, RED, WHITE, WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks an image whose SMask is ignored as written', () => {
    // An SMask that is not a stream is ignored, so the image has no mask of its own and the soft mask of the graphics state applies.
    const page = image('/SMask 5');
    expect(pixelsOf(page)).toStrictEqual([red(153), red(153), red(153), red(51), WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', detail: 'image /Im1 (100 0 R) is damaged: its SMask is not a stream, so it is ignored' }]);
  });

  it('masks the grey placeholder of an image it cannot decode', () => {
    // sRGB 128 at the mask m over white is round((128 m + 255 (255 − m)) / 255): 179 at 153 and 230 at 51.
    const page = image('/Filter/JBIG2Decode');
    expect(pixelsOf(page)).toStrictEqual([[179, 179, 179, 255], [179, 179, 179, 255], [179, 179, 179, 255], [230, 230, 230, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([{ kind: 'image-not-drawn', detail: 'image /Im1 (100 0 R) is not drawn: its JBIG2Decode filter is not decoded' }]);
  });

  it('masks a shading', () => {
    const page = masked('/S1 sh', {
      resources: '/Shading<</S1<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 6 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>',
    });
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });
});

// A group whose BBox is the page, filling the rectangle `fill` red, drawn through a mask whose group BBox covers columns 0 and 1 alone.
const inMaskBox = (fill: string): Spec => ({
  content: '/Sm gs /Fm Do',
  resources: `/ExtGState<<${SM}>>/XObject<</Fm 102 0 R>>`,
  objects: [form(101, inSpace('/DeviceGray'), '1 g 0 0 2 1 re f', '0 0 2 1'), form(102, '/Group<</S/Transparency>>', `1 0 0 rg ${fill} re f`)],
});

describe('masks and groups', () => {
  it('builds a mask whose group draws through a mask of its own', () => {
    // The outer group fills 0.2 (51) over column 4, then white over the page through the inner mask, 153 over columns 0 to 2 and 0 elsewhere: white at 153 over the black backdrop is 153, and the outer mask is 153, 153, 153, 0, 51 and 0. Without the inner mask the white would make it 255 everywhere.
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: `/ExtGState<<${SM}>>`,
      objects: [
        form(
          101,
          `${inSpace('/DeviceGray')}/Resources<</ExtGState<</In<</SMask<</S/Luminosity/G 102 0 R>>>>>>>>`,
          '0.2 g 4 0 1 1 re f /In gs 1 g 0 0 6 1 re f',
        ),
        form(102, inSpace('/DeviceGray'), '0.6 g 0 0 3 1 re f'),
      ],
    });
    expect(pixelsOf(page)).toStrictEqual([red(153), red(153), red(153), WHITE, red(51), WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('composites a group at ca 0.3 through the mask as one unit', () => {
    // ISO 32000-1:2008, 11.4.8 and 11.6.4.3: the group holds red over columns 1 and 2 and blue over columns 3 and 4, the blue replacing the red in column 3, and is composited at 77 × m of 65,025 over white.
    // Columns 1 and 2: red at 77 × 153 = 11,781, 255 × 53,244 / 65,025 = 208.8, so (255, 209, 209). Column 3: blue at 77 × 51 = 3,927, (240, 240, 255). Column 4 is under a mask of 0.
    const page = masked('/Third gs /Fm Do', {
      states: '/Third<</ca 0.3>>',
      resources: '/XObject<</Fm 102 0 R>>',
      objects: [form(102, '/Group<</S/Transparency>>', '1 0 0 rg 1 0 3 1 re f 0 0 1 rg 3 0 2 1 re f')],
    });
    expect(pixelsOf(page)).toStrictEqual([WHITE, [255, 209, 209, 255], [255, 209, 209, 255], [240, 240, 255, 255], WHITE, WHITE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it("buffers a group, and scans the fills in it, over the mask's box alone where the mask is 0 outside it", () => {
    // ISO 32000-1:2008, 11.6.5.2: the mask's group BBox covers columns 0 and 1, which it fills white, so the mask is 255 there and the luminosity of the black backdrop, 0, beyond. The group, whose BBox is the page, fills either the whole page or columns 0 and 1 red, which shows in columns 0 and 1 alone; it is buffered over those two columns and either fill is scanned over them, so both pages are charged alike, though the first fill covers three times the pixels.
    for (const fill of ['0 0 6 1', '0 0 2 1']) {
      const page = render(inMaskBox(fill));
      expect(pixelsOf(page)).toStrictEqual([RED, RED, WHITE, WHITE, WHITE, WHITE]);
      expect(page.warnings).toStrictEqual([]);
    }
    expect(charged(inMaskBox('0 0 6 1'))).toBe(charged(inMaskBox('0 0 2 1')));
  });
});

describe('which paints a mask stays on', () => {
  // A second mask whose group fills 0.2 (51) over columns 0 and 1 and 0.6 (153) over column 5.
  const OTHER = form(102, inSpace('/DeviceGray'), '0.2 g 0 0 2 1 re f 0.6 g 5 0 1 1 re f');
  const states = '/Sm2<</SMask<</S/Luminosity/G 102 0 R>>>>/None<</SMask/None>>';

  it('leaves the paints after Q unmasked', () => {
    const page = render({ content: `q /Sm gs ${RED_FILL} Q 0 0 1 rg 4 0 2 1 re f`, resources: `/ExtGState<<${SM}>>`, objects: [PAINT_MASK] });
    expect(pixelsOf(page)).toStrictEqual([red(153), red(153), red(153), red(51), BLUE, BLUE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks the paints inside q by the mask set there and those after Q by the mask it restores', () => {
    // Inside q, blue through the second mask: 51 over columns 0 and 1 gives (204, 204, 255), 153 over column 5 gives (102, 102, 255).
    // After Q, red through the first mask, 153 over columns 0 to 2 and 51 over column 3: over (204, 204, 255) red is (255 × 153 + 204 × 102) / 255 = 234.6 and green 204 × 102 / 255 = 81.6 and blue 255 × 102 / 255 = 102, so (235, 82, 102).
    const page = masked(`q /Sm2 gs 0 0 1 rg 0 0 6 1 re f Q ${RED_FILL}`, { states, objects: [OTHER] });
    expect(pixelsOf(page)).toStrictEqual([[235, 82, 102, 255], [235, 82, 102, 255], red(153), red(51), WHITE, [102, 102, 255, 255]]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks the paints after another gs by its mask alone', () => {
    const page = masked(`/Sm2 gs ${RED_FILL}`, { states, objects: [OTHER] });
    expect(pixelsOf(page)).toStrictEqual([red(51), red(51), WHITE, WHITE, WHITE, red(153)]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the paints after a gs whose SMask is None unmasked', () => {
    const page = masked('1 0 0 rg 0 0 3 1 re f /None gs 0 0 1 rg 3 0 3 1 re f', { states });
    expect(pixelsOf(page)).toStrictEqual([red(153), red(153), red(153), BLUE, BLUE, BLUE]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('masks the paints after a mask set in marked content that optional content hides', () => {
    // ISO 32000-1:2008, 8.11.3.1: hidden content paints nothing, but its graphics state operators still apply.
    const page = render({
      content: `/OC /Off BDC /Sm gs EMC ${RED_FILL}`,
      resources: `/ExtGState<<${SM}>>/Properties<</Off 103 0 R>>`,
      objects: [PAINT_MASK, { number: 103, body: '<</Type/OCG/Name(Off)>>' }],
      catalog: '/OCProperties<</OCGs[103 0 R]/D<</OFF[103 0 R]>>>>',
    });
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });
});

// A failing mask `/Bad` is set first and paints columns 0 and 1 unmasked; PAINT_MASK is then set and masks the fill of columns 2 to 5 as it would on a page of its own, which it does only once the frames the failure pushed are popped.
const after = (states: string, objects: ReadonlyArray<TestObject>): RenderedPage =>
  render({
    content: '/Bad gs 1 0 0 rg 0 0 2 1 re f /Sm gs 2 0 4 1 re f',
    resources: `/ExtGState<<${SM}${states}>>`,
    objects: [PAINT_MASK, ...objects],
  });
const AFTER: ReadonlyArray<Pixel> = [RED, RED, red(153), red(51), WHITE, WHITE];

describe('masks that fail as they begin', () => {
  it.each([
    // FunctionType 7 is no function type, an error that carries no reason, so the mask fails for its TR.
    ['of no function type', '<</FunctionType 7/Domain[0 1]>>', 'soft-mask-transfer'],
    // The calculator program has a brace too many, which building the function rejects.
    ['whose program cannot be parsed', streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }'), 'calculator-syntax'],
    // The calculator program leaves no output, which evaluating it at 0 rejects.
    ['whose evaluation fails', streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }'), 'calculator-dimension'],
  ] as const)('draws the paints unmasked, with one warning, when TR is a function %s', (_, transfer, reason) => {
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R/TR 130 0 R>>>>', [
      form(102, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f'),
      { number: 130, body: transfer },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', reason)]);
  });

  // ISO 32000-1:2008, 11.6.5.2, Table 144, 7.3.8.2, Table 5, and 7.4: a TR stream whose data cannot be decoded fails the mask with the reason of its decoding error, and a TR that fails with an error of no reason, as FunctionType 7 does, with soft-mask-transfer.
  it.each([
    [
      'whose stream does not inflate',
      streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter/FlateDecode', 'not deflate data at all'),
      'stream-data',
    ],
    [
      'whose stream names a filter that is none',
      streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter/Foo', 'ab'),
      'stream-filter',
    ],
    ['of no function type', '<</FunctionType 7/Domain[0 1]>>', 'soft-mask-transfer'],
  ] as const)('draws the paints unmasked, warning with the reason of its error, when TR is a function %s', (_, transfer, reason) => {
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R/TR 130 0 R>>>>', [
      form(102, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f'),
      { number: 130, body: transfer },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([
      {
        kind: 'transparency-approximated',
        detail: 'a soft mask is not applied, and the paints under the mask whose group is 102 0 R are drawn unmasked',
        reason,
      },
    ]);
  });

  it.each([
    // A number is neither a name nor a function.
    ['a number', '5'],
    // A function of two inputs, where Table 144 asks for one.
    ['a function of two inputs', '<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>'],
  ])('draws the paints unmasked, failing the mask for its TR, when TR is %s', (_, transfer) => {
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R/TR 130 0 R>>>>', [
      form(102, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f'),
      { number: 130, body: transfer },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', 'soft-mask-transfer')]);
  });

  it.each([
    ['of no function type', '<</FunctionType 7/Domain[0 1]>>', 'soft-mask-transfer'],
    ['whose program cannot be parsed', streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 } }'), 'calculator-syntax'],
    ['whose evaluation fails', streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop }'), 'calculator-dimension'],
    ['of two inputs', '<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>', 'soft-mask-transfer'],
  ] as const)('fails each mask that TR fails, with a warning for each group, when two masks share a TR %s', (_, transfer, reason) => {
    const page = render({
      content: '/Bad gs 1 0 0 rg 0 0 1 1 re f /Bad2 gs 1 0 1 1 re f /Sm gs 2 0 4 1 re f',
      resources: `/ExtGState<<${SM}/Bad<</SMask<</S/Luminosity/G 102 0 R/TR 130 0 R>>>>/Bad2<</SMask<</S/Alpha/G 103 0 R/TR 130 0 R>>>>>>`,
      objects: [
        PAINT_MASK,
        form(102, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f'),
        form(103, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f'),
        { number: 130, body: transfer },
      ],
    });
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', reason), maskFailed('103 0 R', reason)]);
  });

  it.each([
    ['an image', '/Type/XObject/Subtype/Image/Width 6/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8'],
    ['a name other than Form', '/Type/XObject/Subtype/PS'],
    ['not a name', '/Type/XObject/Subtype 1'],
  ])('draws the paints unmasked, failing the mask for its group, when G has a Subtype that is %s', (_, dictionary) => {
    // The data fills the whole row at 0.6, so a mask read from it as content would leave every column of the red fill at 153.
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R>>>>', [{ number: 102, body: streamBody(`${dictionary}/BBox[0 0 6 1]`, '0.6 g 0 0 6 1 re f') }]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', 'soft-mask-group')]);
  });

  it("draws the paints unmasked, failing the mask for its group, when G's Subtype cannot be read", () => {
    // The Subtype refers to object 150 at generation 5, where object 150 is the name Form at generation 0, so reading it throws a ParseError with reason `generation-mismatch`, which the warning takes; read as Form, it would build the mask.
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R>>>>', [
      { number: 102, body: streamBody(`/Type/XObject/Subtype 150 5 R/BBox[0 0 6 1]${inSpace('/DeviceGray')}`, '0.6 g 0 0 6 1 re f') },
      { number: 150, body: '/Form' },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', 'generation-mismatch')]);
  });

  it('masks the paints through a G with no Subtype, read as a form', () => {
    const page = render({
      content: `/Sm gs ${RED_FILL}`,
      resources: `/ExtGState<<${SM}>>`,
      objects: [{ number: 101, body: streamBody(`/Type/XObject/BBox[0 0 6 1]${inSpace('/DeviceGray')}`, '0.6 g 0 0 3 1 re f 0.2 g 3 0 1 1 re f') }],
    });
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    expect(page.warnings).toStrictEqual([]);
  });

  it("draws the paints unmasked when the group's Group dictionary cannot be read", () => {
    // Object 140 ends before its dictionary does: the content interpreter reports it, and reading it again as the mask begins throws a ParseError that carries no reason, so the mask fails for its group.
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R>>>>', [
      form(102, '/Group 140 0 R', '0.6 g 0 0 6 1 re f'),
      { number: 140, body: '<</S/Transparency/CS' },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([
      maskFailed('102 0 R', 'soft-mask-group'),
      { kind: 'content-unreadable', detail: 'an object cannot be read: unexpected keyword endobj' },
    ]);
  });

  it('draws the paints after a group under the mask whose clip cannot be built', () => {
    // 1e200 × 1e200 overflows, so the second cm makes the clip path's points not finite and its node fails to build as the group, buffered because the mask is built, begins; its blue is not drawn, and the red after Q is drawn through the mask.
    const cm = `1${'0'.repeat(200)}. 0 0 1${'0'.repeat(200)}. 0 0 cm`;
    const page = masked(`q ${cm} ${cm} 0 0 1 1 re W n /Fm Do Q ${RED_FILL}`, {
      resources: '/XObject<</Fm 102 0 R>>',
      objects: [form(102, '/Group<</S/Transparency>>', '0 0 1 rg 0 0 6 1 re f')],
    });
    expect(pixelsOf(page)).toStrictEqual(MASKED_RED);
    const detail: unknown = expect.stringMatching(/^group \d+ is not drawn: /);
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail }]);
  });
});

const flate = (number: number, dictionary: string, samples: ReadonlyArray<number>): TestObject =>
  imageObject(number, `${dictionary}/BitsPerComponent 8/Filter/FlateDecode`, deflateZlib(Uint8Array.from(samples)));

describe('a layer drawn as Illustrator writes it', () => {
  // The page's own Group is not read. The layer is a non-isolated, non-knockout group drawn under ca 0.6 and a luminosity mask whose DeviceGray group draws a DeviceGray image; inside the layer an RGB image over columns 0 to 3 and a CMYK image over columns 2 to 5 overlap in columns 2 and 3, each through an SMask of its own size. Every image is FlateDecode.
  const MASK_SAMPLES = [230, 180, 120, 60, 20, 255];
  const RGB = [200, 30, 60, 20, 120, 220, 250, 200, 40, 90, 10, 160];
  const RGB_ALPHA = [255, 200, 150, 90];
  const CMYK = [0, 255, 255, 0, 255, 0, 40, 30, 20, 10, 200, 0, 60, 0, 120, 80];
  const CMYK_ALPHA = [100, 180, 255, 60];
  const objects = (cmykMask: string): Array<TestObject> => [
    form(101, `${inSpace('/DeviceGray')}/Resources<</XObject<</G 120 0 R>>>>`, '6 0 0 1 0 0 cm /G Do'),
    flate(120, '/Width 6/Height 1/ColorSpace/DeviceGray', MASK_SAMPLES),
    form(102, '/Group<</S/Transparency/I false/K false>>/Resources<</XObject<</R 121 0 R/C 123 0 R>>>>', 'q 4 0 0 1 0 0 cm /R Do Q q 4 0 0 1 2 0 cm /C Do Q'),
    flate(121, '/Width 4/Height 1/ColorSpace/DeviceRGB/SMask 122 0 R', RGB),
    flate(122, '/Width 4/Height 1/ColorSpace/DeviceGray', RGB_ALPHA),
    flate(123, `/Width 4/Height 1/ColorSpace/DeviceCMYK${cmykMask}`, CMYK),
    flate(124, '/Width 4/Height 1/ColorSpace/DeviceGray', CMYK_ALPHA),
  ];
  const layer = (entries: string): RenderedPage =>
    render({
      content: '/L gs /Layer Do',
      resources: '/ExtGState<</L<</ca 0.6/SMask<</S/Luminosity/G 101 0 R>>>>>>/XObject<</Layer 102 0 R>>',
      objects: objects('/SMask 124 0 R'),
      entries,
    });

  it('composites the layer through its mask at 0.6, the images inside it through their own masks', () => {
    // The CMYK samples convert through the page's CMYK profile; their sRGB, read from the same image drawn opaque with no SMask on a page of its own, is the input to the arithmetic below.
    const cmyk = render({ content: '4 0 0 1 0 0 cm /C Do', resources: '/XObject<</C 123 0 R>>', objects: objects(''), box: '0 0 4 1' });
    expect(pixelsOf(cmyk)).toStrictEqual([
      [237, 28, 36, 255],
      [0, 155, 191, 255],
      [240, 226, 89, 255],
      [145, 166, 120, 255],
    ]);
    // ISO 32000-1:2008, 11.3.6, 11.4.8 and 11.6.4.3. In the layer's buffer, transparent at first, the RGB image is its colour at its SMask alpha, and the CMYK image goes over it at its own; the buffer is then composited over white at 153 × m × a / 255 of 65,025, m the grey image's sample (11.5.3: grey g has luminosity g) and a the buffer's alpha.
    // Column 0: (200, 30, 60) at 255 and m 230, at 35,190, so (200 × 35,190 + 255 × 29,835) / 65,025 = 225.2 and likewise 133.2 and 149.5: (225, 133, 149).
    // Column 2: (237, 28, 36) at 100 over (250, 200, 40) at 150 weighs 255 × 25,500 = 6,502,500 against 150 × 39,525 = 5,928,750, so the buffer is (243.2, 110.0, 37.9) at 191.2, (243, 110, 38, 191); at m 120 it goes over white at 153 × 120 × 191 / 255 = 13,752: (252.5, 224.3, 209.1), (252, 224, 209).
    // Column 3: (0, 155, 191) at 180 over (90, 10, 160) at 90 is (12, 136, 187, 206), and at m 60 it goes over white at 7,416: (227, 241, 247).
    // Column 1: (20, 120, 220) at 200 and m 180, at 21,600: (177, 210, 243). Column 4: (240, 226, 89) opaque and m 20, at 3,060: (254, 254, 247). Column 5: (145, 166, 120) at 60 and m 255, at 9,180: (239, 242, 236).
    const expected: ReadonlyArray<Pixel> = [
      [225, 133, 149, 255],
      [177, 210, 243, 255],
      [252, 224, 209, 255],
      [227, 241, 247, 255],
      [254, 254, 247, 255],
      [239, 242, 236, 255],
    ];
    const page = layer('/Group<</S/Transparency/CS/DeviceCMYK/I false/K false>>');
    expect(pixelsOf(page)).toStrictEqual(expected);
    expect(page.warnings).toStrictEqual([]);
    // Without the page's Group the page is drawn the same.
    expect(pixelsOf(layer(''))).toStrictEqual(expected);
  });
});

describe('properties', () => {
  it('masks an opaque red fill by exactly the grey g a DeviceGray group fills', async () => {
    // g / 255 to six places converts back to g, of luminosity ⌊(100 g + 50) / 100⌋ = g, and the identity TR keeps it; the fill's coverage of 255 becomes ⌊(255 × g + 127) / 255⌋ = g.
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 255 }), grey => {
        const page = render({
          content: `/Sm gs ${RED_FILL}`,
          resources: `/ExtGState<<${SM}>>`,
          objects: [form(101, inSpace('/DeviceGray'), `${(grey / 255).toFixed(6)} g 0 0 6 1 re f`)],
        });
        expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 6 }, () => red(grey)));
      }),
    );
  });
});

describe('a mask whose group lies wholly off the page', () => {
  // ISO 32000-1:2008, 11.6.5.2: the BBox 10 0 12 1 leaves no pixel of the page, so every pixel is outside it and takes the outside value.
  const OFF_PAGE = form(101, inSpace('/DeviceGray'), '0.6 g 10 0 2 1 re f', '10 0 12 1');

  it.each([
    // The luminosity of BC 0.7 is round(178.5) = 179 everywhere.
    ['BC [0.7]', '/BC[0.7]', Array.from({ length: 6 }, () => red(179))],
    // With no BC the backdrop is black, whose luminosity 0 draws nothing.
    ['no BC', '', Array.from({ length: 6 }, () => WHITE)],
  ])('masks a paint by the outside value everywhere with %s and gives back every byte', (_name, backdrop, pixels) => {
    const document = loadDocument(
      textPdfBytes({
        pages: [
          { content: `/Sm gs ${RED_FILL}`, resources: `/ExtGState<</Sm<</SMask<</S/Luminosity/G 101 0 R${backdrop}>>>>>>`, entries: '/CropBox[0 0 6 1]' },
        ],
        objects: [OFF_PAGE],
      }),
    );
    const memories: Array<RenderMemory> = [];
    const page = renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }, memory => {
      memories.push(memory);
    });
    expect({ pixels: pixelsOf(page), warnings: page.warnings, held: memories.map(memory => memory.usedBytes) }).toStrictEqual({
      pixels,
      warnings: [],
      held: [0],
    });
  });
});

describe('the reason a mask fails with', () => {
  it.each([
    ['a name other than Alpha and Luminosity', '/S/Shape'],
    ['not a name', '/S 1'],
    ['absent', ''],
  ])('fails a mask whose S is %s for its subtype', (_name, subtype) => {
    const page = after(`/Bad<</SMask<<${subtype}/G 102 0 R>>>>`, [form(102, inSpace('/DeviceGray'), '0.6 g 0 0 6 1 re f')]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', 'soft-mask-subtype')]);
  });

  // Object 140 ends before its dictionary does, so reading it throws a ParseError that carries no reason; the content interpreter, which reads the group's resources too, reports them.
  it.each([
    ['its group colour space', '/Group<</S/Transparency/CS 140 0 R>>', []],
    [
      "its group's resources",
      `${inSpace('/DeviceGray')}/Resources 140 0 R`,
      [{ kind: 'content-unreadable', detail: 'an object cannot be read: unexpected keyword endobj' }],
    ],
  ])('fails a luminosity mask for its group when %s cannot be read', (_name, dictionary, reported) => {
    const page = after('/Bad<</SMask<</S/Luminosity/G 102 0 R>>>>', [
      form(102, dictionary, '0.6 g 0 0 6 1 re f'),
      { number: 140, body: '<</S/Transparency/CS' },
    ]);
    expect(pixelsOf(page)).toStrictEqual(AFTER);
    expect(page.warnings).toStrictEqual([maskFailed('102 0 R', 'soft-mask-group'), ...reported]);
  });

  // On a 20 by 12 page, the triangle's clip holds 2,672 bytes as it is built, past the 2,000 maxRenderBytes allows, so it fails with max-render-bytes: at the first fill under it, or, with no fill before the mask, as the mask begins.
  // The group under the mask lies under the failed clip, so nothing of it is drawn and nothing warns of its mask or of how it would be composited; only the green fill after Q is drawn.
  it.each([
    ['at a paint before the mask', '1 0 0 rg 0 0 20 12 re f ', [paintLost(1)]],
    ['as the mask begins', '', [maskLost(1)]],
  ])('draws nothing of a group under a mask whose clip failed %s, and warns only of the clip', (_name, before, first) => {
    // The group is drawn at alpha 1, directly, and at ca 0.5, through a buffer of its own.
    const pages = ['', '/Half gs '].map(alpha =>
      renderPage(
        loadDocument(
          textPdfBytes({
            pages: [
              {
                content: `q 0 0 m 20 0 l 0 12 l h W n ${before}/Bad gs ${alpha}/Fm Do Q 0 1 0 rg 18 10 2 2 re f`,
                resources: '/ExtGState<</Bad<</SMask<</S/Luminosity/G 102 0 R>>>>/Half<</ca 0.5>>>>/XObject<</Fm 103 0 R>>',
                entries: '/CropBox[0 0 20 12]',
              },
            ],
            objects: [
              form(102, inSpace('/DeviceGray'), '0.6 g 0 0 20 12 re f', '0 0 20 12'),
              form(103, '/Group<</S/Transparency>>', '0 0 1 rg 0 0 20 12 re f', '0 0 20 12'),
            ],
          }),
        ),
        0,
        { size: { kind: 'resolution', pixelsPerInch: 72 }, maxRenderBytes: 2000 },
      ),
    );
    const GREEN: Pixel = [0, 255, 0, 255];
    const pixels = Array.from({ length: 240 }, (_, index) => (index % 20 >= 18 && index < 40 ? GREEN : WHITE));
    expect(pages.map(page => ({ pixels: pixelsOf(page), warnings: page.warnings }))).toStrictEqual([
      { pixels, warnings: first },
      { pixels, warnings: first },
    ]);
  });

  // The clip fails as the mask begins, so the red fill under the mask and the blue fill after the gs that removes it, both under the same clip, are lost, and that one warning says so; the green fill after Q is drawn.
  it('warns, as the mask begins, that nothing under a clip failing there is drawn', () => {
    const page = renderPage(
      loadDocument(
        textPdfBytes({
          pages: [
            {
              content: 'q 0 0 m 20 0 l 0 12 l h W n /Bad gs 1 0 0 rg 0 0 20 12 re f /None gs 0 0 1 rg 0 0 20 12 re f Q 0 1 0 rg 18 10 2 2 re f',
              resources: '/ExtGState<</Bad<</SMask<</S/Luminosity/G 102 0 R>>>>/None<</SMask/None>>>>',
              entries: '/CropBox[0 0 20 12]',
            },
          ],
          objects: [form(102, inSpace('/DeviceGray'), '0.6 g 0 0 20 12 re f', '0 0 20 12')],
        }),
      ),
      0,
      { size: { kind: 'resolution', pixelsPerInch: 72 }, maxRenderBytes: 2000 },
    );
    const GREEN: Pixel = [0, 255, 0, 255];
    expect(pixelsOf(page)).toStrictEqual(Array.from({ length: 240 }, (_, index) => (index % 20 >= 18 && index < 40 ? GREEN : WHITE)));
    expect(page.warnings).toStrictEqual([maskLost(1)]);
  });
});

// What a render under a budget of its own gave: the page's pixels and warnings, or what the call threw, and the processed bytes it charged.
interface Budgeted {
  readonly pixels?: Array<Pixel>;
  readonly warnings?: RenderedPage['warnings'];
  readonly error?: unknown;
  readonly charged: number;
}

// Renders a 20 by 12 page at 72 pixels per inch under a budget of its own.
const underBudget = (
  {
    content,
    resources,
    objects,
    root = '',
    annotations = '',
  }: { content: string; resources?: string; objects: ReadonlyArray<TestObject>; root?: string; annotations?: string },
  options: RenderPageOptions,
  documentOptions: LoadOptions = {},
): Budgeted => {
  const entries = `/CropBox[0 0 20 12]${annotations === '' ? '' : `/Annots[${annotations}]`}`;
  const document = loadDocument(
    textPdfBytes({ pages: [resources === undefined ? { content, entries } : { content, resources, entries }], objects, root }),
    documentOptions,
  );
  const budget = createBudget([document]);
  try {
    const page = budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, ...options }));
    return { pixels: pixelsOf(page), warnings: page.warnings, charged: budget.processedBytes.spent };
  } catch (error: unknown) {
    return { error, charged: budget.processedBytes.spent };
  }
};

describe('a mask under a clip that fails', () => {
  // On the 20 by 12 page the triangle's clip holds more than the 2,000 bytes maxRenderBytes allows as it is built, so it fails with max-render-bytes; only the green fill over columns 18 and 19 of rows 0 and 1, outside it, is drawn.
  const TRIANGLE = '0 0 m 20 0 l 0 12 l h W n';
  const GREEN: Pixel = [0, 255, 0, 255];
  const ONLY_GREEN = Array.from({ length: 240 }, (_, index) => (index % 20 >= 18 && index < 40 ? GREEN : WHITE));
  const LIMITED: RenderPageOptions = { maxRenderBytes: 2000 };

  // Read, the mask would warn that its group has no CS, which a luminosity mask requires; TR 130 0 R is a sampled function, whose build is charged, the TR /Foo a name that is warned of, and BC 140 0 R ends before its dictionary does, so reading it is charged and warned of.
  const UNREAD = [
    form(103, '/Group<</S/Transparency>>', '0.6 g 0 0 20 12 re f', '0 0 20 12'),
    { number: 130, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/BitsPerSample 8/Filter/ASCIIHexDecode', '00C8FF>') },
    { number: 140, body: '<</S/Transparency/CS' },
  ];
  const underTriangle = (before: string, mask: string) => ({
    content: `0 1 0 rg 18 10 2 2 re f q ${TRIANGLE} ${before}/M gs 0 0 1 rg 0 0 20 12 re f Q`,
    resources: `/ExtGState<</M<</SMask<<${mask}>>>>>>`,
    objects: UNREAD,
  });

  // The clip fails at the red fill, paint 2, or, with no fill before the mask, as the mask, event 2, begins. Either way nothing under the clip is drawn, and the mask is lost with it before its TR, its group's CS or its BC is read: the page warns only of the clip, and charges what it charges with TR and BC removed.
  it.each([
    ['at a paint before the mask', 'a function', '1 0 0 rg 0 0 20 12 re f ', '130 0 R', paintLost(2), 4730],
    ['at a paint before the mask', 'a name other than Identity and Default', '1 0 0 rg 0 0 20 12 re f ', '/Foo', paintLost(2), 4730],
    ['as the mask begins', 'a function', '', '130 0 R', maskLost(2), 4641],
  ])('reads neither TR, CS nor BC of a mask whose clip fails %s, its TR %s', (_where, _transfer, before, transfer, first, charged) => {
    const lost = underBudget(underTriangle(before, `/S/Luminosity/G 103 0 R/TR ${transfer}/BC 140 0 R`), LIMITED);
    const plain = underBudget(underTriangle(before, '/S/Luminosity/G 103 0 R'), LIMITED);
    expect({ ...lost, plain: plain.charged }).toStrictEqual({ pixels: ONLY_GREEN, warnings: [first], charged, plain: charged });
  });

  // The mask's group is rotated by its Matrix, so its BBox clip is no rectangle on the page and needs a coverage mask of its own, which maxRenderBytes 2,000 refuses too. The triangle's clip, in force at the gs, is looked up first and fails as the mask begins, so the mask is lost with it: the paint and the groups under it, at alpha 1 and 0.5, draw nothing and warn of nothing.
  it("looks up the clip in force at the mask's gs before its group's own clip", () => {
    const page = underBudget(
      {
        content: `q ${TRIANGLE} /M gs 0 0 1 rg 0 0 20 12 re f /H Do /Half gs /H Do Q 0 1 0 rg 18 10 2 2 re f`,
        resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 102 0 R>>>>/Half<</ca 0.5>>>>/XObject<</H 103 0 R>>',
        objects: [
          form(102, `/Matrix[0.8 0.6 -0.6 0.8 8 0]${inSpace('/DeviceGray')}`, '0.6 g 0 0 10 10 re f', '0 0 10 10'),
          form(103, '/Group<</S/Transparency>>', '1 0 1 rg 2 2 8 8 re f', '0 0 20 12'),
        ],
      },
      LIMITED,
    );
    expect(page).toStrictEqual({
      pixels: ONLY_GREEN,
      warnings: [maskLost(1)],
      charged: 9909,
    });
  });

  // S /Foo is neither Alpha nor Luminosity, and G 104 is an image, whose Subtype is not Form, so either fails the mask once it is read, and the group under it would be warned of as drawn unmasked. The clip in force at the gs is looked up before both and fails as the mask begins, so the mask is lost with it: the fill and the groups under it, at alpha 1 and 0.5, draw nothing, and the page warns only of the clip, under the mask's begin event.
  it.each([
    ['an S that is neither Alpha nor Luminosity', '/S/Foo/G 102 0 R'],
    ['a group whose Subtype is not Form', '/S/Luminosity/G 104 0 R'],
  ])('looks up the clip in force at the gs before it reads %s', (_what, mask) => {
    const page = underBudget(
      {
        content: `q ${TRIANGLE} /M gs 0 0 1 rg 0 0 20 12 re f /H Do /Half gs /H Do Q 0 1 0 rg 18 10 2 2 re f`,
        resources: `/ExtGState<</M<</SMask<<${mask}>>>>/Half<</ca 0.5>>>>/XObject<</H 103 0 R>>`,
        objects: [
          form(102, inSpace('/DeviceGray'), '0.6 g 0 0 20 12 re f', '0 0 20 12'),
          form(103, '/Group<</S/Transparency>>', '1 0 1 rg 2 2 8 8 re f', '0 0 20 12'),
          { number: 104, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', ' ') },
        ],
      },
      LIMITED,
    );
    expect({ pixels: page.pixels, warnings: page.warnings }).toStrictEqual({
      pixels: ONLY_GREEN,
      warnings: [maskLost(1)],
    });
  });

  it('draws nothing of a group at ca 0 under a mask lost with its clip, and warns only of the clip', () => {
    const page = underBudget(
      {
        content: `q ${TRIANGLE} /M gs /Zero gs /H Do Q 0 1 0 rg 18 10 2 2 re f`,
        resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 102 0 R>>>>/Zero<</ca 0>>>>/XObject<</H 103 0 R>>',
        objects: [
          form(102, inSpace('/DeviceGray'), '0.6 g 0 0 20 12 re f', '0 0 20 12'),
          form(103, '/Group<</S/Transparency>>', '1 0 1 rg 2 2 8 8 re f', '0 0 20 12'),
        ],
      },
      LIMITED,
    );
    expect({ pixels: page.pixels, warnings: page.warnings }).toStrictEqual({
      pixels: ONLY_GREEN,
      warnings: [maskLost(1)],
    });
  });

  // With no maxRenderBytes the triangle's clip is built as the mask begins. From maxProcessedBytes 3,962 to 4,118 the processed bytes run out while it is built, and the call ends there, having charged 3,968 to 4,119: running out of the call's budget ends the call rather than losing the paints under the clip. At 3,961 they run out before the clip is built, and at 4,119 after it.
  it.each([
    [3961, 3962],
    [3962, 3968],
    [4075, 4076],
    // The triangle's sides take 43 pieces, 12 rows each and 19 more columns for the slanted one.
    [4076, 4119],
    [4118, 4119],
    [4119, 4179],
  ])('ends the call at maxProcessedBytes %i with max-processed-bytes, having charged %i', (limit, charged) => {
    const result = underBudget(
      {
        content: `q ${TRIANGLE} /M gs 1 0 0 rg 0 0 20 12 re f Q`,
        resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 102 0 R>>>>>>',
        objects: [form(102, inSpace('/DeviceGray'), '0.6 g 0 0 20 12 re f', '0 0 20 12')],
      },
      { maxProcessedBytes: limit },
    );
    const error: unknown = expect.objectContaining({ reason: 'max-processed-bytes' });
    expect(result).toStrictEqual({ error, charged });
    expect(result.error).toBeInstanceOf(ResourceLimitError);
  });
});

describe("the page's resources a mask's group is drawn against", () => {
  // ISO 32000-1:2008, 7.8.3: the 20 mask groups have no Resources, so each is drawn against the page's, inherited from the page tree as the indirect object 150. The document keeps no parsed object (parsedObjectCacheBytes 0), so each read of the page's resources would parse them again and be charged again; they are read once for the call.
  it('reads the inherited page resources once for every mask group with no Resources of its own', () => {
    const masks = Array.from({ length: 20 }, (_, index) => index);
    const page = underBudget(
      {
        content: masks.map(index => `/M${String(index)} gs 0 0 1 rg 0 0 20 12 re f`).join(' '),
        root: '/Resources 150 0 R',
        objects: [
          { number: 150, body: '<</ExtGState 151 0 R/ColorSpace 152 0 R>>' },
          { number: 151, body: `<<${masks.map(index => `/M${String(index)}<</SMask<</S/Luminosity/G 160 0 R/BC[${String((index % 5) / 5)}]>>>>`).join('')}>>` },
          { number: 152, body: '<</DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]>>' },
          form(160, inSpace('/DeviceGray'), '/DefaultGray cs 0.5 sc 0 0 10 12 re f', '0 0 20 12'),
        ],
      },
      {},
      { parsedObjectCacheBytes: 0 },
    );
    expect({ warnings: page.warnings, charged: page.charged }).toStrictEqual({ warnings: [], charged: 729_820 });
  });

  // The page's resources, inherited as object 150, end before their dictionary does, so they cannot be read: the 5 masks set in the annotation's appearance, whose group 160 has no Resources, each fail with soft-mask-group, and their blue fills are drawn unmasked over the whole page, warned of once. The document keeps no parsed object, so each read of 150 would parse it again and be charged again; it is read once for the call, and what reading it threw is given again to each later mask.
  it('reads inherited page resources that cannot be read once for every mask group with no Resources of its own', () => {
    const masks = Array.from({ length: 5 }, (_, index) => index);
    const page = underBudget(
      {
        content: '',
        root: '/Resources 150 0 R',
        annotations: '200 0 R',
        objects: [
          { number: 150, body: '<</ExtGState' },
          { number: 200, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 20 12]/AP<</N 201 0 R>>>>' },
          form(
            201,
            `/Resources<</ExtGState<<${masks.map(index => `/M${String(index)}<</SMask<</S/Luminosity/G 160 0 R>>>>`).join('')}>>>>`,
            masks.map(index => `/M${String(index)} gs 0 0 1 rg 0 0 20 12 re f`).join(' '),
            '0 0 20 12',
          ),
          form(160, inSpace('/DeviceGray'), '0.5 g 0 0 10 12 re f', '0 0 20 12'),
        ],
      },
      {},
      { parsedObjectCacheBytes: 0 },
    );
    expect(page).toStrictEqual({
      pixels: Array.from({ length: 240 }, () => BLUE),
      warnings: [
        maskFailed('160 0 R', 'soft-mask-group'),
        { kind: 'content-unreadable', detail: 'the Resources of the page cannot be read: unexpected keyword endobj' },
      ],
      charged: 48_180,
    });
  });
});
