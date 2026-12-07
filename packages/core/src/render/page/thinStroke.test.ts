import type { RenderedPage } from '../renderPage.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// A pen whose smaller diameter on the page is under one pixel is drawn with that diameter raised to one pixel and the larger kept, on the same axes; ISO 32000-1:2008, 8.4.3.2 makes a width of 0 the thinnest line the device can render.

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// The bytes of a PDF of one page `width` by `height` points.
const pageBytes = (content: string, width: number, height: number, resources = '', objects: ReadonlyArray<{ number: number; body: string }> = []): Uint8Array =>
  textPdfBytes({ pages: [{ content, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]`, resources }], objects });

// The page drawn at one pixel a point, with `content` as written; the page's own device matrix [1 0 0 -1 0 height] has a negative determinant.
const renderRaw = (content: string, width: number, height: number): RenderedPage =>
  renderPage(loadDocument(pageBytes(content, width, height)), 0, { size: PPI_72 });

// After the prefix `1 0 0 -1 0 height cm` user space is device space, x right and y down, and each later cm matrix is the whole map from user space to device pixels.
const render = (content: string, width: number, height: number): RenderedPage => renderRaw(`1 0 0 -1 0 ${String(height)} cm ${content}`, width, height);

// The processed bytes renderPage charges for the page `render` draws.
const spent = (content: string, width: number, height: number): number => {
  const document = loadDocument(pageBytes(`1 0 0 -1 0 ${String(height)} cm ${content}`, width, height));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// The coverage of black ink at each pixel, row by row: black over white paper at coverage c of 255 leaves 255 − c in each channel.
const ink = (page: RenderedPage): Array<Array<number>> =>
  Array.from({ length: page.height }, (_, y) => Array.from({ length: page.width }, (_, x) => 255 - (page.rgba[(y * page.width + x) * 4] ?? 0)));

// What a page drew, its warnings and its ink.
const drawn = (page: RenderedPage) => ({ warnings: page.warnings, ink: ink(page) });

interface Block {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly level: number;
}

// The ink of a page `width` by `height` pixels with each pixel of columns left to right − 1 and rows top to bottom − 1 of each block at its level, and none elsewhere.
const inked = (width: number, height: number, ...blocks: ReadonlyArray<Block>): Array<Array<number>> =>
  Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => blocks.find(({ left, top, right, bottom }) => x >= left && x < right && y >= top && y < bottom)?.level ?? 0),
  );

const block = (left: number, top: number, right: number, bottom: number, level = 255): Block => ({ left, top, right, bottom, level });

const clean = (picture: Array<Array<number>>) => ({ warnings: [], ink: picture });

interface InkArea {
  // The sum of the page's coverages over 255, in pixels.
  readonly area: number;
  // How far that sum can lie from the area of the shape drawn: each pixel the shape touches rounds its coverage by at most half a level.
  readonly slack: number;
}

const area = (page: RenderedPage): InkArea => {
  const levels = ink(page).flat();
  return { area: levels.reduce((sum, level) => sum + level, 0) / 255, slack: levels.filter(level => level > 0).length / 2 / 255 };
};

// Coverage rounds to the nearest level, a half up: a quarter of a pixel is round(63.75) = 64, a half round(127.5) = 128 and three quarters round(191.25) = 191.
const QUARTER = 64;
const HALF = 128;
const THREE_QUARTERS = 191;

describe('a pen thinner than a pixel under a uniform matrix', () => {
  // A line along y = 3.5, the middle of row 3, from x 1 to 7 with butt caps.
  const LINE = '1 3.5 m 7 3.5 l S';
  const ROW = inked(8, 6, block(1, 3, 7, 4));

  it.each(['0', '0.001', '0.75'])('draws a line of width %s one pixel across, the row it is centred in at full ink', width => {
    expect(drawn(render(`${width} w ${LINE}`, 8, 6))).toStrictEqual(clean(ROW));
  });

  // Centred on the boundary y = 3 between rows 2 and 3, the pixel-wide pen covers half of each, and is not moved onto either.
  it('draws a line of width 0.001 or 0 centred on a pixel boundary at half ink in both rows', () => {
    const expected = clean(inked(8, 6, block(1, 2, 7, 4, HALF)));
    expect([drawn(render('0.001 w 1 3 m 7 3 l S', 8, 6)), drawn(render('0 w 1 3 m 7 3 l S', 8, 6))]).toStrictEqual([expected, expected]);
  });

  it('draws a line of width 0.001 to the same pixels as one of width 0', () => {
    const content = '1 0 0 1 0.3 0.2 cm 1 1 m 6 2 l 2 5 l S';
    expect([...render(`0.001 w ${content}`, 8, 6).rgba]).toStrictEqual([...render(`0 w ${content}`, 8, 6).rgba]);
  });

  // At one pixel and above the pen keeps its width: 1.5 wide about y = 3.5 covers rows 2 and 4 by a quarter.
  it.each([
    { width: '1', expected: ROW },
    { width: '1.5', expected: inked(8, 6, block(1, 2, 7, 3, QUARTER), block(1, 3, 7, 4), block(1, 4, 7, 5, QUARTER)) },
  ])('draws a line of width $width at its own width', ({ width, expected }) => {
    expect(drawn(render(`${width} w ${LINE}`, 8, 6))).toStrictEqual(clean(expected));
  });
});

// Under a matrix that scales one axis by 100 and the other by 0.1, a pen 0.05 wide is an ellipse 5 pixels across along the first axis and 0.005 along the second, which is raised to 1.
// Across a direction n the ellipse of diameters d₁ along U₁ and d₂ along U₂ is 2 √((d₁ / 2 × n·U₁)² + (d₂ / 2 × n·U₂)²) wide: a line along the first axis is 1 pixel across, one along the second 5, and one at 45 degrees 2 √(2.5² / 2 + 0.5² / 2) = √13 = 3.6056, where the pen's own width would be 2 √(2.5² / 2 + 0.0025² / 2) = 3.5355.
describe('a pen thinner than a pixel along one axis only', () => {
  // On a page 20 by 20: a line along x from (1, 3.5) to (7, 3.5), one along y from (10.5, 1) to (10.5, 7), and the diagonal from (5, 5) to (15, 15), 10 √2 long.
  // Under x by 100 and y by 0.1 the line along x is 1 across, row 3, and the one along y 5 across, columns 8 to 12.
  const ALONG_X_WIDE = [inked(20, 20, block(1, 3, 7, 4)), inked(20, 20, block(8, 1, 13, 7))];
  // Under x by 0.1 and y by 100 the line along x is 5 across, rows 1 to 5, and the one along y 1 across, column 10.
  const ALONG_Y_WIDE = [inked(20, 20, block(1, 1, 7, 6)), inked(20, 20, block(10, 1, 11, 7))];

  const MATRICES = [
    {
      name: 'x by 100 and y by 0.1',
      draw: (path: string) => render(`100 0 0 0.1 0 0 cm 0.05 w ${path} S`, 20, 20),
      lines: ['0.01 35 m 0.07 35 l', '0.105 10 m 0.105 70 l'],
      diagonal: '0.05 50 m 0.15 150 l',
      expected: ALONG_X_WIDE,
    },
    {
      // With no device prefix the whole matrix is [100 0 0 -0.1 0 20], whose determinant is negative, and device y is 20 − 0.1 y.
      name: 'x by 100 and y by 0.1 with y reflected',
      draw: (path: string) => renderRaw(`100 0 0 0.1 0 0 cm 0.05 w ${path} S`, 20, 20),
      lines: ['0.01 165 m 0.07 165 l', '0.105 190 m 0.105 130 l'],
      diagonal: '0.05 150 m 0.15 50 l',
      expected: ALONG_X_WIDE,
    },
    {
      name: 'x by 0.1 and y by 100',
      draw: (path: string) => render(`0.1 0 0 100 0 0 cm 0.05 w ${path} S`, 20, 20),
      lines: ['10 0.035 m 70 0.035 l', '105 0.01 m 105 0.07 l'],
      diagonal: '50 0.05 m 150 0.15 l',
      expected: ALONG_Y_WIDE,
    },
  ];

  it.each(MATRICES)('draws a line along each axis as wide as the widened pen is across it under $name', ({ draw, lines, expected }) => {
    expect(lines.map(line => drawn(draw(line)))).toStrictEqual(expected.map(clean));
  });

  // The butt-capped diagonal is a parallelogram 10 √2 long and √13 across, 10 √26 = 50.990 in area, where the pen's own width would make it 10 √2 × 3.5355 = 50.000.
  it.each(MATRICES)('draws a line at 45 degrees as wide as the widened pen is across it under $name', ({ draw, diagonal }) => {
    const page = draw(diagonal);
    const { area: drawnArea, slack } = area(page);
    expect(page.warnings).toStrictEqual([]);
    expect(Math.abs(drawnArea - 10 * Math.sqrt(26))).toBeLessThanOrEqual(slack);
  });

  // Under x by 2 and y by 0.5 a pen w wide is 2w across along x and w / 2 along y. Below w = 2 the diameter along y is raised to 1; from w = 2 it is the pen's own.
  // A line along x at y = 3.5 and one along y at x = 10.5, on a page 20 by 8.
  it.each([
    { width: '1.5', alongX: [block(1, 3, 7, 4)], alongY: [block(9, 1, 12, 7)] },
    { width: '2', alongX: [block(1, 3, 7, 4)], alongY: [block(8, 1, 9, 7, HALF), block(9, 1, 12, 7), block(12, 1, 13, 7, HALF)] },
    {
      width: '3',
      alongX: [block(1, 2, 7, 3, QUARTER), block(1, 3, 7, 4), block(1, 4, 7, 5, QUARTER)],
      alongY: [block(7, 1, 8, 7, HALF), block(8, 1, 13, 7), block(13, 1, 14, 7, HALF)],
    },
  ])('draws a line of width $width under x by 2 and y by 0.5 at the widened or its own width', ({ width, alongX, alongY }) => {
    const draw = (path: string): RenderedPage => render(`2 0 0 0.5 0 0 cm ${width} w ${path} S`, 20, 8);
    expect([drawn(draw('0.5 7 m 3.5 7 l')), drawn(draw('5.25 2 m 5.25 14 l'))]).toStrictEqual([clean(inked(20, 8, ...alongX)), clean(inked(20, 8, ...alongY))]);
  });
});

// cos 30° and sin 30°: the matrix [c s −s c 1 3.5] turns by 30 degrees about the point it moves the origin to, and the user-space segment from (0, 0) to (6c, −3) lies on the page from (1, 3.5) to (7, 3.5).
const COS_30 = '0.8660254037844387';
const ROTATED = `${COS_30} 0.5 -0.5 ${COS_30}`;

describe('a pen thinner than a pixel under a rotation', () => {
  const ROW = inked(8, 6, block(1, 3, 7, 4));

  it.each([
    { width: '0', expected: ROW },
    { width: '0.001', expected: ROW },
    { width: '0.75', expected: ROW },
    { width: '1', expected: ROW },
    { width: '1.5', expected: inked(8, 6, block(1, 2, 7, 3, QUARTER), block(1, 3, 7, 4), block(1, 4, 7, 5, QUARTER)) },
  ])('draws a line of width $width along a row of the page one pixel or its own width across', ({ width, expected }) => {
    expect(drawn(render(`${ROTATED} 1 3.5 cm ${width} w 0 0 m 5.196152422706632 -3 l S`, 8, 6))).toStrictEqual(clean(expected));
  });

  // ISO 32000-1:2008, 8.4.3.6: the square of a zero-length dash is oriented along the path, which runs along row 3 of the page while it runs 30 degrees from the x axis of user space. Each square, one pixel across, centred at x 1.5, 3.5, 5.5 and 7.5, covers its pixel exactly; one turned by 30 degrees would cover parts of its neighbours.
  it('draws the square of each zero-length dash one pixel across and along the path on the page', () => {
    const page = render(`${ROTATED} 1.5 3.5 cm 0.001 w 2 J [0 2] 0 d 0 0 m 5.196152422706632 -3 l S`, 8, 6);
    expect(drawn(page)).toStrictEqual(clean(inked(8, 6, block(1, 3, 2, 4), block(3, 3, 4, 4), block(5, 3, 6, 4), block(7, 3, 8, 4))));
  });
});

// Under x' = x + 0.5 y, y' = y, A Aᵀ = [[1.25, 0.5], [0.5, 1]], whose eigenvalues give s² = (2.25 + √1.0625) / 2 = 1.6404 and t² = 0.6096, so s = 1.2808 and t = 0.7808; its eigenvector for s² is U₁ ∝ (1, 0.7808), so for the vertical n = (0, 1), (n·U₁)² = 0.3787 and (n·U₂)² = 0.6213.
// A pen w wide is w s across along U₁ and w t along U₂. A line along x, which the shear keeps along x, is then 2 √((w s / 2)² × 0.3787 + (w t / 2)² × 0.6213) = w across: the pen's own width.
// The line along y = 3.5 under the shear, past both sides of a page 10 by 8, so that every column holds the same cross-section.
const sheared = (width: string): RenderedPage => render(`1 0 0.5 1 0 0 cm ${width} w -5 3.5 m 15 3.5 l S`, 10, 8);

describe('a pen thinner than a pixel under a shear', () => {
  // At w = 0.5 both diameters, 0.64 and 0.39, are under a pixel, and the pen is a circle one pixel across.
  it.each(['0', '0.5'])('draws a line of width %s one pixel across', width => {
    expect(drawn(sheared(width))).toStrictEqual(clean(inked(10, 8, block(0, 3, 10, 4))));
  });

  // At w = 1 the diameter along U₂, 0.78, is raised to 1 and the one along U₁ kept at 1.2808: the line is 2 √(0.6404² × 0.3787 + 0.5² × 0.6213) = √1.2425 = 1.1147 across, past its own width 1 by 0.0573 in each of rows 2 and 4, round(255 × 0.0573) = round(14.62) = 15.
  it('draws a line of width 1 as wide as the widened pen is across it', () => {
    expect(drawn(sheared('1'))).toStrictEqual(clean(inked(10, 8, block(0, 2, 10, 3, 15), block(0, 3, 10, 4), block(0, 4, 10, 5, 15))));
  });

  // At w = 2 the diameter along U₂ is 1.56, so the pen keeps its own width, 2 across the line.
  it('draws a line of width 2 at its own width', () => {
    expect(drawn(sheared('2'))).toStrictEqual(clean(inked(10, 8, block(0, 2, 10, 3, HALF), block(0, 3, 10, 4), block(0, 4, 10, 5, HALF))));
  });
});

describe('dashes and caps of a pen thinner than a pixel', () => {
  // Along y = 3.5 from x 1 to 23 the dash [6 4] is on from 1 to 7, 11 to 17 and 21 to 23.
  const DASHED = '0.001 w [6 4] 0 d 1 3.5 m 23 3.5 l S';

  it('draws each dash its own length along the line and one pixel across', () => {
    expect(drawn(render(DASHED, 24, 6))).toStrictEqual(clean(inked(24, 6, block(1, 3, 7, 4), block(11, 3, 17, 4), block(21, 3, 23, 4))));
  });

  // ISO 32000-1:2008, 8.4.3.3: a projecting square cap extends half the line width past the end, half of the pixel-wide pen, so it covers half of the pixel beyond each end of each dash.
  it('extends each dash by a square cap half a pixel past each end', () => {
    const half = (column: number): Block => block(column, 3, column + 1, 4, HALF);
    expect(drawn(render(`2 J ${DASHED}`, 24, 6))).toStrictEqual(
      clean(inked(24, 6, half(0), block(1, 3, 7, 4), half(7), half(10), block(11, 3, 17, 4), half(17), half(20), block(21, 3, 23, 4), half(23))),
    );
  });

  // A round cap is a half disc of radius 0.5 past each end, within the pixel beyond it: π / 8 = 0.393 of the pixel, round(100.1) = 100, less what its chords cut off and up to two levels of the 64 sample rows' rounding.
  it('ends each dash in a round cap of a half disc half a pixel across', () => {
    const page = render(`1 J ${DASHED}`, 24, 6);
    const caps = [0, 7, 10, 17, 20, 23];
    const levels = ink(page);
    expect(page.warnings).toStrictEqual([]);
    expect(caps.map(column => Math.abs((levels[3]?.[column] ?? 0) - 100) <= 3)).toStrictEqual(caps.map(() => true));
    const withoutCaps = levels.map((row, y) => row.map((level, x) => (y === 3 && caps.includes(x) ? 0 : level)));
    expect(withoutCaps).toStrictEqual(inked(24, 6, block(1, 3, 7, 4), block(11, 3, 17, 4), block(21, 3, 23, 4)));
  });

  // ISO 32000-1:2008, 8.4.3.6: a zero-length dash with projecting square caps is a square as wide as the line; [0 4] puts one at 1.5, 5.5, 9.5 and 13.5 along y = 3.5.
  it('draws a square one pixel across at each zero-length dash', () => {
    const page = render('0.001 w 2 J [0 4] 0 d 1.5 3.5 m 13.5 3.5 l S', 16, 6);
    expect(drawn(page)).toStrictEqual(clean(inked(16, 6, block(1, 3, 2, 4), block(5, 3, 6, 4), block(9, 3, 10, 4), block(13, 3, 14, 4))));
  });

  // Under x by 100 and y by 0.1 a pen 0.05 wide is 5 pixels across along x and widened to 1 along y, and the square cap of a zero-length dash extends half the pen along the path: along x it is 5 by 1, centred at x 3.5, 13.5 and 23.5; along y it is again 5 across and 1 along the path, centred at y 2.5, 7.5 and 12.5.
  it('draws the square cap of each zero-length dash with the widened pen', () => {
    const alongX = render('100 0 0 0.1 0 0 cm 0.05 w 2 J [0 0.1] 0 d 0.035 35 m 0.235 35 l S', 30, 16);
    const alongY = render('100 0 0 0.1 0 0 cm 0.05 w 2 J [0 50] 0 d 0.105 25 m 0.105 125 l S', 30, 16);
    expect([drawn(alongX), drawn(alongY)]).toStrictEqual([
      clean(inked(30, 16, block(1, 3, 6, 4), block(11, 3, 16, 4), block(21, 3, 26, 4))),
      clean(inked(30, 16, block(8, 2, 13, 3), block(8, 7, 13, 8), block(8, 12, 13, 13))),
    ]);
  });
});

// Two lines meeting at (x, 3.5) from (x − 20, 1.4) and (x − 20, 5.6): each leaves the apex at tan(θ / 2) = 2.1 / 20 = 0.105 to the x axis, sin(θ / 2) = 0.105 / √1.011025 = 0.104426, a miter ratio of 9.576 under the limit 10. The miter of a pen one pixel across reaches 0.5 / 0.104426 = 4.7881 past the apex.
const apex = (x: number): string => `0.001 w ${String(x - 20)} 1.4 m ${String(x)} 3.5 l ${String(x - 20)} 5.6 l S`;

// The processed bytes the two lines charge with the apex at x, painted by `operator`.
const apexCharge = (x: number, operator: string): number => spent(apex(x).replace(/S$/u, operator), 8, 6);

// The guard box of an 8 by 6 page is x from -1 to 9. A stroke is culled when its control box, widened by the reach of its pen as drawn, lies beyond it: a pen thinner than a pixel reaches as one a pixel across, 0.5 × 10 = 5 under the default miter join and limit.
describe('the cull of a pen thinner than a pixel', () => {
  // With the apex at x −3, 2 beyond the guard box, the miter's tip lies at 1.7881 and its wedge, 0.21 × (1.7881 − x) across at x, covers 0.21 × 1.2881 = 0.2705 of pixel (0, 3) and 0.105 × 0.7881² = 0.0652 of pixel (1, 3): round(68.98) = 69 and round(16.63) = 17, give or take two levels of the 64 sample rows' rounding.
  it('draws the miter tip of a line whose apex lies beyond the guard box onto the page', () => {
    const page = render(apex(-3), 8, 6);
    const levels = ink(page);
    expect(page.warnings).toStrictEqual([]);
    expect([Math.abs((levels[3]?.[0] ?? 0) - 69) <= 2, Math.abs((levels[3]?.[1] ?? 0) - 17) <= 2]).toStrictEqual([true, true]);
    expect(levels.map((row, y) => row.map((level, x) => (y === 3 && x < 2 ? 0 : level)))).toStrictEqual(inked(8, 6));
  });

  // At x −6 the control box reaches the guard box at its reach of 5, and the stroke is built; at x −6.01 it falls a hundredth short and charges what the path ended by n charges.
  it('builds the stroke whose apex lies its reach beyond the guard box, and culls it a hundredth further out', () => {
    expect([apexCharge(-6, 'S') > apexCharge(-6, 'n'), apexCharge(-6.01, 'S') === apexCharge(-6.01, 'n')]).toStrictEqual([true, true]);
  });
});

// An embedded TrueType program whose A is a box 500 by 400 units, 5 by 4 at 10 points.
const BOX = syntheticTrueType({
  name: 'Box',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 400] }],
  characters: [[0x41, 1]],
});

const hexOf = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

const FONT_OBJECTS = [
  { number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 101 0 R>>' },
  { number: 101, body: '<</Type/FontDescriptor/FontName/Box/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
  { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hexOf(BOX)) },
];

// A at (2, 2) of a page 10 by 8 is the box x 2 to 7 and y 2 to 6, rows 2 to 5 on the page, stroked in render mode 1 (ISO 32000-1:2008, 9.3.6).
const boxText = (width: string): RenderedPage =>
  renderPage(loadDocument(pageBytes(`${width} w BT /F1 10 Tf 1 Tr 2 2 Td (A) Tj ET`, 10, 8, '/Font<</F1 100 0 R>>', FONT_OBJECTS)), 0, { size: PPI_72 });

describe('stroked text with a pen thinner than a pixel', () => {
  // A pen one pixel across around the box covers x 1.5 to 7.5 and rows 1.5 to 6.5 outside x 2.5 to 6.5 and rows 2.5 to 5.5: a quarter of each corner pixel, half of each edge pixel, and three quarters of the pixels at the inner corners.
  const OUTLINE = [
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    [0, QUARTER, HALF, HALF, HALF, HALF, HALF, QUARTER, 0, 0],
    [0, HALF, THREE_QUARTERS, HALF, HALF, HALF, THREE_QUARTERS, HALF, 0, 0],
    [0, HALF, HALF, 0, 0, 0, HALF, HALF, 0, 0],
    [0, HALF, HALF, 0, 0, 0, HALF, HALF, 0, 0],
    [0, HALF, THREE_QUARTERS, HALF, HALF, HALF, THREE_QUARTERS, HALF, 0, 0],
    [0, QUARTER, HALF, HALF, HALF, HALF, HALF, QUARTER, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  ];

  it.each(['0', '0.001'])('strokes the glyph outline one pixel across at width %s', width => {
    expect(drawn(boxText(width))).toStrictEqual(clean(OUTLINE));
  });

  // 2 wide, the pen covers x 1 to 8 and rows 1 to 7 outside x 3 to 6 and rows 3 to 5.
  it('strokes the glyph outline at its own width above a pixel', () => {
    expect(drawn(boxText('2'))).toStrictEqual(clean(inked(10, 8, block(1, 1, 8, 3), block(1, 3, 3, 5), block(6, 3, 8, 5), block(1, 5, 8, 7))));
  });
});

// `digits` × 10^exponent written as a PDF number, which has no exponent.
const decimal = (digits: string, exponent: number): string => {
  if (exponent >= 0) {
    return `${digits}${'0'.repeat(exponent)}.`;
  }
  const negative = digits.startsWith('-');
  const magnitude = negative ? digits.slice(1) : digits;
  const places = -exponent;
  const written =
    places >= magnitude.length ? `0.${'0'.repeat(places - magnitude.length)}${magnitude}` : `${magnitude.slice(0, -places)}.${magnitude.slice(-places)}`;
  return negative ? `-${written}` : written;
};

describe('a pen thinner than a pixel along one axis under scales near the ends of the double range', () => {
  // The matrix turns by 30 degrees after scaling x by `major` and y by `minor`; the segment along x of length 20 / major lies on the page 20 long from (11, 5), and a pen w wide is w × major across along it and w × minor, under a pixel, across it, raised to 1.
  // c × 10^16 = 8660254037844387, so c × 1e9 = 866025403.7844387 and c × 1e80 is 8660254037844387 × 10^64.
  const reference = render(`${ROTATED} 11 5 cm 1 w 0 0 m 20 0 l S`, 40, 20);

  it.each([
    { name: '1e9 and 0.5, at width 1', matrix: '866025403.7844387 500000000 -0.25 0.4330127018922193', width: '1', end: '0.00000002' },
    {
      name: '1e80 and 1e-170, at width 1e-70',
      matrix: `${decimal('8660254037844387', 64)} ${decimal('5', 79)} ${decimal('-5', -171)} ${decimal('8660254037844387', -186)}`,
      width: decimal('1', -70),
      end: decimal('2', -79),
    },
  ])('draws a line under scales of $name as the same line one pixel wide under the rotation alone', ({ matrix, width, end }) => {
    const page = render(`${matrix} 11 5 cm ${width} w 0 0 m ${end} 0 l S`, 40, 20);
    expect({ warnings: page.warnings, rgba: [...page.rgba] }).toStrictEqual({ warnings: [], rgba: [...reference.rgba] });
  });

  // The reference line is a parallelogram 20 long and 1 across.
  it('draws the line under the rotation alone with an area of 20', () => {
    const { area: drawnArea, slack } = area(reference);
    expect(Math.abs(drawnArea - 20)).toBeLessThanOrEqual(slack);
  });

  // Under x by 1e300 and y by 1e-10 a pen 1e9 wide is 0.1 across along y, under a pixel, and 1e309 along x, past the largest double: the stroke is skipped and the fill after it drawn.
  it('skips a stroke whose widened pen is wider than any double along its other axis and draws the paint after it', () => {
    const page = render(`q ${decimal('1', 300)} 0 0 0.0000000001 0 0 cm 1000000000 w 0 30000000000 m 0 40000000000 l S Q 1 1 2 2 re f`, 8, 6);
    const detail: unknown = expect.stringContaining('paint 0 is not drawn');
    expect(drawn(page)).toStrictEqual({ warnings: [{ kind: 'paint-not-drawn', detail }], ink: inked(8, 6, block(1, 1, 3, 3)) });
  });
});

const paintNotDrawn = (reason: string) => {
  const detail: unknown = expect.stringMatching(/^paint 0 is not drawn: /u);
  return { kind: 'paint-not-drawn', detail, reason };
};

// The pens a dashed line along y = 3.5 of a page 8 by 6 is drawn with: the line state and matrix, the scale along x, and the user-space y of the line.
const PENS = [
  // 0.001 wide under the device prefix alone, a circle one pixel across.
  { pen: 'a pen 0.001 wide', prefix: '0.001 w', scaleX: 1, y: '3.5' },
  // 0.75 wide under x by 2 and y by 0.5, 1.5 across along x and 0.375 along y, raised to 1.
  { pen: 'a pen 1.5 by 0.375 pixels', prefix: '2 0 0 0.5 0 0 cm 0.75 w', scaleX: 2, y: '7' },
] as const;

// The line from x `from` to x `to` on the page, dashed by `pattern` in pixels along it, written in user space for a matrix that scales x by `scaleX`.
const dashedLine = (prefix: string, scaleX: number, y: string, pattern: ReadonlyArray<number>, from: number, to: number): string =>
  `${prefix} [${pattern.map(length => String(length / scaleX)).join(' ')}] 0 d ${String(from / scaleX)} ${y} m ${String(to / scaleX)} ${y} l S`;

// The dashes on the page, both ends at even x: columns 0, 2, 4 and 6 of row 3.
const DASHES_ON_PAGE = inked(8, 6, block(0, 3, 1, 4), block(2, 3, 3, 4), block(4, 3, 5, 4), block(6, 3, 7, 4));

describe('the limits of a dashed line drawn with a widened pen', () => {
  // The pattern [1 0 0 0 0 0 0 1] takes 8 dash steps each 2 pixels: the dash, the six zero-length entries, which with butt caps paint nothing, and the gap. A line 16,384 long from x −16,376 takes 8,192 periods, 65,536 steps, the limit, and ends at x 8 with a gap; 0.5 longer, it takes the 65,537th step into the next dash, beyond the page's right side.
  it.each(PENS)('draws a line of 65,536 dash steps with $pen and refuses one of 65,537', ({ prefix, scaleX, y }) => {
    const pattern = [1, 0, 0, 0, 0, 0, 0, 1];
    const at = render(dashedLine(prefix, scaleX, y, pattern, -16_376, 8), 8, 6);
    const past = render(dashedLine(prefix, scaleX, y, pattern, -16_376, 8.5), 8, 6);
    expect([drawn(at), drawn(past)]).toStrictEqual([clean(DASHES_ON_PAGE), { warnings: [paintNotDrawn('render-dash-steps')], ink: inked(8, 6) }]);
  });

  // Under [1 1] each dash is a butt-capped rectangle of four outline points. A line 32,768 long from x −32,760 holds 16,384 dashes, 65,536 points, the limit; 0.5 longer, the next dash, beyond the page's right side, adds the 65,537th point, which is refused.
  it.each(PENS)('draws a line whose dashes outline 65,536 points with $pen and refuses one of more', ({ prefix, scaleX, y }) => {
    const at = render(dashedLine(prefix, scaleX, y, [1, 1], -32_760, 8), 8, 6);
    const past = render(dashedLine(prefix, scaleX, y, [1, 1], -32_760, 8.5), 8, 6);
    expect([drawn(at), drawn(past)]).toStrictEqual([clean(DASHES_ON_PAGE), { warnings: [paintNotDrawn('render-path-segments')], ink: inked(8, 6) }]);
  });
});

describe('properties', () => {
  // A similarity [a b −b a] or, reflected, [a b b −a], from eighths a and b, scales every direction by s = √(a² + b²); a width w with w × s under 1, in 1,024ths, draws as the width 0 does, one pixel across, on a line through the middle of a page 16 by 16.
  it('draws a straight line of any width under a pixel across under a similarity as it draws the width 0', () => {
    const eighth = fc.integer({ min: -16, max: 16 }).map(value => value / 8);
    const similarity = fc
      .record({
        a: eighth,
        b: eighth,
        reflected: fc.boolean(),
        share: fc.integer({ min: 1, max: 900 }),
        shiftX: fc.integer({ min: -16, max: 16 }),
        shiftY: fc.integer({ min: -16, max: 16 }),
      })
      .filter(({ a, b }) => a !== 0 || b !== 0);
    fc.assert(
      fc.property(similarity, ({ a, b, reflected, share, shiftX, shiftY }) => {
        const s = Math.sqrt(a * a + b * b);
        // The largest width in 1,024ths whose product with s is at most share / 1,000 of a pixel, and at least 1 / 1,024.
        const width = Math.max(1, Math.floor(((share / 1000) * 1024) / s)) / 1024;
        const matrix = `${String(a)} ${String(b)} ${String(reflected ? b : -b)} ${String(reflected ? -a : a)} ${String(8 + shiftX / 16)} ${String(8 + shiftY / 16)} cm`;
        const line = (lineWidth: string): RenderedPage => render(`${matrix} ${lineWidth} w -100 0 m 100 0 l S`, 16, 16);
        const thin = line(String(width));
        const zero = line('0');
        expect(width * s).toBeLessThan(1);
        expect({ warnings: thin.warnings, rgba: [...thin.rgba], inked: [...zero.rgba].some(value => value !== 255) }).toStrictEqual({
          warnings: [],
          rgba: [...zero.rgba],
          inked: true,
        });
      }),
    );
  });
});
