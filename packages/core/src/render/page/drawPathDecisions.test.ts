import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// After the prefix `1 0 0 -1 0 height cm`, user space is device space: x right and y down from the top left corner, and each later cm matrix is the whole map from user space to device pixels.
const document = (content: string, width: number, height: number, resources = '') =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: `1 0 0 -1 0 ${String(height)} cm ${content}`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]`, resources }],
    }),
  );

const render = (content: string, width: number, height: number, resources?: string): RenderedPage =>
  renderPage(document(content, width, height, resources), 0, { size: PPI_72 });

// The processed bytes renderPage charges for the page `render` draws.
const spent = (content: string, width: number, height: number, resources = ''): number => {
  const loaded = document(content, width, height, resources);
  const budget = createBudget([loaded]);
  budget.run(() => renderPage(loaded, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

const SYMBOLS = new Map<string, readonly [number, number, number]>([
  ['.', [255, 255, 255]],
  ['#', [0, 0, 0]],
  ['R', [255, 0, 0]],
  ['B', [0, 0, 255]],
  // Black at coverage c of 255 over paper is 255 - c in each channel: a half is 255 - 128 = 127.
  ['h', [127, 127, 127]],
]);

// The page as rows of symbols, each pixel written as the symbol of its opaque colour, else as its four bytes.
const rowsOf = (page: RenderedPage, symbols: ReadonlyMap<string, readonly [number, number, number]> = SYMBOLS): Array<string> =>
  Array.from({ length: page.height }, (_, y) =>
    Array.from({ length: page.width }, (_, x) => {
      const pixel = [...page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)];
      const found = [...symbols].find(([, colour]) => pixel[3] === 255 && colour.every((value, index) => value === pixel[index]));
      return found === undefined ? `[${pixel.join(',')}]` : found[0];
    }).join(''),
  );

const pixel = (page: RenderedPage, x: number, y: number): Array<number> => [...page.rgba.subarray((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)];

const EXT_GSTATE = '/ExtGState<</Clear<</CA 0>>/NoFill<</ca 0/CA 0.5>>/Nothing<</ca 0/CA 0>>/NoFillOnly<</ca 0>>>>';

describe('the reach of a stroke that decides whether it is culled', () => {
  it('draws a square cap past the end of a line whose control box lies left of the page, under a miter limit of 1', () => {
    // The line from (-62, 0) to (-12, 50) is 20 wide with square caps, so its stroke reaches 10 × √2 = 14.14 from the control box: the box's right side -12 + 14.14 = 2.14 is inside the page.
    // The cap at (-12, 50) extends 10 along the direction (1, 1) / √2 to the end edge from (2.14, 50) to (-4.93, 57.07) and (-4.93, 42.93), so with the side edge from (-4.93, 42.93) to (2.14, 50) the page's pixels (0, 49) and (0, 50) lie wholly within it, and the pixels from column 3 on lie beyond its corner at x = 2.14.
    // A miter limit of 1 must still reach √2 times the half width, since the join of the cap's outline is a square corner; a reach of half the width, 10, would give -2 and cull it.
    const page = render('20 w 2 J 1 M -62 0 m -12 50 l S', 30, 80);
    expect([pixel(page, 0, 49), pixel(page, 0, 50), pixel(page, 3, 49), pixel(page, 3, 50)]).toStrictEqual([
      [0, 0, 0, 255],
      [0, 0, 0, 255],
      [255, 255, 255, 255],
      [255, 255, 255, 255],
    ]);
  });

  it('draws the miter that a miter limit of 25 allows into the page from a vertex left of it', () => {
    // The polyline from (-60, 38) through (-20, 40) to (-60, 42) turns at the vertex through an angle whose half has sine 2 / √(40² + 2²) = 0.0499, so its miter ratio is 1 / 0.0499 = 20.05, under the limit of 25: the 20 wide line's miter reaches 10 × 20.05 = 200 right of the vertex.
    // The miter is 9 either side of y = 40 at x = 0 and narrows by 0.05 a pixel to 7.5 at x = 30: rows 33 to 46, which lie in y 33 to 47, are wholly inside and rows 0 to 29 and 50 to 79 are beyond y = 40 ± 9.03.
    // The control box's right side is -20 and the reach 10 × 25 = 250 from it; a reach of 10 × √2 = 14.14 would cull the stroke.
    const rows = rowsOf(render('20 w 0 j 25 M -60 38 m -20 40 l -60 42 l S', 30, 80));
    const paper = '.'.repeat(30);
    const ink = '#'.repeat(30);
    expect([rows.slice(0, 30), rows.slice(33, 47), rows.slice(50)]).toStrictEqual([
      Array.from({ length: 30 }, () => paper),
      Array.from({ length: 14 }, () => ink),
      Array.from({ length: 30 }, () => paper),
    ]);
  });
});

// The guard box of a 6 by 6 page is x and y from -1 to 7. A line is culled when the stroke's reach from the control box leaves it beyond that box, and a culled stroke charges what the same content ended by n charges.
describe('the cull of strokes beyond the guard box', () => {
  const SIDES = [
    { side: 'left', at: (value: string) => `${value} 2 m ${value} 4 l` },
    { side: 'right', at: (value: string) => `${value} 2 m ${value} 4 l` },
    { side: 'top', at: (value: string) => `2 ${value} m 4 ${value} l` },
    { side: 'bottom', at: (value: string) => `2 ${value} m 4 ${value} l` },
  ] as const;
  // How far past the guard side the line lies, with the stroke's line state, in a distance that is drawn and in one that is culled: a pen thinner than a pixel reaches as a pen one pixel across does, 0.5 × 10 = 5 with the default miter join and limit 10, and 0.5 × √2 = 0.7071 with a round join, which 0.6875 is inside and 0.75 beyond; a 2 wide line with the default miter limit 10 reaches 10; a 2 wide line with a round join, or a miter limit under √2, reaches √2 = 1.4142, which 1.4 is inside and 1.5 beyond.
  const KINDS = [
    { kind: 'a hairline', state: '0 w', drawn: 5, culled: 5.0625 },
    { kind: 'a line 0.001 wide', state: '0.001 w', drawn: 5, culled: 5.0625 },
    { kind: 'a hairline with a round join', state: '0 w 1 j', drawn: 0.6875, culled: 0.75 },
    { kind: 'a 2 wide miter join under the default limit', state: '2 w', drawn: 10, culled: 10.0625 },
    { kind: 'a 2 wide round join', state: '2 w 1 j', drawn: 1.4, culled: 1.5 },
    { kind: 'a 2 wide miter join under a limit of 1', state: '2 w 1 M', drawn: 1.4, culled: 1.5 },
  ] as const;

  // The coordinate of a line `distance` past a guard side, as a number of equal width for every distance of one kind.
  const coordinate = (side: (typeof SIDES)[number]['side'], distance: number): string => {
    const value = side === 'left' || side === 'top' ? -1 - distance : 7 + distance;
    return value.toFixed(4);
  };

  it.each(SIDES.flatMap(side => KINDS.map(kind => ({ ...side, ...kind }))))(
    'charges a line of $kind past the $side side at its reach and nothing beyond it',
    ({ side, at, state, ...rest }) => {
      const paint = (distance: number, operator: string): number => spent(`${state} ${at(coordinate(side, distance))} ${operator}`, 6, 6);
      const { drawn, culled } = rest;
      expect([paint(drawn, 'S') > paint(drawn, 'n'), paint(culled, 'S') === paint(culled, 'n')]).toStrictEqual([true, true]);
    },
  );
});

// A page of `width` by `height` in its own user space, y up, with `content` drawn `shift` to the right of where it is written.
const shifted = (
  content: string,
  width: number,
  height: number,
  shift: number,
  resources = '',
  objects: ReadonlyArray<{ number: number; body: string }> = [],
): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content: `1 0 0 1 ${String(shift)} 0 cm ${content}`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]`, resources }],
        objects,
      }),
    ),
    0,
    { size: PPI_72 },
  );

