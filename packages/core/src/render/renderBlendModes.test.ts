import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { rgb } from '../document/color.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { pt } from '../length/length.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

type Pixel = readonly [red: number, green: number, blue: number, alpha: number];

// The standard blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137, in table order.
const MODES = [
  'Normal',
  'Multiply',
  'Screen',
  'Overlay',
  'Darken',
  'Lighten',
  'ColorDodge',
  'ColorBurn',
  'HardLight',
  'SoftLight',
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
] as const;

// The backdrop cb = (0.8, 0.4, 0.2), sRGB (204, 102, 51), and the source cs = (0.4, 0.2, 0.6), sRGB (102, 51, 153): cb's red is above 0.5 and cs's below, so Overlay and HardLight differ, Multiply and Darken differ, and the two colours differ in hue, saturation and luminosity, so that the four non-separable modes give four colours.
const BACKDROP = '0.8 0.4 0.2 rg';
const SOURCE = '0.4 0.2 0.6 rg';

// An ExtGState resource /M<i> for each mode at ca 1, /A<i> for each mode at ca 0.6, and /H, ca 0.6.
const STATES = `/ExtGState<<${MODES.map((mode, index) => `/M${String(index)}<</BM/${mode}/ca 1>>/A${String(index)}<</BM/${mode}/ca 0.6>>`).join('')}/H<</ca 0.6>>>>`;

// The states above and /H5, ca 0.5.
const HALF = `${STATES.slice(0, -2)}/H5<</ca 0.5>>>>`;

const render = (
  content: string,
  { resources = STATES, objects = [], mediaBox = '0 0 16 2' }: { resources?: string; objects?: ReadonlyArray<TestObject>; mediaBox?: string } = {},
  options: RenderPageOptions = {},
): RenderedPage => renderPage(loadDocument(textPdfBytes({ pages: [{ content, resources, mediaBox }], objects })), 0, { size: PPI_72, ...options });

// The pixels of device row `row`, left to right.
const row = (page: RenderedPage, index: number): Array<Pixel> =>
  Array.from({ length: page.width }, (_, column) => {
    const at = (index * page.width + column) * 4;
    const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(at, at + 4);
    return [red, green, blue, alpha];
  });

// A square of one pixel at column `column` of the top row (y 1 to 2) of a page 2 points high, one pixel a point.
const square = (column: number): string => `${String(column)} 1 1 1 re f`;

