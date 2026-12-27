import type { RenderedPage } from '../renderPage.ts';

import * as fc from 'fast-check';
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

// The SHA-256 of a page's pixels, in hexadecimal.
const rgbaHash = async (page: RenderedPage): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', page.rgba)).toHex();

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

  // [0.28 0.96 −0.96 0.28] is a rotation, since 0.28² + 0.96² = 1, but in doubles its singular values come out as 1 + 9.7e-9 and 1 − 9.7e-9, so a pen 1 wide is over a pixel across along one and under it along the other. Every direction of a rotation is a singular direction, and the line, 4 long from (3.44, 1.08) to (4.56, 4.92) on the page and 1 across, is drawn with an area of 1,022 / 255 = 4.008.
  it('draws a line of width 1 under a rotation whose singular values differ in their last digits', () => {
    const page = render('0.28 0.96 -0.96 0.28 4 3 cm 1 w -2 0 m 2 0 l S', 8, 6);
    expect(drawn(page)).toStrictEqual(
      clean([
        [0, 0, 0, 2, 0, 0, 0, 0],
        [0, 0, 1, 219, 23, 0, 0, 0],
        [0, 0, 0, 170, 96, 0, 0, 0],
        [0, 0, 0, 96, 170, 0, 0, 0],
        [0, 0, 0, 23, 219, 1, 0, 0],
        [0, 0, 0, 0, 2, 0, 0, 0],
      ]),
    );
  });
});

// Zero-length dashes with round caps 1.1 apart along a line 6 long through (4, 3), under the reflected rotation [0.96 0.28 0.28 −0.96], with a pen `width` wide.
const reflectedDots = (width: string): RenderedPage => render(`0.96 0.28 0.28 -0.96 4 3 cm ${width} w 1 J [0 1.1] 0 d -3 0 m 3 0 l S`, 8, 6);

// Round dots of a pen 1 wide, from zero-length dashes with round caps 1.1 apart, at the limit of widening: a pen whose smaller diameter is a pixel is kept as it is, and so is one whose smaller diameter falls short of a pixel only by rounding.
describe('round dots of a pen one pixel across at the limits of widening', () => {
  // Under [0.6 0.8 −0.8 0.6] both singular values are exactly 1, so the smaller diameter of a pen 1 wide is a pixel and the pen is kept.
  it('draws the dots of a pen whose smaller diameter is exactly a pixel with that pen', () => {
    const page = render('0.6 0.8 -0.8 0.6 4 3 cm 1 w 1 J 1 j [0 1.1] 0 d -3 -2 m 2 -1 l -1 2 l 3 2 l S', 8, 6);
    expect(drawn(page)).toStrictEqual(
      clean([
        [0, 0, 0, 31, 161, 0, 0, 0],
        [0, 0, 0, 0, 145, 47, 0, 0],
        [0, 0, 0, 0, 41, 151, 0, 0],
        [0, 52, 188, 172, 147, 201, 31, 0],
        [0, 18, 159, 55, 44, 78, 3, 0],
        [0, 0, 28, 185, 0, 0, 0, 0],
      ]),
    );
  });

  // Under [0.96 0.28 0.28 −0.96] the larger singular value is exactly 1 and the smaller 1 − 2⁻⁵², short of 1 only by rounding, so a pen 1 wide is drawn at its own width, a circle a pixel across, and not widened.
  it('draws the dots of a pen whose smaller diameter is short of a pixel only by rounding at its own width', () => {
    expect(drawn(reflectedDots('1'))).toStrictEqual(
      clean([
        [0, 0, 0, 0, 0, 0, 0, 0],
        [18, 38, 1, 0, 0, 0, 0, 0],
        [48, 140, 171, 126, 65, 10, 0, 0],
        [0, 0, 6, 54, 115, 172, 157, 0],
        [0, 0, 0, 0, 0, 0, 26, 0],
        [0, 0, 0, 0, 0, 0, 0, 0],
      ]),
    );
  });
});

