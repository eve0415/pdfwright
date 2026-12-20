import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A page `width` by `height` points drawn at one pixel a point, with `content` after `prefix`.
const renderRaw = (prefix: string, content: string, width: number, height: number, resources = '', maxRenderBytes?: number): RenderedPage =>
  renderPage(
    loadDocument(textPdfBytes({ pages: [{ content: `${prefix} ${content}`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]`, resources }] })),
    0,
    maxRenderBytes === undefined ? { size: PPI_72 } : { size: PPI_72, maxRenderBytes },
  );

// The page's own device matrix is [1 0 0 -1 0 height], so after the prefix `1 0 0 -1 0 height cm` user space is device space: x right and y down from the top left corner, and each later cm matrix is the whole map from user space to device pixels.
const render = (content: string, width: number, height: number, resources?: string): RenderedPage =>
  renderRaw(`1 0 0 -1 0 ${String(height)} cm`, content, width, height, resources);

// The processed bytes renderPage charges for the page `render` draws.
const spent = (content: string, width: number, height: number): number => {
  const document = loadDocument(
    textPdfBytes({ pages: [{ content: `1 0 0 -1 0 ${String(height)} cm ${content}`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]` }] }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// After this prefix the matrix `2 0 0 1 10 20` set with cm maps user space to device pixels as x' = 2x and y' = y: the prefix times the page's device matrix is [1 0 0 1 -10 -20], which cancels the translation (10, 20).
const renderStretched = (content: string, width: number, height: number): RenderedPage =>
  renderRaw(`1 0 0 -1 -10 ${String(height + 20)} cm 2 0 0 1 10 20 cm`, content, width, height);

// After the device prefix, `1 0 0.5 1 0 0` maps user space to device pixels as x' = x + 0.5y and y' = y.
const renderSheared = (content: string, width: number, height: number): RenderedPage => render(`1 0 0.5 1 0 0 cm ${content}`, width, height);

type Rgba = readonly [red: number, green: number, blue: number, alpha: number];
// Black ink at a coverage from `low` to `high` of 255.
interface Band {
  readonly low: number;
  readonly high: number;
}

// Black ink at coverage c of 255 over paper composites to 255 − c in each channel: compositeSpan's weights are 255c × 255 for the ink and 255 × (65,025 − 255c) for the paper.
const grey = (coverage: number): Rgba => [255 - coverage, 255 - coverage, 255 - coverage, 255];

const LEGEND: ReadonlyMap<string, Rgba> = new Map<string, Rgba>([
  ['.', [255, 255, 255, 255]],
  ['#', grey(255)],
  // A quarter of a pixel: round(255 × 0.25) = round(63.75) = 64.
  ['a', grey(64)],
  // Three quarters: round(191.25) = 191.
  ['b', grey(191)],
  // A half: 127.5 rounds half up to 128.
  ['h', grey(128)],
  ['R', [255, 0, 0, 255]],
  ['B', [0, 0, 255, 255]],
]);

// A pixel token: the symbol whose colour or band the pixel matches, else its four bytes.
const token = (pixel: Rgba, expected: string, legend: ReadonlyMap<string, Rgba | Band>): string => {
  const wanted = legend.get(expected) ?? LEGEND.get(expected);
  if (wanted !== undefined && 'low' in wanted) {
    const [red, green, blue, alpha] = pixel;
    const coverage = 255 - red;
    if (green === red && blue === red && alpha === 255 && coverage >= wanted.low && coverage <= wanted.high) {
      return expected;
    }
  }
  for (const [symbol, colour] of [...LEGEND, ...legend]) {
    if (!('low' in colour) && colour.every((value, index) => value === pixel[index])) {
      return symbol;
    }
  }
  return `[${pixel.join(',')}]`;
};

// The whole page as rows of symbols, each pixel written as the symbol of its colour, or as the band symbol the expected row names there when it lies in that band, or as its four bytes.
const rowsOf = (page: RenderedPage, expected: ReadonlyArray<string>, legend: ReadonlyMap<string, Rgba | Band> = new Map()): Array<string> => {
  const rows: Array<string> = [];
  for (let y = 0; y < page.height; y++) {
    let row = '';
    for (let x = 0; x < page.width; x++) {
      const at = (y * page.width + x) * 4;
      const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(at, at + 4);
      row += token([red, green, blue, alpha], expected[y]?.[x] ?? '', legend);
    }
    rows.push(row);
  }
  return rows;
};

// What a page drew, its warnings and rows, to compare with `clean`.
const drawn = (page: RenderedPage, expected: ReadonlyArray<string>, legend?: ReadonlyMap<string, Rgba | Band>) => ({
  warnings: page.warnings,
  rows: rowsOf(page, expected, legend),
});

const clean = (rows: ReadonlyArray<string>) => ({ warnings: [], rows });

// The stroker flattens a round cap or join into chords whose sagitta is at most PATH_TOLERANCE × 0.18 = 0.018 in the space it strokes in, user space scaled by s, so the chords cut off at most 0.018 × the arc length there, at most half the circumference π × r for the scaled pen radius r, and A / s maps that area to device space with factor det(A) / s².
// Under 2 0 0 1, s = 2, r = 2 and det(A) / s² = 0.5: at most 0.018 × 2π × 0.5 < 0.0566.
const STRETCH_DEFICIT = 0.0566;
// Under 1 0 0.5 1, s² = (2.25 + √(2.25² − 4)) / 2 ≈ 1.6404, so s ≈ 1.2808 = r and det(A) / s² ≈ 0.6096: at most 0.018 × 1.2808π × 0.6096 < 0.0442.
const SHEAR_DEFICIT = 0.0442;

// A round pixel whose exact area is `area` covers at most round(255 × area) of 255, and at least what is left after the chords' deficit; one level more each way for the coverage mode's rounding.
const band = (area: number, deficit: number): Band => ({ low: Math.floor(255 * (area - deficit)) - 1, high: Math.round(255 * area) + 1 });

const big = (zeros: number): string => `1${'0'.repeat(zeros)}.`;

describe('fills', () => {
  // Two squares traced the same way, the inner one inside the outer: the nonzero rule fills the inner square, whose winding number is 2, and the even-odd rule leaves it empty (ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3).
  const SQUARES = '1 0 0 rg 0 0 1 RG 2 w 1 1 10 10 re 4 4 4 4 re';

  it('fills both squares under the nonzero rule with f', () => {
    const expected = [
      '............',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '............',
    ];
    expect(drawn(render(`${SQUARES} f`, 12, 12), expected)).toStrictEqual(clean(expected));
  });

  it('leaves the inner square empty under the even-odd rule with f*', () => {
    const expected = [
      '............',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRR....RRR.',
      '.RRR....RRR.',
      '.RRR....RRR.',
      '.RRR....RRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '.RRRRRRRRRR.',
      '............',
    ];
    expect(drawn(render(`${SQUARES} f*`, 12, 12), expected)).toStrictEqual(clean(expected));
  });

  // ISO 32000-1:2008, 8.5.3.1: B fills and then strokes, so the blue stroke, 2 wide on each square's edge with mitered corners, covers the red fill from 0 to 2 and 10 to 12 around the outer square and from 3 to 5 and 7 to 9 around the inner one.
  it('fills under the nonzero rule and then strokes with B', () => {
    const expected = [
      'BBBBBBBBBBBB',
      'BBBBBBBBBBBB',
      'BBRRRRRRRRBB',
      'BBRBBBBBBRBB',
      'BBRBBBBBBRBB',
      'BBRBBRRBBRBB',
      'BBRBBRRBBRBB',
      'BBRBBBBBBRBB',
      'BBRBBBBBBRBB',
      'BBRRRRRRRRBB',
      'BBBBBBBBBBBB',
      'BBBBBBBBBBBB',
    ];
    expect(drawn(render(`${SQUARES} B`, 12, 12), expected)).toStrictEqual(clean(expected));
  });

  it('fills under the even-odd rule and then strokes with B*', () => {
    const expected = [
      'BBBBBBBBBBBB',
      'BBBBBBBBBBBB',
      'BBRRRRRRRRBB',
      'BBRBBBBBBRBB',
      'BBRBBBBBBRBB',
      'BBRBB..BBRBB',
      'BBRBB..BBRBB',
      'BBRBBBBBBRBB',
      'BBRBBBBBBRBB',
      'BBRRRRRRRRBB',
      'BBBBBBBBBBBB',
      'BBBBBBBBBBBB',
    ];
    expect(drawn(render(`${SQUARES} B*`, 12, 12), expected)).toStrictEqual(clean(expected));
  });
});

describe('fill and stroke as one object', () => {
  // ISO 32000-1:2008, 11.7.4.4: the fill and stroke of B are one object, a knockout group of the two, so the stroke replaces the fill where it covers it rather than compositing over it.
  // A red fill at ca 0.6, byte 153, and a blue stroke at CA 0.3, byte 77, 2 wide on the square x 2 to 6, y 2 to 6, with mitred corners: the stroke covers x 1 to 7 and y 1 to 7, and the fill alone shows at x 3 to 5, y 3 to 5.
  // Over paper the fill alone is (255, 102, 102): 255 × (65,025 − 153 × 255) / 65,025 = 102; the stroke alone is (178, 178, 255): 255 × (65,025 − 77 × 255) / 65,025 = 178.
  // The stroke composited over the fill as a second object, the nearest wrong reading, gives red 255 × 45,390 / 65,025 = 178, green 102 × 45,390 / 65,025 = 71.2 and blue (255 × 19,635 + 102 × 45,390) / 65,025 = 148.2: (178, 71, 148).
  const legend = new Map<string, Rgba>([
    ['f', [255, 102, 102, 255]],
    ['s', [178, 178, 255, 255]],
    ['o', [178, 71, 148, 255]],
  ]);
  const resources = '/ExtGState<</A<</ca 0.6/CA 0.3>>>>';
  const KNOCKOUT = ['........', '.ssssss.', '.ssssss.', '.ssffss.', '.ssffss.', '.ssssss.', '.ssssss.', '........'];

  it('draws the stroke of B over the backdrop where it covers the fill', () => {
    expect(drawn(render('/A gs 1 0 0 rg 0 0 1 RG 2 w 2 2 4 4 re B', 8, 8, resources), KNOCKOUT, legend)).toStrictEqual(clean(KNOCKOUT));
  });

  it('draws f then S as two objects, the stroke composited over the fill', () => {
    const expected = ['........', '.ssssss.', '.soooos.', '.soffos.', '.soffos.', '.soooos.', '.ssssss.', '........'];
    expect(drawn(render('/A gs 1 0 0 rg 0 0 1 RG 2 w 2 2 4 4 re f 2 2 4 4 re S', 8, 8, resources), expected, legend)).toStrictEqual(clean(expected));
  });
});

// An embedded TrueType program whose A is a box of 400 by 400 units, so at 10 points from the origin it covers x 0 to 4 and y 0 to 4.
const BOX_FONT = syntheticTrueType({
  name: 'Box',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 400, box: [0, 0, 400, 400] }],
  characters: [[0x41, 1]],
});
const BOX_FONT_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[400]/FontDescriptor 101 0 R>>' },
  { number: 101, body: '<</Type/FontDescriptor/FontName/Box/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
  { number: 102, body: streamBody('/Filter/ASCIIHexDecode', `${[...BOX_FONT].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`) },
];