// A transparency group form numbered `number` over the whole page, with the further group entries `group` and form entries `entries`, whose content is `content`.
const groupForm = (group: string, content: string, entries = '', number = 100): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 16 2]/Group<</S/Transparency${group}>>${entries}`, content),
});

// A page drawn by ContentBuilder: cb over the page, then, under `blendMode`, cs over its middle 2 by 2 points.
const builtPage = (blendMode: 'Normal' | 'Multiply'): RenderedPage => {
  const document = createDocument();
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(4), pt(4)) }).draw(content => {
    content.fillColor(rgb(0.8, 0.4, 0.2));
    content.path(path => path.rect(pt(0), pt(0), pt(4), pt(4)));
    content.fill('nonzero');
    content.graphicsState({ blendMode });
    content.fillColor(rgb(0.4, 0.2, 0.6));
    content.path(path => path.rect(pt(1), pt(1), pt(2), pt(2)));
    content.fill('nonzero');
  });
  return renderPage(loadDocument(document.save().toBytes()), 0, { size: PPI_72 });
};

// The pixel at column 2, row 2.
const centre = (page: RenderedPage): Pixel => {
  const at = (2 * page.width + 2) * 4;
  const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(at, at + 4);
  return [red, green, blue, alpha];
};

describe('blend modes', () => {
  // ISO 32000-1:2008, 11.3.6: over an opaque backdrop αb = 1, so Cr = (1 − αs) cb + αs B(cb, cs), with each component of B from Tables 136 and 137 on the backdrop and source above, rounded once, half up; at αs = 1 the pixel is B(cb, cs), and at ca 0.6, 153 of 255, it is 0.6 B(cb, cs) + 0.4 cb.
  // Multiply, for one: B = cb × cs, so red 255 × 0.8 × 0.4 = 81.6, 82, and at ca 0.6 0.6 × 81.6 + 0.4 × 204 = 130.56, 131. ColorDodge's blue is min(1, 0.2 / (1 − 0.6)) = 0.5, 127.5, 128; SoftLight's red, cs ≤ 0.5, is 0.8 − 0.2 × 0.8 × 0.2 = 0.768, 195.84, 196; Luminosity sets cb to Lum(cs) = 0.304, shifting it by −0.194 to (0.606, 0.206, 0.006).
  it('blends a fill with an opaque backdrop under each standard blend mode, at alpha 1 and at ca 0.6, with no warning', () => {
    const content = [
      `${BACKDROP} 0 0 16 2 re f ${SOURCE}`,
      ...MODES.map((_, index) => `/M${String(index)} gs ${square(index)} /A${String(index)} gs ${String(index)} 0 1 1 re f`),
    ].join(' ');
    const page = render(content);
    expect([row(page, 0), row(page, 1), page.warnings]).toStrictEqual([
      [
        [102, 51, 153, 255],
        [82, 20, 31, 255],
        [224, 133, 173, 255],
        [194, 41, 61, 255],
        [102, 51, 51, 255],
        [204, 102, 153, 255],
        [255, 128, 128, 255],
        [128, 0, 0, 255],
        [163, 41, 92, 255],
        [196, 65, 64, 255],
        [102, 51, 102, 255],
        [143, 112, 143, 255],
        [164, 87, 240, 255],
        [178, 110, 76, 255],
        [151, 100, 202, 255],
        [155, 53, 2, 255],
      ],
      [
        [143, 71, 112, 255],
        [131, 53, 39, 255],
        [216, 120, 124, 255],
        [198, 65, 57, 255],
        [143, 71, 51, 255],
        [204, 102, 112, 255],
        [235, 117, 97, 255],
        [158, 41, 20, 255],
        [180, 65, 75, 255],
        [199, 80, 59, 255],
        [143, 71, 82, 255],
        [167, 108, 106, 255],
        [180, 93, 165, 255],
        [189, 107, 66, 255],
        [172, 101, 142, 255],
        [174, 72, 21, 255],
      ],
      [],
    ]);
  });

  // 11.3.6: an opaque source over a backdrop of alpha αb = 0.6, 153 of 255, gives Cr = (1 − αb) cs + αb B(cb, cs) at alpha 1, so the backdrop's alpha weights the blend: Multiply's red is 0.4 × 102 + 0.6 × 81.6 = 89.76, 90, where the blend alone gives 82 and Normal 102.
  it('weights the blend by the alpha of a backdrop on a transparent page', () => {
    const content = [`/H gs ${BACKDROP} 0 0 16 2 re f ${SOURCE}`, ...MODES.map((_, index) => `/M${String(index)} gs ${square(index)}`)].join(' ');
    const page = render(content, {}, { background: 'transparent' });
    expect(row(page, 0)).toStrictEqual([
      [102, 51, 153, 255],
      [90, 33, 80, 255],
      [175, 100, 165, 255],
      [157, 45, 98, 255],
      [102, 51, 92, 255],
      [163, 82, 153, 255],
      [194, 97, 138, 255],
      [117, 20, 61, 255],
      [139, 45, 116, 255],
      [158, 60, 99, 255],
      [102, 51, 122, 255],
      [126, 88, 147, 255],
      [139, 73, 205, 255],
      [148, 87, 107, 255],
      [132, 81, 183, 255],
      [134, 52, 62, 255],
    ]);
  });

  // 11.3.6: over a backdrop of alpha 0 the blend has no weight, so a fill on a transparent page is its own colour under any mode; on paper too, since the page group is isolated and composited onto the paper only at the end (11.4.7), where blending with white would turn Screen, Lighten and Difference, among others, to other colours.
  it.each(['transparent', 'paper'] as const)('draws a fill where nothing lies below it in its own colour under every mode, on a %s page', background => {
    const page = render([SOURCE, ...MODES.map((_, index) => `/M${String(index)} gs ${square(index)}`)].join(' '), {}, { background });
    expect(row(page, 0)).toStrictEqual(MODES.map((): Pixel => [102, 51, 153, 255]));
  });

  // ISO 32000-1:2008, 11.7.4.4: B paints its fill and its stroke as one object, so under Multiply each is blended with the backdrop, not the stroke with the fill below it. The stroke of width 2 along the sides x = 4 and x = 12 of the rectangle 4 -1 8 4 covers columns 3 to 4 and 11 to 12 whole, and the fill alone columns 5 to 10; the red stroke (1, 0, 0) multiplies cb to (204, 0, 0), and the fill cs to (82, 20, 31).
  it('blends a fill and stroke painted together as one object', () => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /M1 gs ${SOURCE} 1 0 0 RG 2 w 4 -1 8 4 re B`);
    expect(row(page, 0)).toStrictEqual([
      [204, 102, 51, 255],
      [204, 102, 51, 255],
      [204, 102, 51, 255],
      [204, 0, 0, 255],
      [204, 0, 0, 255],
      [82, 20, 31, 255],
      [82, 20, 31, 255],
      [82, 20, 31, 255],
      [82, 20, 31, 255],
      [82, 20, 31, 255],
      [82, 20, 31, 255],
      [204, 0, 0, 255],
      [204, 0, 0, 255],
      [204, 102, 51, 255],
      [204, 102, 51, 255],
      [204, 102, 51, 255],
    ]);
  });

  // An image's samples are blended as a fill's colour is: one DeviceRGB sample cs placed on column 3 under Multiply gives (82, 20, 31).
  it('blends the samples of an image', () => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /M1 gs q 1 0 0 1 3 1 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID f3\u0099 EI Q`);
    expect(row(page, 0).slice(2, 5)).toStrictEqual([
      [204, 102, 51, 255],
      [82, 20, 31, 255],
      [204, 102, 51, 255],
    ]);
  });

  // The library's own writer sets /BM through ContentBuilder.graphicsState: Multiply of cs over cb is (82, 20, 31), where Normal gives cs, (102, 51, 153).
  it('blends what ContentBuilder writes under blendMode', () => {
    const normal = builtPage('Normal');
    const multiply = builtPage('Multiply');
    expect([centre(normal), normal.warnings, centre(multiply), multiply.warnings]).toStrictEqual([[102, 51, 153, 255], [], [82, 20, 31, 255], []]);
  });
});

describe('blend modes in transparency groups', () => {
  // ISO 32000-1:2008, 11.4.8: a non-isolated group's content is composited onto the group's backdrop, so Multiply inside it multiplies cb: the group's buffer holds (82, 20, 31) at group alpha 1, and composited at ca 0.5, q = 128 of 255, onto cb its result is (1 − q) cb + q (82, 20, 31) = (142.8, 60.8, 41.0), so (143, 61, 41).
  // An isolated group (11.4.5) multiplies a transparent backdrop, which leaves cs, and composites cs at q: (153, 76, 102), which is also what drawing Multiply as Normal gives.
  it.each([
    ['a non-isolated', '/I false', [143, 61, 41, 255]],
    ['an isolated', '/I true', [153, 76, 102, 255]],
  ] as const)('blends a Multiply fill inside %s group at ca 0.5 with the backdrop the group gives it', (_name, isolation, expected) => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`, {
      resources: `${HALF}/XObject<</G 100 0 R>>`,
      objects: [groupForm(isolation, `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`)],
    });
    expect([row(page, 0).slice(2, 5), page.warnings]).toStrictEqual([[[204, 102, 51, 255], expected, [204, 102, 51, 255]], []]);
  });

  // The group's box is the page's 32 pixels: its buffer is granted with 13 bytes a pixel, 1,024 for its record and 1,288 for a fill's records, 2,728 bytes, and taking in its backdrop reserves 4 bytes a pixel more beside the 4 its buffer holds and the 1,024 of its record, with the same 9 a pixel and 1,288 still free, so 17 × 32 + 2,312 = 2,856 bytes. One byte less blends the fill with the group's own content, as an isolated group would, with one warning.
  it.each([
    [2856, [143, 61, 41, 255], []],
    [
      2855,
      [153, 76, 102, 255],
      [
        {
          kind: 'transparency-approximated',
          detail:
            "the paints in a non-isolated transparency group are blended with the group's own content alone, not with what lies below the group, since its buffer would pass maxRenderBytes with the group alpha it takes in its backdrop with",
          reason: 'max-render-bytes',
        },
      ],
    ],
  ] as const)(
    'takes in the backdrop of a non-isolated group at maxRenderBytes %d only where the render memory grants its group alpha',
    (maxRenderBytes, expected, warnings) => {
      const page = render(
        `${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`,
        { resources: `${HALF}/XObject<</G 100 0 R>>`, objects: [groupForm('/I false', `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`)] },
        { maxRenderBytes },
      );
      expect([row(page, 0)[3], page.warnings]).toStrictEqual([expected, warnings]);
    },
  );

  // Under maxHeldBytes the same group alpha is granted at 5,525 bytes, beside what the call holds; one byte less blends the fill with the group's own content, with the warning naming maxHeldBytes.
  it.each([
    [5525, [143, 61, 41, 255], []],
    [5524, [153, 76, 102, 255], [{ kind: 'transparency-approximated', reason: 'max-held-bytes', named: true }]],
  ] as const)(
    'takes in the backdrop of a non-isolated group at maxHeldBytes %d only where the ledger grants its group alpha',
    (maxHeldBytes, expected, warnings) => {
      const page = render(
        `${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`,
        { resources: `${HALF}/XObject<</G 100 0 R>>`, objects: [groupForm('/I false', `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`)] },
        { maxHeldBytes },
      );
      expect([
        row(page, 0)[3],
        page.warnings.map(({ kind, reason, detail }) => ({
          kind,
          reason,
          named: detail.endsWith('since its buffer would pass maxHeldBytes with the group alpha it takes in its backdrop with'),
        })),
      ]).toStrictEqual([expected, warnings]);
    },
  );

  // G and H are non-isolated groups at ca 0.5, H inside G, each holding a Multiply fill at ca 1, H's on column 3 and G's, after H ends, on column 8; q is 128 of 255. Readying H's fill takes in G's backdrop first, which maxRenderBytes refuses here, so H's fill multiplies a transparent backdrop and gives cs, which H composites into G at q and G onto cb at q: (178, 89, 77). Once H's buffer is released the memory would grant G's group alpha, but a group refused its backdrop never takes it in, so G's own fill on column 8 also multiplies a transparent backdrop and gives cs, which G composites onto cb at q, (1 − q) cb + q cs = (153, 76, 102), where taking it in would give (1 − q) cb + q (82, 20, 31) = (143, 61, 41).
  // The box of each group is the page's 32 pixels. 3,900 bytes grants both buffers but not G's group alpha beside them, which needs the two buffers and their records, 2 × (4 × 32 + 1,024) = 2,304 bytes, and the group alpha with 9 bytes a pixel and 1,288 bytes still free, 13 × 32 + 1,288 = 1,704 bytes, 4,008 bytes in all; beside G's buffer alone it fits.
  it('never takes in the backdrop of a group whose backdrop was refused, after memory is released inside it', () => {
    const page = render(
      `${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`,
      {
        resources: `${HALF}/XObject<</G 100 0 R>>`,
        objects: [
          groupForm('/I false', `/H5 gs /H Do /M1 gs ${SOURCE} ${square(8)}`, `/Resources<<${HALF}/XObject<</H 101 0 R>>>>`),
          groupForm('/I false', `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`, 101),
        ],
      },
      { maxRenderBytes: 3900 },
    );
    expect([row(page, 0)[3], row(page, 0)[8], page.warnings.map(({ kind, reason }) => [kind, reason])]).toStrictEqual([
      [178, 89, 77, 255],
      [153, 76, 102, 255],
      [['transparency-approximated', 'max-render-bytes']],
    ]);
  });

  // An isolated group at alpha 1 under Normal takes a buffer, granted at 13 × 32 + 2,312 = 2,728 bytes for the page's 32 pixels (11.4.5). One byte less draws it directly, which gives the same pixels while nothing inside it blends, so nothing is warned of; a Multiply fill inside it then blends with cb below the group, (82, 20, 31) where the group's own transparent backdrop leaves cs, with one warning.
  it.each([
    ['a Normal fill', 2728, `${SOURCE} ${square(3)}`, [102, 51, 153, 255], []],
    ['a Normal fill', 2727, `${SOURCE} ${square(3)}`, [102, 51, 153, 255], []],
    ['a Multiply fill', 2728, `/M1 gs ${SOURCE} ${square(3)}`, [102, 51, 153, 255], []],
    [
      'a Multiply fill',
      2727,
      `/M1 gs ${SOURCE} ${square(3)}`,
      [82, 20, 31, 255],
      [
        {
          kind: 'transparency-approximated',
          detail:
            'the transparency group 100 0 R is drawn directly, since its buffer would pass maxRenderBytes, so what is blended inside it is blended with what lies below it',
          reason: 'max-render-bytes',
        },
      ],
    ],
  ] as const)('draws an isolated group at alpha 1 holding %s at maxRenderBytes %d', (_name, maxRenderBytes, content, expected, warnings) => {
    const page = render(
      `${BACKDROP} 0 0 16 2 re f /G Do`,
      { resources: `${STATES}/XObject<</G 100 0 R>>`, objects: [groupForm('/I true', content, `/Resources<<${STATES}>>`)] },
      { maxRenderBytes },
    );
    expect([row(page, 0)[3], page.warnings]).toStrictEqual([expected, warnings]);
  });

  // Under maxHeldBytes the same buffer is granted at 5,321 bytes, beside what the call holds; one byte less draws the group directly, so that the Multiply fill blends with cb, with the warning naming maxHeldBytes.
  it.each([
    [5321, [102, 51, 153, 255], []],
    [5320, [82, 20, 31, 255], [{ kind: 'transparency-approximated', reason: 'max-held-bytes', named: true }]],
  ] as const)('draws an isolated group at alpha 1 holding a Multiply fill at maxHeldBytes %d', (maxHeldBytes, expected, warnings) => {
    const page = render(
      `${BACKDROP} 0 0 16 2 re f /G Do`,
      { resources: `${STATES}/XObject<</G 100 0 R>>`, objects: [groupForm('/I true', `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`)] },
      { maxHeldBytes },
    );
    expect([
      row(page, 0)[3],
      page.warnings.map(({ kind, reason, detail }) => ({
        kind,
        reason,
        named: detail.startsWith('the transparency group 100 0 R is drawn directly, since its buffer would pass maxHeldBytes, so '),
      })),
    ]).toStrictEqual([expected, warnings]);
  });

  // A group drawn under Multiply at alpha 1 is composited as a unit, its Normal fill cs blended with cb: (82, 20, 31), where drawing it directly would give cs.
  it.each(['/I false', '/I true'])('blends a group drawn at alpha 1 under Multiply as a unit (%s)', isolation => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /M1 gs /G Do`, {
      resources: `${STATES}/XObject<</G 100 0 R>>`,
      objects: [groupForm(isolation, `${SOURCE} ${square(3)}`)],
    });
    expect([row(page, 0).slice(2, 5), page.warnings]).toStrictEqual([
      [
        [204, 102, 51, 255],
        [82, 20, 31, 255],
        [204, 102, 51, 255],
      ],
      [],
    ]);
  });

  // 11.4.8: a non-isolated group under Multiply whose content is a Screen fill at ca 0.6. Inside it, the fill screens cb: 0.4 cb + 0.6 Screen(cb, cs) = (216, 120, 124) at group alpha 0.6. At the group's end the backdrop is removed, C = Cn + (Cn − C0)(α0 / αgn − α0) = (224, 132, 172.67), which is Screen(cb, cs) up to the buffer's rounding, and that colour is multiplied onto cb at 0.6: 0.4 cb + 0.6 × cb × C = (189, 72, 41).
  it('removes the backdrop from a non-isolated group before blending the group under its own mode', () => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /M1 gs /G Do`, {
      resources: `${STATES}/XObject<</G 100 0 R>>`,
      objects: [groupForm('/I false', `/A2 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`)],
    });
    expect([row(page, 0).slice(2, 5), page.warnings]).toStrictEqual([
      [
        [204, 102, 51, 255],
        [189, 72, 41, 255],
        [204, 102, 51, 255],
      ],
      [],
    ]);
  });

  // A non-isolated group at ca 0.5 inside another at ca 0.5, the inner one holding a Multiply fill: both take in their backdrops, the outer one first, so the fill multiplies cb, (82, 20, 31); the inner group gives the outer (1 − q) cb + q (82, 20, 31) = (143, 61, 41), and the outer gives the page (1 − q) cb + q (143, 61, 41) = (173, 81, 46), q being 128 of 255.
  it('gives a nested non-isolated group the backdrop of every group around it', () => {
    const page = render(`${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`, {
      resources: `${HALF}/XObject<</G 100 0 R>>`,
      objects: [
        groupForm('', '/H5 gs /Inner Do', `/Resources<<${HALF}/XObject<</Inner 101 0 R>>>>`),
        groupForm('', `/M1 gs ${SOURCE} ${square(3)}`, `/Resources<<${STATES}>>`, 101),
      ],
    });
    expect([row(page, 0).slice(2, 5), page.warnings]).toStrictEqual([
      [
        [204, 102, 51, 255],
        [173, 81, 46, 255],
        [204, 102, 51, 255],
      ],
      [],
    ]);
  });
});