// A pen exactly one pixel across, which rounding in its diameters on the page can put a hair under a pixel, is drawn at its own width.
describe('a pen exactly one pixel across under a similarity', () => {
  // After the device prefix the page reads exactly 1 0 0 −1 0 40 cm q −1.92 −0.56 −0.56 1.92 0 0 cm …; the matrix scales every direction by 2, so the pen 0.5 wide is a pixel across. The zero-length subpath at (−10.9805, 14.0606) is on the page at (13.2086, 33.1450), and its round caps make a dot of four pixels there.
  it('draws the dot of a zero-length subpath with a pen 0.5 wide under a scale of 2 at its own width', async () => {
    const content = 'q -1.92 -0.56 -0.56 1.92 0 0 cm 0.5 w 1 J 1 j 2 M [2.1852 1.4197] 0 d -10.9805 14.0606 m -10.9805 14.0606 l S Q';
    const page = render(content, 40, 40);
    expect({ ...drawn(page), rgba: await rgbaHash(page), charge: spent(content, 40, 40) }).toStrictEqual({
      ...clean(inked(40, 40, block(12, 32, 13, 33, 12), block(13, 32, 14, 33, 48), block(12, 33, 13, 34, 33), block(13, 33, 14, 34, 98))),
      rgba: 'ae046363cbc0737d2272c229974a78cffbbea460b7ed80921713184187ecdfa4',
      charge: 1109,
    });
  });

  // Each matrix is a times a rotation by cos and sin of 1 and 0, 0 and 1, 0.6 and 0.8, 0.8 and 0.6, 0.28 and 0.96 or 0.96 and 0.28, signs mixed, reflected or not, for a of 0.5, 0.8, 1, 1.25, 2, 2.5 or 4, so that each entry is an exact decimal, with the width 1 / a, on a page 16 by 16. The paths are lines, polylines, curves, closed polygons and zero-length subpaths, under each cap and join, solid, dashed and dotted by zero-length dashes; each row pins the SHA-256 of the page's pixels and the processed bytes it charges.
  it.each([
    {
      matrix: '-0.5 0 0 0.5 7.4649 7.0619',
      width: '2',
      style: '2 J 1 j',
      path: '1.709 5.4729 m -8.6829 9.6048 l -7.5377 7.3076 l',
      rgba: '3135f4ec2b17e1f678789d9e70a2249fef30ee392733f618dd86e4376cddc322',
      charge: 1582,
    },
    {
      matrix: '-0.35 1.2 1.2 0.35 7.7571 8.151',
      width: '0.8',
      style: '2 J 0 j [1.2892 1.9201] 0.5337 d',
      path: '-1.2419 3.6277 m 2.5444 -2.1733 l 1.8713 -1.0514 m 1.8713 -1.0514 l',
      rgba: '84d2788b075f85c297e6f29475595b2a98f0783ea44982efb8eef96d78c10b35',
      charge: 1511,
    },
    {
      matrix: '4 0 0 4 7.8265 7.0016',
      width: '0.25',
      style: '1 J 1 j [0 0.1909] 0.099 d',
      path: '0.806 0.0517 m 0.1931 0.5217 l 0.2473 0.523 l -0.9048 0.5352 l h',
      rgba: '162dbe18c3815e04fbf91eb294f5d95b094d618ddf66e76301bbd7a3e33a311a',
      charge: 11_349,
    },
    {
      matrix: '2 1.5 1.5 -2 8.8772 8.9358',
      width: '0.4',
      style: '0 J 0 j [0.1545 0.626] 0.2 d',
      path: '-0.9438 -1.1162 m 0.9302 1.0992 -1.6959 0.2487 1.7225 1.4851 c',
      rgba: '919b769f25f227864c34ba331ed0682a8ddc5ad1caf09dd7c1036b460fe76538',
      charge: 2360,
    },
    {
      matrix: '1.92 0.56 0.56 -1.92 8.2883 8.1191',
      width: '0.5',
      style: '1 J 0 j [0 0.8257] 0.0191 d',
      path: '-1.0119 -1.8677 m 2.2297 2.4867 l',
      rgba: 'e8d577591d647a95b2b5441c812962ee43d42f040da2a16b47f5553f8a0ec266',
      charge: 3746,
    },
    {
      matrix: '-3.84 -1.12 -1.12 3.84 7.3858 7.891',
      width: '0.25',
      style: '0 J 1 j [0.4579 0.3611] 0.0312 d',
      path: '-0.8028 -1.1275 m -0.2915 -1.232 l 0.7856 -0.0509 l',
      rgba: '886711257f8f37b4edc7df214ef21f3d608d4fe70d3bd67ce80e3afc59945254',
      charge: 1538,
    },
    {
      matrix: '0 2.5 2.5 0 7.0411 8.1258',
      width: '0.4',
      style: '1 J 0 j [0 0.6342] 0.1856 d',
      path: '1.3807 -1.3465 m 0.07 -1.9923 l -1.355 -0.4763 m -1.355 -0.4763 l',
      rgba: '995e87d6dad716077db564f0089821d60b68bd51c05b572e6005f527612c0eb0',
      charge: 2256,
    },
    {
      matrix: '-1.25 0 0 -1.25 8.1225 7.7365',
      width: '0.8',
      style: '2 J 0 j',
      path: '1.7804 3.358 m 3.3797 2.6898 -1.8938 0.7016 2.5684 0.2913 c',
      rgba: '1904665a28456c3cf1f7e18be6d23a8f120570ea2c1706c070a03b8758a3e3f5',
      charge: 3287,
    },
    {
      matrix: '-0.64 -0.48 -0.48 0.64 7.5476 8.5073',
      width: '1.25',
      style: '2 J 1 j [0 1.1575] 0.6289 d',
      path: '-5.682 4.3255 m 2.2836 -0.9509 2.2133 -4.6431 2.7045 2.1182 c',
      rgba: '30db0fcc255e79e9b37559299b139fbea7959c2abf21dead65d104efda87e212',
      charge: 3797,
    },
    {
      matrix: '1 -0.75 -0.75 -1 8.9387 7.1554',
      width: '0.8',
      style: '1 J 1 j',
      path: '3.7168 3.1819 m 2.2632 -0.0132 l',
      rgba: '6b61f4041c85a8fce3415da45c07bfb547a89bd14faac1b684dc68e41c8d7922',
      charge: 1216,
    },
    {
      matrix: '0.3 0.4 -0.4 0.3 7.5125 8.8497',
      width: '2',
      style: '1 J 1 j [5.2605 3.4503] 1.5823 d',
      path: '1.527 1.0627 m 1.527 1.0627 l',
      rgba: '3652c62e85005916a2b5be13ec5c9ed18d01a014e601b6fcaeb63a2a90ce222a',
      charge: 1102,
    },
    {
      matrix: '1.2 -1.6 1.6 1.2 7.4301 8.4865',
      width: '0.5',
      style: '2 J 2 j [0 0.77] 0.4823 d',
      path: '-0.7638 -1.1287 m 2.2126 -0.9886 0.1135 1.967 0.2963 -1.9482 c',
      rgba: 'd1e476f437d72762e9466833dbca8ccb6f6fa8f1d44cfe03430c14ee1eca6ab5',
      charge: 2430,
    },
    {
      matrix: '0.8 -0.6 0.6 0.8 7.6496 8.6537',
      width: '1',
      style: '0 J 0 j',
      path: '4.3845 -3.2134 m -4.0921 1.9773 l 2.5858 -0.9762 l',
      rgba: 'f0df78ff66c787da09344ddfc81364a427ad7c90d6b90e3215db8c3b16a427ec',
      charge: 2075,
    },
    {
      matrix: '-1 0 0 -1 8.0323 7.5265',
      width: '1',
      style: '2 J 2 j [1.1966 1.6793] 0.4714 d',
      path: '2.2732 2.724 m 2.1205 0.8298 l -4.7288 1.4463 l 4.153 -0.6758 l h',
      rgba: 'f1d208b3fd977e711cac3bab85124d2b2f997524da0dda3649e35805976cdc40',
      charge: 3548,
    },
    {
      matrix: '-1.92 0.56 0.56 1.92 8.5103 7.7227',
      width: '0.5',
      style: '0 J 0 j [1.2401 0.9448] 0.0735 d',
      path: '-1.2211 0.8161 m 2.4327 -0.8527 l',
      rgba: 'd9bee0084555a1fec9f7ae9f79d8b7ac1ab594f87666fdab7a4e8204209e7c72',
      charge: 1132,
    },
    {
      matrix: '2 0 0 -2 7.5243 7.9817',
      width: '0.5',
      style: '1 J 0 j',
      path: '-1.8729 1.1116 m 2.0124 -1.2408 2.2973 -1.926 0.9559 0.1895 c',
      rgba: '6458b93f6d80635e282d220901c844321ed059503373c1ee4889d4b211150e8d',
      charge: 2970,
    },
    {
      matrix: '1.5 -2 2 1.5 8.9294 8.7471',
      width: '0.4',
      style: '1 J 1 j',
      path: '-0.9087 -0.6605 m -1.019 0.376 -0.6769 1.3986 1.4736 0.6154 c',
      rgba: 'adee5a8b619be83e5d7d1e7b8524ef5894daa413b3e61096f1c4d3dd35e75596',
      charge: 2456,
    },
    {
      matrix: '-1.25 0 0 1.25 8.5431 7.278',
      width: '0.8',
      style: '2 J 1 j [0 1.2305] 0.274 d',
      path: '3.5847 3.2904 m 2.7575 -0.4113 l 1.1302 3.4811 m 1.1302 3.4811 l',
      rgba: 'e36d6b8e778da41a0646a79f04aad72ee7ebe0a8b014bdd38fd192d14f29106e',
      charge: 1444,
    },
    {
      matrix: '1.2 -1.6 -1.6 -1.2 7.2576 7.0141',
      width: '0.5',
      style: '2 J 2 j',
      path: '-1.8167 -0.5759 m 1.1551 0.5589 l -0.6689 2.4705 m -0.6689 2.4705 l',
      rgba: '0e879e064a280548ff9c028d9bbe2b1469732a219fec85a72e9073c95118dab1',
      charge: 1270,
    },
    {
      matrix: '0 0.8 0.8 0 8.9584 7.4729',
      width: '1.25',
      style: '2 J 0 j',
      path: '-5.0322 -5.395 m 0.7724 4.2687 l 1.8417 3.3218 l 3.3126 -2.4808 l h',
      rgba: 'ee1905167cff16a8da8c090de91b412fa5787a17cd453615a1b9dc6b99d83fe5',
      charge: 1838,
    },
    {
      matrix: '1.25 0 0 -1.25 7.9136 7.9759',
      width: '0.8',
      style: '2 J 0 j',
      path: '1.1459 1.1969 m 0.2036 -3.345 l -3.9109 -1.3806 l',
      rgba: '799adabe3d1bc13e575689bfde01ae3dc44b023eb36e708c779dd0cb19ba0f04',
      charge: 877,
    },
    {
      matrix: '2 1.5 1.5 -2 8.2236 8.4366',
      width: '0.4',
      style: '1 J 2 j',
      path: '-1.0188 1.7873 m -0.298 0.8233 -1.0937 1.278 1.6947 -1.738 c',
      rgba: 'fc6492ec92512aa9ef783b795e543473e7e7ac4b92ffbf00692fa8d045d03d99',
      charge: 2357,
    },
    {
      matrix: '0.48 -0.14 -0.14 -0.48 8.0231 8.7481',
      width: '2',
      style: '1 J 0 j [0 1.8813] 0.284 d',
      path: '-9.163 9.3724 m 0.798 9.4322 l',
      rgba: 'e503ce899b43f48be117411e90df57cf0a9d7b47b8b0891d9798b1b008e7bb48',
      charge: 3213,
    },
    {
      matrix: '1.2 -0.35 0.35 1.2 8.121 8.7882',
      width: '0.8',
      style: '1 J 0 j',
      path: '-1.0342 -3.0954 m -1.0342 -3.0954 l',
      rgba: '07a53795e0e51a8d112b4b0b408c20c6d2578b9253af67d646435551b617e1a2',
      charge: 1006,
    },
    {
      matrix: '1.92 0.56 -0.56 1.92 7.5187 8.9316',
      width: '0.5',
      style: '1 J 2 j [0 0.528] 0.1238 d',
      path: '-2.1605 1.1306 m 1.3701 1.8188 l -1.2698 -1.186 m -1.2698 -1.186 l',
      rgba: '0a91a4f2477ab9ee00e93e23f2a70ece04b6287ead370dd712501e9b7bf1a5fd',
      charge: 4821,
    },
    {
      matrix: '-1.92 -0.56 -0.56 1.92 7.1744 8.278',
      width: '0.5',
      style: '1 J 2 j [0 0.3224] 0.1206 d',
      path: '0.7989 2.1167 m 0.7989 2.1167 l',
      rgba: 'f12f99796f5c79c4ad8024cc031302b76453575ab56185ddf01bf3bd8e4522f6',
      charge: 1120,
    },
    {
      matrix: '-0.48 0.14 -0.14 -0.48 7.4047 7.334',
      width: '2',
      style: '1 J 0 j [0 3.1416] 1.7354 d',
      path: '-6.0385 3.0504 m 7.3026 -5.6012 l -9.9794 3.3511 l',
      rgba: 'c7dd7bd8515b79484ce09c17e929f7ce986c5acdaaa9049d57dfdefeb5eaff6a',
      charge: 6364,
    },
    {
      matrix: '-3.84 1.12 -1.12 -3.84 8.8544 8.1881',
      width: '0.25',
      style: '1 J 1 j [0 0.398] 0.1961 d',
      path: '-0.2488 0.7826 m 0.9568 0.3263 l -0.8838 -0.0925 l',
      rgba: '979f757f387e3069bd266df1ec49ff65f37c61c30ee4f20150c1f10ac30550af',
      charge: 4829,
    },
    {
      matrix: '2.4 -0.7 0.7 2.4 8.6804 7.2465',
      width: '0.4',
      style: '1 J 2 j',
      path: '-1.9997 -0.478 m -1.9997 -0.478 l',
      rgba: 'b019ec466fbdc858ff48ffe5bb0aacc19cfc9f120706ab6b7042324d0f8860ac',
      charge: 1000,
    },
    {
      matrix: '-2.4 -0.7 0.7 -2.4 7.772 8.6026',
      width: '0.4',
      style: '1 J 0 j [0 0.2868] 0.1458 d',
      path: '1.7968 1.3687 m -1.996 -1.9771 l 1.1977 -0.6855 m 1.1977 -0.6855 l',
      rgba: '13ca67ef52b14e838f441ab85be646ee9feea1a8a06fe0e55259a12b02fb6036',
      charge: 10_455,
    },
  ])("strokes $path with $width w $style under [$matrix] at the pen's own width", async ({ matrix, width, style, path, rgba, charge }) => {
    const content = `${matrix} cm ${width} w ${style} ${path} S`;
    const page = render(content, 16, 16);
    expect({ warnings: page.warnings, rgba: await rgbaHash(page), charge: spent(content, 16, 16) }).toStrictEqual({ warnings: [], rgba, charge });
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

// x' = x, y' = 0.5 x + y is the shear above with x and y exchanged, so the line along y at x = 3.5, which it keeps along y, is drawn as the line along x is under that shear: at w = 1, 1.1147 across, column 3 at full ink and 15 in each of columns 2 and 4. On a page 8 by 10 the line runs from y −5 to 15 in user space, at y + 1.75 on the page.
const transposed = (content: string): RenderedPage => render(`1 0.5 0 1 0 0 cm 1 w ${content} 3.5 -5 m 3.5 15 l S`, 8, 10);

describe('a pen thinner than a pixel under a shear with x and y exchanged', () => {
  const FULL = [0, 0, 15, 255, 15, 0, 0, 0];
  const NONE = [0, 0, 0, 0, 0, 0, 0, 0];

  it('draws a line of width 1 as wide as the widened pen is across it', () => {
    expect(drawn(transposed(''))).toStrictEqual(clean(Array.from({ length: 10 }, () => FULL)));
  });

  // [2 1] is on from y −5 to −3, −2 to 0, 1 to 3, 4 to 6 and 7 to 9, on the page from −3.25 to −1.25, −0.25 to 1.75, 2.75 to 4.75, 5.75 to 7.75 and 8.75 to 10.75: each dash ends 0.75 into rows 1, 4 and 7 and the next starts 0.75 into rows 2, 5 and 8.
  // A butt cap runs along the conjugate diameter of the widened pen to the line, which slants by 0.25 a pixel across, where a cap square to the line in user space would slant by 0.5. The sliver of the line in column 2, about 0.53 left of its centre, ends 0.13 higher and the one in column 4 0.13 lower: round(255 × 0.0573 × 0.62) = 9 and round(255 × 0.0573 × 0.88) = 13 at each end, and 6 and 2 at each start.
  it('draws each dash of a line of width 1 its own length along the line, with butt caps along the conjugate diameter of the widened pen', () => {
    const END = [0, 0, 9, 191, 13, 0, 0, 0];
    const START = [0, 0, 6, 64, 2, 0, 0, 0];
    expect(drawn(transposed('[2 1] 0 d'))).toStrictEqual(clean([FULL, END, START, FULL, END, START, FULL, END, START, FULL]));
  });

  // ISO 32000-1:2008, 8.4.3.6: [0 3] from a phase of 2.5 puts a zero-length dash every 3 from y −4.5, on the page at −2.75, 0.25, 3.25, 6.25 and 9.25. Each square cap is oriented along the line and drawn as the parallelogram around the widened pen with two sides along the line and two along its conjugate diameter, which slants by 0.25 a pixel across: 1.1147 across the line and 1.149 along it, 0.82 of a pixel in the row of its centre and 0.32 in the row above.
  it('draws the square cap of each zero-length dash along the line and along the conjugate diameter of the widened pen', () => {
    const CENTRE = [0, 0, 10, 210, 14, 0, 0, 0];
    const ABOVE = [0, 0, 7, 83, 3, 0, 0, 0];
    expect(drawn(transposed('2 J [0 3] 2.5 d'))).toStrictEqual(clean([CENTRE, NONE, ABOVE, CENTRE, NONE, ABOVE, CENTRE, NONE, ABOVE, CENTRE]));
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

  // ISO 32000-1:2008, 8.4.3.6: dash lengths and phase are in user space. Under x by 2 and y by 0.5 a pen 0.75 wide is 1.5 across along x and raised to 1 along y, and [1 1] from a phase of 0.5 along x is on for 2 pixels and off for 2, starting 1 pixel into the first dash: on from x 0 to 1, 3 to 5 and 7 to 8.
  it('starts the dashes of a widened pen at the phase in user space', () => {
    const page = render('2 0 0 0.5 0 0 cm 0.75 w [1 1] 0.5 d 0 7 m 4 7 l S', 8, 6);
    expect(drawn(page)).toStrictEqual(clean(inked(8, 6, block(0, 3, 1, 4), block(3, 3, 5, 4), block(7, 3, 8, 4))));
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

  // Under x by 4 and y by 0.25 a pen 3 wide is 12 pixels across along x and 0.75 along y, raised to 1. The line along y at x −3 on the page, 2 beyond the guard box, reaches 6 to either side, over columns 0 to 2 of rows 1 to 4: the reach of the pen's larger diameter, 6 × √2 under round joins, takes it in, where that of its smaller, 0.5 × √2, would not.
  it('draws a stroke beyond the guard box that the reach of its pen along its larger diameter takes in', () => {
    expect(drawn(render('4 0 0 0.25 0 0 cm 3 w 1 j -0.75 4 m -0.75 20 l S', 8, 6))).toStrictEqual(clean(inked(8, 6, block(0, 1, 3, 5))));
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
    expect(drawn(page)).toStrictEqual({
      warnings: [{ kind: 'paint-not-drawn', detail: 'paint 0 is not drawn: Invalid stroke width or miter limit.' }],
      ink: inked(8, 6, block(1, 1, 3, 3)),
    });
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
  it('draws a straight line of any width under a pixel across under a similarity as it draws the width 0', async () => {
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
    await fc.assert(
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