// The pixels of a 4 by 4 point page of `content` drawn on transparent black at one pixel a point, each as its four bytes, rows top to bottom.
const transparentPixels = (content: string): Array<Array<Rgba>> => {
  const page = renderPage(
    loadDocument(textPdfBytes({ pages: [{ content, entries: '/CropBox[0 0 4 4]', resources: '/Font<</F1 100 0 R>>' }], objects: BOX_FONT_OBJECTS })),
    0,
    { size: PPI_72, background: 'transparent' },
  );
  return Array.from({ length: page.height }, (_, row) =>
    Array.from({ length: page.width }, (_, column): Rgba => {
      const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray((row * page.width + column) * 4);
      return [red, green, blue, alpha];
    }),
  );
};

describe('fill and stroke as one object under a clip', () => {
  // A red fill and a blue stroke 2 wide, both opaque, on the square x 0 to 4, y 0 to 4, under a clip of x 0 to 1.5: the stroke covers columns 0 and the top and bottom rows, the fill every pixel, and the clip column 0 and half of column 1.
  // ISO 32000-1:2008, 11.7.4.4 and 8.5.4: the knockout of fill and stroke is one object, which the clip cuts once, so where both cover the pixel the clip halves, the stroke alone shows at half alpha, (0, 0, 255, 128); clipping each part before the knockout would leave half the fill under half the stroke, (85, 0, 170, 192).
  const BLUE: Rgba = [0, 0, 255, 255];
  const HALF_BLUE: Rgba = [0, 0, 255, 128];
  const HALF_RED: Rgba = [255, 0, 0, 128];
  const NONE: Rgba = [0, 0, 0, 0];
  const EXPECTED = [
    [BLUE, HALF_BLUE, NONE, NONE],
    [BLUE, HALF_RED, NONE, NONE],
    [BLUE, HALF_RED, NONE, NONE],
    [BLUE, HALF_BLUE, NONE, NONE],
  ];
  const PAINT = '1 0 0 rg 0 0 1 RG 2 w';

  it.each([
    ['a rectangle clip', '0 0 1.5 4 re W n'],
    // A side drawn as a straight cubic makes the clip a mask rather than a rectangle; it covers half of column 1 as the rectangle does.
    ['a clip mask', '0 0 m 1.5 0 l 1.5 0 1.5 4 1.5 4 c 0 4 l h W n'],
  ])('clips the knockout of B once under %s', (_, clip) => {
    expect(transparentPixels(`${clip} ${PAINT} 0 0 4 4 re B`)).toStrictEqual(EXPECTED);
  });

  // The fill of the open line x = 2 encloses no area and covers no pixel, so B draws the stroke alone, x 1 to 3, under the clip x 0 to 2.5, which keeps half of column 2.
  // A fill that encloses no area drawing nothing is a known difference from ISO 32000-1:2008, 10.6.4, whose scan conversion rule would mark the pixels of column 2 that the fill's boundary passes through.
  it('clips the stroke of B alone where its fill covers no pixel, a known difference from ISO 32000-1:2008, 10.6.4', () => {
    const row = [NONE, BLUE, HALF_BLUE, NONE];
    expect(transparentPixels(`0 0 2.5 4 re W n ${PAINT} 2 0 m 2 4 l B`)).toStrictEqual([row, row, row, row]);
  });

  it.each([2, 6])('clips the knockout of a glyph in render mode %i once', mode => {
    expect(transparentPixels(`0 0 1.5 4 re W n ${PAINT} BT /F1 10 Tf ${String(mode)} Tr (A) Tj ET`)).toStrictEqual(EXPECTED);
  });
});