// The bytes of the page's pixels in columns `left` to `left + width - 1`, row by row.
const columns = (page: RenderedPage, left: number, width: number): Array<Array<number>> =>
  Array.from({ length: page.height }, (_, y) => [...page.rgba.subarray((y * page.width + left) * 4, (y * page.width + left + width) * 4)]);

describe('the control box of a stroke that decides whether it is culled', () => {
  it('draws a stroked cubic whose end points lie left of the page and whose control points reach onto it, as a wider page that holds the whole curve draws it', () => {
    // The curve from (-30, 2) through the control points (40, 2) and (40, 28) to (-30, 28) reaches x = (-30 + 3 × 40 + 3 × 40 - 30) / 8 = 22.5 at t = 1/2, where y = 15 and it runs vertically. Its end points lie 30 left of the page, beyond the reach of a 1 wide stroke, so only the control points put its box on the page.
    // Drawn 40 to the right on a page 70 wide, the whole curve is on the page, and columns 40 to 69 there are the 30 columns of the narrow page.
    // Row 14, y 15 to 16, holds the curve between x 22.36 and 22.5, so the 1 wide stroke covers at least 0.86 of pixel 22 there: 255 - 0.86 × 255 = 36 at most.
    const content = '1 w 0 g -30 2 m 40 2 40 28 -30 28 c S';
    const page = shifted(content, 30, 30, 0);
    expect([page.warnings, columns(page, 0, 30)]).toStrictEqual([[], columns(shifted(content, 70, 30, 40), 40, 30)]);
    expect(pixel(page, 22, 14)[0]).toBeLessThanOrEqual(36);
  });

  it('draws a stroked glyph whose on-curve points lie left of the page and whose control point reaches onto it, as a wider page that holds the whole glyph draws it', () => {
    // The TrueType contour (0, 0) on, (3000, 500) off, (0, 1000) on, in 1,000 units to the em at 10 points and moved 8 left, is the quadratic from (-8, 0) through (22, 5) to (-8, 10): y = 10t and x = -8 + 6y - 0.6y², which reaches x = 7 at y = 5. Its on-curve points lie 8 left of the page, beyond the reach of a 1 wide stroke with round joins, √2 / 2, so only the control point puts its box on the page; a miter join's reach of 5 would put the on-curve points' box on the page by itself.
    // In row 1, y 4 to 5, the curve runs from x 6.4 to 7 and the stroke covers more than half of pixel 6: at y = 5 its band is x 6.5 to 7.5, and lower down it lies further left and is wider across, so the pixel is darker than 255 / 2.
    const program = syntheticTrueType({
      name: 'Reach',
      glyphs: [
        { advance: 500 },
        {
          advance: 1000,
          box: [0, 0, 1500, 1000],
          contours: [
            [
              [0, 0, true],
              [3000, 500, false],
              [0, 1000, true],
            ],
          ],
        },
      ],
      characters: [[0x41, 1]],
      unitsPerEm: 1000,
    });
    const objects = [
      {
        number: 100,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Reach/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[1000]/FontDescriptor 101 0 R>>',
      },
      { number: 101, body: '<</Type/FontDescriptor/FontName/Reach/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
      { number: 102, body: streamBody('/Filter/ASCIIHexDecode', `${[...program].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`) },
    ];
    const content = '1 w 1 j 0 G BT /F1 10 Tf 1 Tr -8 0 Td (A) Tj ET';
    const resources = '/Font<</F1 100 0 R>>';
    const page = shifted(content, 10, 6, 0, resources, objects);
    expect([page.warnings, columns(page, 0, 10)]).toStrictEqual([[], columns(shifted(content, 20, 6, 10, resources, objects), 10, 10)]);
    expect(pixel(page, 6, 1)[0]).toBeLessThan(128);
  });
});

describe('a path flattened from its recorded points', () => {
  it('flattens a clip path of more than 1,024 segments with a point far outside the guard box through the guard band, so that its edges stay exact', () => {
    // The first edge runs from (-10^15, -10^15 + 14.7) to (10^15, 10^15 + 15.3), the line y = x + 15; the path then runs to (10^15, -10^15) and back along 1,100 points below the page, near y = -5, so that on the page the clip is everything below the line.
    // The line crosses each pixel it meets from corner to corner, so the fill under the clip covers that pixel by exactly half, 255 - 128 = 127, and every other pixel wholly or not at all: in row r, y 29 - r to 30 - r, the pixel 14 - r for r up to 14, and none from row 15 on.
    const below = Array.from({ length: 1100 }, (_, index) => `${(29 - (index * 28) / 1100).toFixed(4)} ${index % 2 === 0 ? '-5' : '-5.25'} l`).join(' ');
    const page = shifted(
      `-1000000000000000 -999999999999985.3 m 1000000000000000 1000000000000015.3 l 1000000000000000 -1000000000000000 l ${below} h W n 0 g 0 0 30 30 re f`,
      30,
      30,
      0,
    );
    expect([page.warnings, rowsOf(page)]).toStrictEqual([
      [],
      Array.from({ length: 30 }, (_, row) => (row < 15 ? `${'.'.repeat(14 - row)}h${'#'.repeat(15 + row)}` : '#'.repeat(30))),
    ]);
  });
});

describe('a stroke at alpha 0', () => {
  it('knocks out the fill it covers and leaves the rest of the fill', () => {
    // ISO 32000-1:2008, 11.7.4.4: the stroke, at alpha 0, still replaces the fill where it covers it, with the backdrop.
    // The 2 wide stroke of the square x 2 to 6, y 2 to 6 covers the ring from 1 to 7 outside to 3 to 5 inside, leaving the fill only in x 3 to 5, y 3 to 5: columns 3 and 4 of rows 3 and 4. Pixel (2, 4) is under the stroke and is paper.
    const page = render('1 0 0 rg 0 0 1 RG /Clear gs 2 w 2 2 4 4 re B', 8, 8, EXT_GSTATE);
    expect(rowsOf(page)).toStrictEqual(['........', '........', '........', '...RR...', '...RR...', '........', '........', '........']);
  });

  it('refuses no path of too many segments, since it draws nothing, where a stroke at alpha 1 is refused', () => {
    const lines = Array.from({ length: 65_537 }, (_, index) => (index % 2 === 0 ? '-20 -20 l' : '-10 -10 l')).join(' ');
    const path = `-10 -10 m ${lines}`;
    const detail: unknown = expect.stringContaining('paint 0 is not drawn');
    expect([
      render(`${path} S`, 4, 4).warnings,
      render(`/Clear gs ${path} S`, 4, 4, EXT_GSTATE).warnings,
      render(`/NoFillOnly gs ${path} f`, 4, 4, EXT_GSTATE).warnings,
      render(`/Nothing gs ${path} B`, 4, 4, EXT_GSTATE).warnings,
    ]).toStrictEqual([[{ kind: 'paint-not-drawn', detail, reason: 'render-path-segments' }], [], [], []]);
  });
});

// The charge of the square 2 to 5 painted by `operator` under a fill alpha of 0 and a stroke alpha of 0.5.
const spentWith = (operator: string): number => spent(`/NoFill gs 1 w 2 2 3 3 re ${operator}`, 8, 8, EXT_GSTATE);

describe('a fill at alpha 0', () => {
  it('draws and charges the stroke of B as S does, with no fill coverage worked out', () => {
    // The fill at ca 0 draws nothing, so the paint is the stroke alone: B and S are one byte each, so the charges are equal.
    expect(spentWith('B')).toBe(spentWith('S'));
    expect(spentWith('S')).toBeGreaterThan(spentWith('n'));
  });
});

describe('a matrix that cannot be inverted', () => {
  it('draws no stroke under a singular matrix, where the same line under an invertible one draws', () => {
    // 1 0 0 0 0 3 cm maps every point to y = 3, a matrix with no inverse, and nothing is drawn; shifted by 1 0 0 1 0 3 cm instead, the one pixel wide hairline at y = 3 covers half of rows 2 and 3 from x = 1 to x = 6, columns 1 to 5, 255 - 128 = 127.
    const singular = render('1 0 0 0 0 3 cm 0 w 1 0 m 6 0 l S', 8, 6);
    const shifted = render('1 0 0 1 0 3 cm 0 w 1 0 m 6 0 l S', 8, 6);
    expect([singular.warnings, rowsOf(singular), rowsOf(shifted)]).toStrictEqual([
      [],
      ['........', '........', '........', '........', '........', '........'],
      ['........', '........', '.hhhhh..', '.hhhhh..', '........', '........'],
    ]);
  });
});

describe('a stroke cut by a clip together with its fill', () => {
  it('draws the pixel the clip covers by half under a stroke covering three quarters and a fill a quarter', () => {
    // The clip x 0 to 1.5 covers pixel (1, 4) by 0.5, k = round(127.5) = 128; the 1 wide stroke of the square x 1.75 to 5.75 covers its left bar x 1.25 to 2.25 there over x 1.25 to 2 of the pixel, 0.75, fs = round(191.25) = 191, and the fill x 1.75 to 2, 0.25, ff = round(63.75) = 64.
    // The clip cuts the stroke to round(128 × 191 / 255) = round(95.87) = 96, and the fill to round(128 × 64 × (255 - 191) / (255 × (255 - 96))) = round(12.93) = 13.
    // A knockout of red 13 under blue 96 over paper: the fill keeps (255 - 96) = 159 of the weight, in which red has 13 and paper 255 - 13 = 242, and the stroke 96: red = 159, green = 159 × 242 / 255 = 150.9 = 151 and blue = 96 + 150.9 = 246.9 = 247.
    // Flooring where it rounds gives 95 for the stroke, and min(128, 191) = 128 in place of 96 gives a pixel of a bluer colour.
    const page = render('0 0 1.5 8 re W n 1 0 0 rg 0 0 1 RG 1.75 1.75 4 4 re B', 8, 8);
    expect([pixel(page, 0, 4), pixel(page, 1, 4), pixel(page, 2, 4)]).toStrictEqual([
      [255, 255, 255, 255],
      [159, 151, 247, 255],
      [255, 255, 255, 255],
    ]);
  });
});

describe('a dashed hairline under a stretching matrix', () => {
  it('scales the dash phase with the dash lengths', () => {
    // 2 0 0 1 stretches x by 2, so the scale s is 2: the dash [2 1] is 4 on and 2 off in the scaled space the dashes are cut in, and the phase 1 is 2, which starts the pattern 2 into the first dash.
    // Along the line, 14 long there, the dashes are on for 0 to 2, 4 to 8 and 10 to 14: columns 0 and 1, 4 to 7 and 10 to 13 of row 1, which the one pixel wide hairline at y = 1.5 covers wholly. A phase of 1, unscaled, would be on for 0 to 3, 5 to 9 and 11 to 14.
    // A line 1 wide is cut at the same places and is 1 wide in y after the stretch of 1 / 2 × the scaled width 2.
    const rows = ['0 w', '1 w'].map(width => rowsOf(render(`2 0 0 1 0 0 cm ${width} [2 1] 1 d 0 1.5 m 7 1.5 l S`, 14, 3)));
    expect(rows).toStrictEqual([
      ['..............', '##..####..####', '..............'],
      ['..............', '##..####..####', '..............'],
    ]);
  });
});