describe('blend modes and omitColorants', () => {
  // X is a Separation space whose colorant name, Spot, is the indirect object 125, so a paint in X is left out only where its space is resolved.
  const resources = `${HALF}/ColorSpace<</X[/Separation 125 0 R/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>/XObject<</G 100 0 R>>`;
  // A non-isolated group at ca 0.5 over cb, holding two overlapping Normal fills at ca 0.6 and then, under Multiply, `last`.
  const page = (last: string, maxRenderBytes: number): RenderedPage =>
    render(
      `${BACKDROP} 0 0 16 2 re f /H5 gs /G Do`,
      {
        resources,
        objects: [
          groupForm('/I false', `/H gs ${SOURCE} 2 0 6 2 re f 0.2 0.6 0.4 rg 4 0 6 2 re f /M1 gs ${last}`, `/Resources<<${resources}>>`),
          { number: 125, body: '/Spot' },
        ],
      },
      { omitColorants: ['Spot'], maxRenderBytes },
    );

  // A Multiply fill left out as its space is resolved leaves the group as if the page did not paint it: the group never takes in its backdrop, so its pixels are those of the page without the fill, and at 2,855 bytes, where its group alpha would be refused, it raises no warning. Drawn, the same fill would make the group take in its backdrop.
  it.each([33_554_432, 2855])('leaves a group as without a Multiply fill left out as its space is resolved, at maxRenderBytes %d', maxRenderBytes => {
    const leftOut = page('/X cs 1 scn 0 0 16 2 re f', maxRenderBytes);
    const without = page('', maxRenderBytes);
    expect([[...leftOut.rgba], leftOut.warnings]).toStrictEqual([[...without.rgba], without.warnings]);
  });
});