describe('caps under a matrix that stretches x by 2', () => {
  // Under the device prefix alone, 2 0 0 1 10 20 maps (x, y) to (2x + 10, y + 20) with its translation unscaled: the segment (−4, −16) to (−2, −16), 2 wide, covers x 2 to 6 and y 3 to 5.
  it('translates a stroke by the matrix translation, which the pen scale does not scale', () => {
    const expected = ['..........', '..........', '..........', '..####....', '..####....', '..........', '..........', '..........'];
    expect(drawn(render('2 0 0 1 10 20 cm 2 w -4 -16 m -2 -16 l S', 10, 8), expected)).toStrictEqual(clean(expected));
  });

  // The segments (1, 2) to (4, 2) and (6, 5) to (6, 8), 2 wide: the round pen of radius 1 in user space is 2 pixels wide across the vertical segment and 1 pixel tall across the horizontal one (ISO 32000-1:2008, 8.4.3.2).
  const CAPS = '2 w 1 2 m 4 2 l 6 5 m 6 8 l S';

  // ISO 32000-1:2008, 8.4.3.3, Table 54: a butt cap ends the stroke at the end point, so the horizontal segment covers x 2 to 8 and y 1 to 3, and the vertical one x 10 to 14 and y 5 to 8.
  it('ends a butt cap at the end point', () => {
    const expected = [
      '................',
      '..######........',
      '..######........',
      '................',
      '................',
      '..........####..',
      '..........####..',
      '..........####..',
      '................',
      '................',
    ];
    expect(drawn(renderStretched(`0 J ${CAPS}`, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  // A square cap extends the stroke by half its width, 1 in user space: 2 pixels along x and 1 along y.
  it('extends a square cap by half the width in user space', () => {
    const expected = [
      '................',
      '##########......',
      '##########......',
      '................',
      '..........####..',
      '..........####..',
      '..........####..',
      '..........####..',
      '..........####..',
      '................',
    ];
    expect(drawn(renderStretched(`2 J ${CAPS}`, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  // A round cap is a half disc of radius 1 in user space, a half ellipse of radii 2 and 1 in device space.
  // In the quarter of the ellipse (x/2)² + y² ≤ 1 that a pixel's corner centres, the pixel next to the centre holds ∫₀¹ √(1 − x²/4) dx = √3/4 + π/6 ≈ 0.9566 and the next one π/2 − 0.9566 ≈ 0.6142.
  it('ends a round cap in a half disc of user space', () => {
    const legend = new Map([
      ['w', band(0.9566, STRETCH_DEFICIT)],
      ['o', band(0.6142, STRETCH_DEFICIT)],
    ]);
    const expected = [
      '................',
      'ow######wo......',
      'ow######wo......',
      '................',
      '..........owwo..',
      '..........####..',
      '..........####..',
      '..........####..',
      '..........owwo..',
      '................',
    ];
    expect(drawn(renderStretched(`1 J ${CAPS}`, 16, 10), expected, legend)).toStrictEqual(clean(expected));
  });
});

describe('caps under a shear', () => {
  // The same segments under x' = x + 0.5y: each outline is the sheared user-space outline, its vertical sides slanted half a pixel across each row, so a pixel a slanted side crosses from its left edge to its middle, or from its middle to its right edge, is a quarter or three quarters covered.
  const CAPS = '2 w 1 2 m 4 2 l 6 5 m 6 8 l S';

  // The horizontal segment's outline is (1.5, 1), (4.5, 1), (5.5, 3), (2.5, 3) and the vertical one's (7.5, 5), (9.5, 5), (11, 8), (9, 8).
  it('ends a butt cap at the end point', () => {
    const expected = [
      '................',
      '.a##b...........',
      '..b##a..........',
      '................',
      '................',
      '.......a#b......',
      '........b#a.....',
      '........a#b.....',
      '................',
      '................',
    ];
    expect(drawn(renderSheared(`0 J ${CAPS}`, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  // The square caps extend the user-space outlines to x 0 to 5 and y 4 to 9: (0.5, 1), (5.5, 1), (6.5, 3), (1.5, 3) and (7, 4), (9, 4), (11.5, 9), (9.5, 9).
  it('extends a square cap by half the width in user space', () => {
    const expected = [
      '................',
      'a####b..........',
      '.b####a.........',
      '................',
      '.......b#a......',
      '.......a#b......',
      '........b#a.....',
      '........a#b.....',
      '.........b#a....',
      '................',
    ];
    expect(drawn(renderSheared(`2 J ${CAPS}`, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  // Each round pixel's area is the part of the half discs and the body inside the pixel's preimage, the parallelogram x + 0.5y from i to i + 1, y from j to j + 1, which the shear maps with area 1.
  // The disc of the cap at (1, 2) reaches left of x' = 1 in row 1 where √(1 − v²) − 0.5v > 1, for v from −0.8 to 0, so pixel (0, 1) holds ∫(√(1 − v²) − 0.5v − 1) dv = (0.48 + asin 0.8) / 2 + 0.16 − 0.8 ≈ 0.0636; the other areas are the same integral over each pixel, integrated numerically.
  it('ends a round cap in a half disc of user space', () => {
    const legend = new Map([
      ['1', band(0.0636, SHEAR_DEFICIT)],
      ['2', band(0.9718, SHEAR_DEFICIT)],
      ['3', band(0.9818, SHEAR_DEFICIT)],
      ['4', band(0.5536, SHEAR_DEFICIT)],
      ['5', band(0.5354, SHEAR_DEFICIT)],
      ['6', band(0.8637, SHEAR_DEFICIT)],
      ['7', band(0.1718, SHEAR_DEFICIT)],
      ['8', band(0.9536, SHEAR_DEFICIT)],
    ]);
    const expected = [
      '................',
      '12##34..........',
      '.43##21.........',
      '................',
      '.......567......',
      '.......a#b......',
      '........b#a.....',
      '........a#b.....',
      '.........481....',
      '................',
    ];
    expect(drawn(renderSheared(`1 J ${CAPS}`, 16, 10), expected, legend)).toStrictEqual(clean(expected));
  });
});

describe('joins', () => {
  // The path (1, 2), (5, 2), (5, 7), 2 wide with butt caps, turning a right angle at (5, 2).
  const JOIN = '2 w 1 2 m 5 2 l 5 7 l S';

  // ISO 32000-1:2008, 8.4.3.4, Table 55: under x' = 2x the miter fills the outer corner up to (12, 1).
  it('fills a miter join to the corner under the stretch', () => {
    const expected = [
      '..............',
      '..##########..',
      '..##########..',
      '........####..',
      '........####..',
      '........####..',
      '........####..',
      '..............',
    ];
    expect(drawn(renderStretched(`0 j ${JOIN}`, 14, 8), expected)).toStrictEqual(clean(expected));
  });

  // A bevel cuts the corner from (10, 1) to (12, 2): pixel (10, 1) keeps 1 − ∫₀¹ t/2 dt = 0.75 and pixel (11, 1) keeps ∫₁² (1 − t/2) dt = 0.25.
  it('cuts a bevel join across the corner under the stretch', () => {
    const expected = [
      '..............',
      '..########ba..',
      '..##########..',
      '........####..',
      '........####..',
      '........####..',
      '........####..',
      '..............',
    ];
    expect(drawn(renderStretched(`2 j ${JOIN}`, 14, 8), expected)).toStrictEqual(clean(expected));
  });

  // A round join is a disc of radius 1 at the corner, a quarter ellipse of radii 2 and 1 in the corner's two pixels: √3/4 + π/6 and π/2 minus that.
  it('rounds a round join under the stretch', () => {
    const legend = new Map([
      ['w', band(0.9566, STRETCH_DEFICIT)],
      ['o', band(0.6142, STRETCH_DEFICIT)],
    ]);
    const expected = [
      '..............',
      '..########wo..',
      '..##########..',
      '........####..',
      '........####..',
      '........####..',
      '........####..',
      '..............',
    ];
    expect(drawn(renderStretched(`1 j ${JOIN}`, 14, 8), expected, legend)).toStrictEqual(clean(expected));
  });

  // Under x' = x + 0.5y the mitered outline is (1.5, 1), (6.5, 1), (9.5, 7), (7.5, 7), (5.5, 3), (2.5, 3), its slanted sides half a pixel across each row.
  it('fills a miter join to the corner under the shear', () => {
    const expected = ['............', '.a####b.....', '..b####a....', '.....a#b....', '......b#a...', '......a#b...', '.......b#a..', '............'];
    expect(drawn(renderSheared(`0 j ${JOIN}`, 12, 8), expected)).toStrictEqual(clean(expected));
  });

  // The bevel runs from (5.5, 1) to (7, 2), x' = 5.5 + 1.5t across row 1: pixel 5 holds ∫₀^⅓ (0.5 + 1.5t) dt + ⅔ = 11/12, 233.75 of 255, and pixel 6 holds ∫⅓¹ (1.5t − 0.5) dt = ⅓, 85 of 255.
  it('cuts a bevel join across the corner under the shear', () => {
    const legend = new Map([
      ['c', grey(234)],
      ['d', grey(85)],
    ]);
    const expected = ['............', '.a###cd.....', '..b####a....', '.....a#b....', '......b#a...', '......a#b...', '.......b#a..', '............'];
    expect(drawn(renderSheared(`2 j ${JOIN}`, 12, 8), expected, legend)).toStrictEqual(clean(expected));
  });

  // The disc at the corner sheared: pixels 5 and 6 of row 1 hold the parts of the body and the disc inside their preimages, 0.9818 and 0.5536, integrated numerically as for the caps.
  it('rounds a round join under the shear', () => {
    const legend = new Map([
      ['3', band(0.9818, SHEAR_DEFICIT)],
      ['4', band(0.5536, SHEAR_DEFICIT)],
    ]);
    const expected = ['............', '.a###34.....', '..b####a....', '.....a#b....', '......b#a...', '......a#b...', '.......b#a..', '............'];
    expect(drawn(renderSheared(`1 j ${JOIN}`, 12, 8), expected, legend)).toStrictEqual(clean(expected));
  });
});

describe('dashes', () => {
  // ISO 32000-1:2008, 8.4.3.6: the dash [2 1] is measured in user space along each subpath and restarts in each one: on from 0 to 2, 3 to 5 and 6 to 7 along (0, 2) to (7, 2), and from 4 to 6 and 7 to 9 along (7, 4) to (7, 9).
  const DASHED = '[2 1] 0 d 2 w 0 2 m 7 2 l 7 4 m 7 9 l S';

  // Under x' = 2x the horizontal dashes are 4 pixels long at x 0, 6 and 12, and the vertical ones 2 long at y 4 and 7, 4 wide.
  it('measures a dash in user space under the stretch', () => {
    const expected = [
      '................',
      '####..####..##..',
      '####..####..##..',
      '................',
      '............####',
      '............####',
      '................',
      '............####',
      '............####',
      '................',
    ];
    expect(drawn(renderStretched(DASHED, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  // Under x' = x + 0.5y each dash is the sheared user-space dash, a parallelogram whose slanted sides cross half a pixel in each row.
  it('measures a dash in user space under the shear', () => {
    const expected = [
      '................',
      'a#ba#bab........',
      '.b#ab#aba.......',
      '................',
      '........b#a.....',
      '........a#b.....',
      '................',
      '.........a#b....',
      '..........b#a...',
      '................',
    ];
    expect(drawn(renderSheared(DASHED, 16, 10), expected)).toStrictEqual(clean(expected));
  });

  const LINE = '2 w 0 2 m 12 2 l S';

  // ISO 32000-1:2008, 8.4.3.6 does not allow a dash array whose lengths are all 0, so the interpreter ignores [0 0] 0 d and the line stays solid from the initial state.
  it('strokes solid after a dash array of zeros from the initial state', () => {
    const expected = ['............', '############', '############', '............'];
    expect(drawn(render(`[0 0] 0 d ${LINE}`, 12, 4), expected)).toStrictEqual(clean(expected));
  });

  // [3] 0 d is on for 3 and off for 3 from 0, and the ignored [0 0] 0 d after it keeps it.
  it('keeps the dash after a dash array of zeros', () => {
    const expected = ['............', '###...###...', '###...###...', '............'];
    expect(drawn(render(`[3] 0 d [0 0] 0 d ${LINE}`, 12, 4), expected)).toStrictEqual(clean(expected));
  });

  // A phase of 1 starts the pattern 1 into its first dash: on from 0 to 2, 5 to 8 and 11 to 12.
  it('starts the pattern at the phase', () => {
    const expected = ['............', '##...###...#', '##...###...#', '............'];
    expect(drawn(render(`[3] 1 d ${LINE}`, 12, 4), expected)).toStrictEqual(clean(expected));
  });
});

describe('hairlines', () => {
  // ISO 32000-1:2008, 8.4.3.2: a line width of 0 is the thinnest line the device can render, one pixel; without the device prefix y' = 6 − y, so y = 3.5 is the middle of row 2.
  it('strokes a hairline one pixel wide', () => {
    const page = renderRaw('0 w', '1 3.5 m 7 3.5 l S', 8, 6);
    const expected = ['........', '........', '.######.', '........', '........', '........'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // The dash [2 1] is on from 1 to 3 and 4 to 6 along the line.
  it('strokes a dashed hairline one pixel wide', () => {
    const page = renderRaw('0 w [2 1] 0 d', '1 3.5 m 7 3.5 l S', 8, 6);
    const expected = ['........', '........', '.##.##..', '........', '........', '........'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // ISO 32000-1:2008, 8.4.3.6: a zero-length dash with projecting square caps paints a square as wide as the line, oriented along the path; [0 2] puts one at 1.5, 3.5, 5.5 and 7.5 along y = 3.5 (row 2 without the device prefix), each covering one pixel.
  it('paints a square dot one pixel wide for each zero-length dash of a hairline', () => {
    const page = renderRaw('0 w 2 J [0 2] 0 d', '1.5 3.5 m 7.5 3.5 l S', 8, 6);
    const expected = ['........', '........', '.#.#.#.#', '........', '........', '........'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // Under x' = x + 0.5y the user-space direction (−1, 2) of the line from (2.25, 2.5) is vertical on the page, so the square dot of its one zero-length dash, at device (3.5, 2.5), is axis-aligned and covers pixel (3, 2) exactly; a square turned to the user-space direction would cover parts of its neighbours.
  it('orients the square dot of a hairline along the path on the page', () => {
    const page = renderSheared('0 w 2 J [0 100] 0 d 2.25 2.5 m 1.25 4.5 l S', 8, 6);
    const expected = ['........', '........', '...#....', '........', '........', '........'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // ISO 32000-1:2008, 8.5.3.2: a degenerate subpath is painted as a dot only with round caps, and a dash pattern leaves it a dot.
  it('paints the round dot of a degenerate subpath of a dashed hairline as of a solid one', () => {
    const dashed = render('0 w 1 J [1 1] 0 d 3.5 2.5 m 3.5 2.5 l S', 8, 6);
    const solid = render('0 w 1 J 3.5 2.5 m 3.5 2.5 l S', 8, 6);
    expect({ warnings: dashed.warnings, rgba: [...dashed.rgba] }).toStrictEqual({ warnings: [], rgba: [...solid.rgba] });
    expect(rowsOf(dashed, [])).toStrictEqual(['........', '........', '...b....', '........', '........', '........']);
  });

  // Under x' = 2x a dashed hairline along y = 1.5 is dashed in user space, 4 pixels on and 2 off, and a vertical one at x = 2.25 lies in column 4, still one pixel wide rather than two.
  it('keeps a hairline one device pixel wide under the stretch', () => {
    const expected = ['............', '####..####..', '............', '............', '....#.......', '....#.......', '....#.......', '............'];
    expect(drawn(renderStretched('0 w [2 1] 0 d 0 1.5 m 5 1.5 l S [] 0 d 2.25 4 m 2.25 7 l S', 12, 8), expected)).toStrictEqual(clean(expected));
  });
});

// `value` × 10^-zeros for a digit `value`.
const tiny = (value: number, zeros: number): string => `0.${'0'.repeat(zeros - 1)}${String(value)}`;
const angle = (unit: (value: number) => string): string => `${unit(2)} w ${unit(1)} ${unit(2)} m ${unit(5)} ${unit(2)} l ${unit(5)} ${unit(6)} l S`;

describe('stroke scales near the ends of the double range', () => {
  // The right angle (1, 2), (5, 2), (5, 6), 2 wide, written in units of 1e-80 under a matrix scaling by 1e80, and in units of 1e170 under one scaling by 1e-170: the pen scale is the matrix's, and its squares or its determinant, computed directly, would overflow to infinity or underflow to 0.
  const JOINED = ['........', '.#####..', '.#####..', '....##..', '....##..', '....##..', '........'];

  it.each([
    { name: '1e80', content: `${big(80)} 0 0 ${big(80)} 0 0 cm ${angle(value => tiny(value, 80))}` },
    { name: '1e-170', content: `${tiny(1, 170)} 0 0 ${tiny(1, 170)} 0 0 cm ${angle(value => `${String(value)}${'0'.repeat(170)}.`)}` },
  ])('strokes under a matrix scaling by $name as at scale 1', ({ content }) => {
    expect(drawn(render(content, 8, 7), JOINED)).toStrictEqual(clean(JOINED));
  });

  it('strokes the same right angle at scale 1', () => {
    expect(drawn(render(angle(String), 8, 7), JOINED)).toStrictEqual(clean(JOINED));
  });
});

describe('miter limits', () => {
  // The right-angle join of (1, 2), (5, 2), (5, 7), 2 wide: its miter length over the width is √2 (ISO 32000-1:2008, 8.4.3.5), so a limit below √2 bevels it, cutting pixel (5, 1) in half along its diagonal.
  const JOIN = '2 w 1 2 m 5 2 l 5 7 l S';
  const BEVELLED = ['........', '.####h..', '.#####..', '....##..', '....##..', '....##..', '....##..', '........'];
  const MITERED = ['........', '.#####..', '.#####..', '....##..', '....##..', '....##..', '....##..', '........'];

  it.each([
    { limit: '0.5', expected: BEVELLED },
    { limit: '1', expected: BEVELLED },
    { limit: '1.41', expected: BEVELLED },
    { limit: '1.42', expected: MITERED },
  ])('strokes a right angle under the miter limit $limit as at max(1, limit)', ({ limit, expected }) => {
    expect(drawn(render(`${limit} M ${JOIN}`, 8, 8), expected)).toStrictEqual(clean(expected));
  });
});

describe('constant alpha', () => {
  // ISO 32000-1:2008, 11.6.4.4: ca applies to fills and CA to strokes, as bytes round(0.3 × 255) = round(76.5) = 77 and round(0.6 × 255) = 153.
  // compositeSpan over opaque paper or blue: each channel is round((ink × 255α + backdrop × (65,025 − 255α)) / 65,025), so a zero channel is 255 − α over paper, and red over blue is (α, 0, 255 − α).
  it('composites a fill at ca and a stroke at CA over paper and over another colour', () => {
    const legend = new Map<string, Rgba>([
      ['x', [77, 0, 178, 255]],
      ['y', [255, 178, 178, 255]],
      ['z', [153, 0, 102, 255]],
      ['w', [255, 102, 102, 255]],
    ]);
    const page = render('0 0 1 rg 0 0 3 6 re f /GS0 gs 1 0 0 rg 1 0 0 RG 2 1 4 1 re f 2 w 2 4 m 6 4 l S', 6, 6, '/ExtGState<</GS0<</ca 0.3/CA 0.6>>>>');
    const expected = ['BBB...', 'BBxyyy', 'BBB...', 'BBzwww', 'BBzwww', 'BBB...'];
    expect(drawn(page, expected, legend)).toStrictEqual(clean(expected));
  });

  // CA 0.3 alone strokes at byte 77 and leaves the fill after it opaque.
  it('composites a stroke at CA 0.3 and leaves fills opaque', () => {
    const legend = new Map<string, Rgba>([
      ['x', [77, 0, 178, 255]],
      ['y', [255, 178, 178, 255]],
    ]);
    const page = render('0 0 1 rg 0 0 3 6 re f /GS1 gs 1 0 0 RG 2 w 2 2 m 6 2 l S 1 0 0 rg 2 4 4 1 re f', 6, 6, '/ExtGState<</GS1<</CA 0.3>>>>');
    const expected = ['BBB...', 'BBxyyy', 'BBxyyy', 'BBB...', 'BBRRRR', 'BBB...'];
    expect(drawn(page, expected, legend)).toStrictEqual(clean(expected));
  });
});

describe('coverage modes', () => {
  // Two rectangles traced the same way share the left edge x = 1.5, so the left half of pixel 1 has winding number 0 and the right half 2.
  // The overlapping mode applies the rule at each sub-scanline: the nonzero rule covers half of pixel 1, and the even-odd rule leaves pixels 1 and 2, at winding 2, empty.
  // The accumulate mode would sum the winding area first, 2 × 0.5 = 1 in pixel 1, and cover it whole under both rules.
  it('fills two overlapping rectangles by the winding at each sample under the nonzero rule', () => {
    const expected = ['......', '.h###.', '.h###.', '.h###.', '.h###.', '......'];
    expect(drawn(render('1.5 1 3.5 4 re 1.5 1 1.5 4 re f', 6, 6), expected)).toStrictEqual(clean(expected));
  });

  it('fills two overlapping rectangles by the winding at each sample under the even-odd rule', () => {
    const expected = ['......', '...##.', '...##.', '...##.', '...##.', '......'];
    expect(drawn(render('1.5 1 3.5 4 re 1.5 1 1.5 4 re f*', 6, 6), expected)).toStrictEqual(clean(expected));
  });

  // The X (1, 1), (4, 4), (4, 1), (1, 4) crosses itself at (2.5, 2.5), inside pixel (2, 2), whose left quarter winds +1 and right quarter −1: the overlapping mode covers 0.25 + 0.25 = 0.5 of it, where the accumulate mode's signed areas would cancel to 0.
  // The triangles' other pixels are whole or cut in half along their diagonals.
  it('fills both halves of an X whose crossing lies inside a pixel', () => {
    const expected = ['.....', '.h.h.', '.#h#.', '.h.h.', '.....'];
    expect(drawn(render('1 1 m 4 4 l 4 1 l 1 4 l f', 5, 5), expected)).toStrictEqual(clean(expected));
  });
});

describe('edges far outside the page', () => {
  // The half plane below the line from (−1e16, 3) to (1e16, 3) covers rows 3 to 5 of 6 whole.
  it('fills a half plane bounded by a line from x = -1e16 to x = 1e16', () => {
    const page = render(`-${big(16)} 3 m ${big(16)} 3 l ${big(16)} ${big(16)} l -${big(16)} ${big(16)} l f`, 8, 6);
    const expected = ['........', '........', '........', '########', '########', '########'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // The half plane above the line y = x from (−1e17, −1e17) to (1e17, 1e17): pixels right of the diagonal whole, those on it cut in half, half the page in all; 1e17 is exact in a double, and interpolating in doubles would put the line's crossings with the guard box's sides x = −1 and x = 9 both at y = 0, since −1 + 1e17 and 9 + 1e17 round to 1e17.
  it('fills a half plane bounded by a diagonal line with end points at -1e17 and 1e17', () => {
    const page = render(`-${big(17)} -${big(17)} m ${big(17)} ${big(17)} l ${big(17)} -${big(17)} l f`, 8, 8);
    const expected = ['h#######', '.h######', '..h#####', '...h####', '....h###', '.....h##', '......h#', '.......h'];
    expect(drawn(page, expected)).toStrictEqual(clean(expected));
  });

  // A curve from (5, −3) to (1, −3) whose control points lie at y = −1e12, every point above the page, draws as its chord: the rectangle x 1 to 5, y 0 to 4 on the page.
  it('draws a curve whose control points lie at 1e12 outside the page as its chord', () => {
    const curveContent = '5 -3 m 5 -1000000000000 1 -1000000000000 1 -3 c 1 4 l 5 4 l f';
    const chordContent = '5 -3 m 1 -3 l 1 4 l 5 4 l f';
    const curve = render(curveContent, 6, 6);
    const chord = render(chordContent, 6, 6);
    expect([...curve.rgba]).toStrictEqual([...chord.rgba]);
    // The curve is flattened as its chord, one segment, so the two pages differ in charge by what the interpreter charges for reading them, one processed byte per content byte and 16 per recorded point, of which the curve records two more, and by the coverage mode test, a byte for each step and each piece placed in a sweep: 39 for the curve, whose piece it splits to separate it from the lines beside it, and 9 for the chord.
    expect(spent(curveContent, 6, 6) - spent(chordContent, 6, 6)).toBe(curveContent.length - chordContent.length + 2 * 16 + (39 - 9));
    const expected = ['.####.', '.####.', '.####.', '.####.', '......', '......'];
    expect(drawn(curve, expected)).toStrictEqual(clean(expected));
  });
});

// A path of `lines` lines whose points all lie beyond the page's top left corner, so that the guard band would merge them into nothing: a path is refused by the lines and curves it records, 65,536 at most, whatever the guard band would leave of them.
const cornerLines = (lines: number): string =>
  `-10 -10 m ${Array.from({ length: lines }, (_, index) => (index % 2 === 0 ? '-20 -20 l' : '-10 -10 l')).join(' ')}`;
// A path of `count` subpaths, each a point beyond the page's top left corner closed by h: each records no line but adds its closing segment when flattened, so it counts one segment.
const closedPoints = (count: number): string => '-10 -10 m h '.repeat(count);
const refused = (sequence: number) => {
  const detail: unknown = expect.stringContaining(`paint ${String(sequence)} is not drawn`);
  return { kind: 'paint-not-drawn', detail, reason: 'render-path-segments' };
};

describe('paths that cannot be drawn', () => {
  // 1e200 × 1e200 overflows, so the second cm makes the matrix's scale infinite and the rectangle's device coordinates not finite; the fill after Q is drawn.
  it('skips a path with a non-finite device coordinate with one warning and draws the rest', () => {
    const page = render(`q ${big(200)} 0 0 ${big(200)} 0 0 cm ${big(200)} 0 0 ${big(200)} 0 0 cm 0 0 1 1 re f Q 1 1 2 2 re f`, 4, 4);
    const detail: unknown = expect.stringContaining('paint 0 is not drawn');
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail }]);
    expect(rowsOf(page, [])).toStrictEqual(['....', '.##.', '.##.', '....']);
  });

  it.each([
    { name: 'a fill', paint: 'f', sequence: 0 },
    { name: 'a stroke', paint: 'S', sequence: 0 },
    // The clip is built at the next paint, the fill after it.
    { name: 'a clip', paint: 'W n 0 0 4 4 re f', sequence: 1 },
  ])('draws $name of 65,536 recorded lines and refuses one of 65,537 before drawing the rest', ({ paint, sequence }) => {
    const pages = [65_536, 65_537].map(lines => render(`q ${cornerLines(lines)} ${paint} Q 1 1 2 2 re f`, 4, 4));
    expect(pages.map(page => ({ warnings: page.warnings, rows: rowsOf(page, []) }))).toStrictEqual([
      { warnings: [], rows: ['....', '.##.', '.##.', '....'] },
      { warnings: [refused(sequence)], rows: ['....', '.##.', '.##.', '....'] },
    ]);
  });

  it.each([
    { name: 'a fill', paint: 'f', sequence: 0 },
    { name: 'a stroke with round caps', paint: '1 J S', sequence: 0 },
    { name: 'a clip', paint: 'W n 0 0 4 4 re f', sequence: 1 },
  ])('draws $name of 65,536 closed subpaths of one point and refuses one of 65,537 before drawing the rest', ({ paint, sequence }) => {
    // The records of 65,536 subpaths, mapped, projected onto the guard box and flattened, are held at once and take more than the default 32 MiB, so the pages are drawn under 64 MiB, where only the segment limit refuses a paint.
    const pages = [65_536, 65_537].map(count => renderRaw('1 0 0 -1 0 4 cm', `q ${closedPoints(count)} ${paint} Q 1 1 2 2 re f`, 4, 4, '', 64 * 1024 * 1024));
    expect(pages.map(page => ({ warnings: page.warnings, rows: rowsOf(page, []) }))).toStrictEqual([
      { warnings: [], rows: ['....', '.##.', '.##.', '....'] },
      { warnings: [refused(sequence)], rows: ['....', '.##.', '.##.', '....'] },
    ]);
  });

  // The fill is refused before its points are mapped or flattened, so it charges nothing beyond what reading the content charges, which n, of the same length, charges too.
  it('refuses a fill of 65,537 closed subpaths of one point before flattening charges anything', () => {
    expect(spent(`q ${closedPoints(65_537)} f Q`, 4, 4)).toBe(spent(`q ${closedPoints(65_537)} n Q`, 4, 4));
  });

  // ISO 32000-1:2008, 8.4.3.6 allows each length, 1e308 is finite, but the pattern's period 2e308 is not.
  it('skips a stroke whose dash lengths are finite but whose sum is not', () => {
    const page = render(`[${big(308)} ${big(308)}] 0 d 2 w 0 1 m 4 1 l S [] 0 d 0 3 m 4 3 l S`, 4, 4);
    const detail: unknown = expect.stringContaining('paint 0 is not drawn');
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail }]);
    expect(rowsOf(page, [])).toStrictEqual(['....', '....', '####', '####']);
  });
});

// The warnings of a page 100 by 100 that strokes a curve from (50, 50) bulging to y 2,000, far beyond the page, 9 wide with the line join `join`, under `maxRenderBytes`.
const farCurve = (join: number, maxRenderBytes: number): RenderedPage['warnings'] =>
  renderRaw('', `9 w ${String(join)} j 50 50 m 50 2000 2000 2000 2000 50 c S`, 100, 100, '', maxRenderBytes).warnings;

describe('vertices inside a curve', () => {
  // The curve turns almost on the spot near (75, 39.5), which each matrix maps near (60, 60), drawn at 10 pixels a unit along x; there a join at each flattened vertex spikes under miter joins and cuts the turn short under bevel joins (ISO 32000-1:2008, 8.4.3.4 and 8.5.3.2).
  const CURVE = '80 80 m 70 30 80 30 70 60 c S';
  const blank = render('', 120, 150).rgba;

  it.each([
    { pen: 'at least a pixel across', matrix: '10 0 0 -10 -690 455', width: '9' },
    { pen: 'under a pixel across', matrix: '10 0 0 -10 -690 455', width: '0.05' },
    { pen: 'under a pixel across along one axis only', matrix: '10 0 6 -8 -927 376', width: '0.1' },
  ])('strokes a tightly turning curve with a pen $pen alike under each join, solid and dashed', ({ matrix, width }) => {
    for (const dash of ['', '[30 4] 0 d']) {
      const page = (join: number): Uint8ClampedArray => render(`${matrix} cm ${width} w ${String(join)} j ${dash} ${CURVE}`, 120, 150).rgba;
      const round = page(1);
      expect(round).not.toStrictEqual(blank);
      expect([page(0), page(2)]).toStrictEqual([round, round]);
    }
  });

  // The far curve's stroke takes the most while its outline is made rather than while the page's part of it is scanned; at 72 pixels per inch the curve flattens to 256 points, 255 inside it.
  it('takes the records of the vertices inside a curve only under a join that is not round', () => {
    const detail: unknown = expect.stringContaining('paint 0 is not drawn');
    const skipped = [{ kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' }];
    // Under round joins no vertex is marked, and the stroke takes 180,960 bytes at its peak. Under miter joins its outline is the same, and the centre line's marks take 128 and the subpath's lines 32 for each of the 255 vertices: 180,960 + 128 + 255 × 32 = 189,248.
    expect([farCurve(1, 180_960), farCurve(1, 180_959), farCurve(0, 189_248), farCurve(0, 189_247)]).toStrictEqual([[], skipped, [], skipped]);
  });
});
