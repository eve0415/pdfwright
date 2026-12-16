import type { PagePlacement } from '../../document/pageGeometry.ts';
import type { RenderedPage } from '../renderPage.ts';
import type { RenderSize } from './deviceSpace.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { pageGeometry } from '../../document/pageGeometry.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { buildPdf } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage } from '../renderPage.ts';

import { deviceSpace } from './deviceSpace.ts';

const MEDIA = [0, 0, 600, 800] as const;

const geometryOf = (
  rect: readonly [number, number, number, number],
  rotate = 0,
  userUnit = 1,
  media: readonly [number, number, number, number] = MEDIA,
): PagePlacement => pageGeometry({ box: { rect, explicit: true }, mediaBox: { rect: media, explicit: true }, rotate, userUnit }, 'CropBox');

// The device space with each matrix entry's zero sign dropped, since a product of 0 and a negative number is -0 and the sign of a zero moves no pixel.
const spaceOf = (geometry: PagePlacement, size: RenderSize, memory = new RenderMemory()) => {
  const space = deviceSpace(geometry, size, memory);
  return { ...space, matrix: space.matrix.map(value => value + 0) };
};

const documentOf = (entries: string, content = '') => loadDocument(textPdfBytes({ pages: [{ content, entries }] }));

// A page whose MediaBox is `media` and which has nothing else.
const pageOf = (media: string): ReturnType<typeof loadDocument> =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[${media}]>>` },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

const symbols = new Map([
  ['.', [255, 255, 255, 255]],
  ['R', [255, 0, 0, 255]],
  ['G', [0, 255, 0, 255]],
  ['P', [255, 64, 64, 255]],
]);

// One letter for each pixel, rows top to bottom: `.` is paper, `R` red, `G` green and `P` red at coverage 191 of 255 over paper.
const grid = (...rows: ReadonlyArray<string>): Array<number> =>
  rows.flatMap(row =>
    Array.from(row, symbol => symbol).flatMap(symbol => {
      const pixel = symbols.get(symbol);
      if (pixel === undefined) {
        throw new RangeError(`no pixel for ${symbol}`);
      }
      return pixel;
    }),
  );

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

const red = (columns: ReadonlyArray<number>, rows: ReadonlyArray<number>): Array<Ink> =>
  rows.flatMap(row => columns.map((column): Ink => [column, row, 255, 0, 0, 255]));

const range = (first: number, last: number): Array<number> => Array.from({ length: last - first + 1 }, (_, index) => first + index);

describe('deviceSpace', () => {
  it('maps each rotation of a 100 by 50 box at 144 pixels per inch', () => {
    // The box [10 20 110 70] at scale 2: the unrotated page space goes to the rotated box with its lower left corner at the origin, then x scales by 2 and y turns down from the buffer's bottom edge at 2 × the rotated height.
    // Rotate 0: x' = x - 10 and y' = y - 20 in a 100 by 50 box, so the device x is 2x - 20 and the device y is 100 - 2(y - 20) = -2y + 140.
    expect(spaceOf(geometryOf([10, 20, 110, 70]), { kind: 'resolution', pixelsPerInch: 144 })).toStrictEqual({
      width: 200,
      height: 100,
      scale: 2,
      matrix: [2, 0, 0, -2, -20, 140],
      page: { left: 0, top: 0, right: 200, bottom: 100 },
    });
    // Rotate 90: x' = y - 20 and y' = 110 - x in a 50 by 100 box, so the device x is 2y - 40 and the device y is 200 - 2(110 - x) = 2x - 20.
    expect(spaceOf(geometryOf([10, 20, 110, 70], 90), { kind: 'resolution', pixelsPerInch: 144 })).toStrictEqual({
      width: 100,
      height: 200,
      scale: 2,
      matrix: [0, 2, 2, 0, -40, -20],
      page: { left: 0, top: 0, right: 100, bottom: 200 },
    });
    // Rotate 180: x' = 110 - x and y' = 70 - y in a 100 by 50 box, so the device x is 220 - 2x and the device y is 100 - 2(70 - y) = 2y - 40.
    expect(spaceOf(geometryOf([10, 20, 110, 70], 180), { kind: 'resolution', pixelsPerInch: 144 })).toStrictEqual({
      width: 200,
      height: 100,
      scale: 2,
      matrix: [-2, 0, 0, 2, 220, -40],
      page: { left: 0, top: 0, right: 200, bottom: 100 },
    });
    // Rotate 270: x' = 70 - y and y' = x - 10 in a 50 by 100 box, so the device x is 140 - 2y and the device y is 200 - 2(x - 10) = 220 - 2x.
    expect(spaceOf(geometryOf([10, 20, 110, 70], 270), { kind: 'resolution', pixelsPerInch: 144 })).toStrictEqual({
      width: 100,
      height: 200,
      scale: 2,
      matrix: [0, -2, -2, 0, 140, 220],
      page: { left: 0, top: 0, right: 100, bottom: 200 },
    });
  });

  it('scales by the UserUnit as well as by the resolution', () => {
    // A 4 by 3 box with UserUnit 2 is 8 by 6 points, so at 72 pixels per inch it is 8 by 6 pixels, and y turns down from 6.
    expect(deviceSpace(geometryOf([0, 0, 4, 3], 0, 2), PPI_72, new RenderMemory())).toStrictEqual({
      width: 8,
      height: 6,
      scale: 1,
      matrix: [2, 0, 0, -2, 0, 6],
      page: { left: 0, top: 0, right: 8, bottom: 6 },
    });
    // At 144 pixels per inch the scale doubles, and the matrix is the geometry's UserUnit matrix times 2.
    expect(deviceSpace(geometryOf([0, 0, 4, 3], 0, 2), { kind: 'resolution', pixelsPerInch: 144 }, new RenderMemory())).toMatchObject({
      width: 16,
      height: 12,
      scale: 2,
      matrix: [4, 0, 0, -4, 0, 12],
    });
  });

  it('keeps the unrounded size in the matrix and the page clip when the buffer is rounded', () => {
    // A 5 by 5 box at 90 pixels per inch is 6.25 by 6.25 device pixels, a 6 by 6 buffer: the page clip is cut at the buffer's edge and y turns down from 6.25.
    expect(deviceSpace(geometryOf([0, 0, 5, 5]), { kind: 'resolution', pixelsPerInch: 90 }, new RenderMemory())).toStrictEqual({
      width: 6,
      height: 6,
      scale: 1.25,
      matrix: [1.25, 0, 0, -1.25, 0, 6.25],
      page: { left: 0, top: 0, right: 6, bottom: 6 },
    });
    // At 108 pixels per inch it is 7.5 by 7.5, rounded up to an 8 by 8 buffer, and the page clip ends at 7.5, short of the buffer's edge.
    expect(deviceSpace(geometryOf([0, 0, 5, 5]), { kind: 'resolution', pixelsPerInch: 108 }, new RenderMemory())).toStrictEqual({
      width: 8,
      height: 8,
      scale: 1.5,
      matrix: [1.5, 0, 0, -1.5, 0, 7.5],
      page: { left: 0, top: 0, right: 7.5, bottom: 7.5 },
    });
  });

  it.each([
    { name: 'rounds 6.25 down', box: [5, 5], ppi: 90, size: [6, 6] },
    { name: 'rounds 6.944 up', box: [5, 5], ppi: 100, size: [7, 7] },
    { name: 'rounds 7.5 up', box: [5, 5], ppi: 108, size: [8, 8] },
    { name: 'rounds 4.5 up', box: [3, 3], ppi: 108, size: [5, 5] },
    { name: 'rounds each side on its own', box: [4, 3], ppi: 100, size: [6, 4] },
    { name: 'rounds 2.028 down and 1.521 up at a fractional resolution', box: [4, 3], ppi: 36.5, size: [2, 2] },
    { name: 'is exact at 144 pixels per inch', box: [4, 3], ppi: 144, size: [8, 6] },
    { name: 'is at least one pixel on each side', box: [0.2, 0.2], ppi: 72, size: [1, 1] },
  ] as const)('sizes the buffer so that a $box[0] by $box[1] box at $ppi pixels per inch $name', ({ box, ppi, size }) => {
    const space = deviceSpace(geometryOf([0, 0, box[0], box[1]]), { kind: 'resolution', pixelsPerInch: ppi }, new RenderMemory());
    expect([space.width, space.height]).toStrictEqual(size);
  });

  it.each([
    // The scale is min(60 / 4, 30 / 3) = 10: the height decides.
    { name: 'a wide page limited by the height', box: [4, 3], fit: [60, 30], scale: 10, size: [40, 30], page: [40, 30] },
    // The scale is min(20 / 4, 60 / 3) = 5: the width decides.
    { name: 'a wide page limited by the width', box: [4, 3], fit: [20, 60], scale: 5, size: [20, 15], page: [20, 15] },
    // The scale is min(60 / 3, 20 / 4) = 5: the height decides.
    { name: 'a tall page limited by the height', box: [3, 4], fit: [60, 20], scale: 5, size: [15, 20], page: [15, 20] },
    // The scale is min(30 / 3, 80 / 4) = 10: the width decides.
    { name: 'a tall page limited by the width', box: [3, 4], fit: [30, 80], scale: 10, size: [30, 40], page: [30, 40] },
    // The scale is min(10 / 4, 10 / 3) = 2.5, the height is 7.5 rounded up to 8, and the page clip ends at 7.5.
    { name: 'a page whose height rounds up', box: [4, 3], fit: [10, 10], scale: 2.5, size: [10, 8], page: [10, 7.5] },
  ] as const)('fits $name', ({ box, fit, scale, size, page }) => {
    const space = deviceSpace(geometryOf([0, 0, box[0], box[1]]), { kind: 'fit', width: fit[0], height: fit[1] }, new RenderMemory());
    expect(space.scale).toBe(scale);
    expect([space.width, space.height]).toStrictEqual(size);
    expect(space.page).toStrictEqual({ left: 0, top: 0, right: page[0], bottom: page[1] });
    expect(space.matrix).toStrictEqual([scale, 0, 0, -scale, 0, box[1] * scale]);
  });

  it('puts a rotated page in the box by its rotated size', () => {
    // A 4 by 3 box rotated 90 degrees is 3 wide and 4 tall: the scale is min(30 / 3, 20 / 4) = 5, so the buffer is 15 by 20.
    expect(deviceSpace(geometryOf([0, 0, 4, 3], 90), { kind: 'fit', width: 30, height: 20 }, new RenderMemory())).toMatchObject({
      scale: 5,
      width: 15,
      height: 20,
    });
  });

  it('accepts a buffer of exactly maxPixels and refuses one pixel more, before anything is allocated', () => {
    expect(deviceSpace(geometryOf([0, 0, 4, 3]), PPI_72, new RenderMemory({ maxPixels: 12 }))).toMatchObject({ width: 4, height: 3 });
    expect(() => deviceSpace(geometryOf([0, 0, 4, 3]), PPI_72, new RenderMemory({ maxPixels: 11 }))).toThrow(ResourceLimitError);
    expect(() => deviceSpace(geometryOf([0, 0, 4, 3]), PPI_72, new RenderMemory({ maxPixels: 11 }))).toThrow(
      expect.objectContaining({ reason: 'max-render-pixels' }),
    );
  });

  it('counts the rounded buffer, not the exact area, against maxPixels', () => {
    // A 5 by 5 box at 90 pixels per inch is 6.25 by 6.25 = 39.06 exact pixels and a 6 by 6 = 36 pixel buffer.
    const size = { kind: 'resolution', pixelsPerInch: 90 } as const;
    expect(deviceSpace(geometryOf([0, 0, 5, 5]), size, new RenderMemory({ maxPixels: 36 }))).toMatchObject({ width: 6, height: 6 });
    expect(() => deviceSpace(geometryOf([0, 0, 5, 5]), size, new RenderMemory({ maxPixels: 35 }))).toThrow(
      expect.objectContaining({ reason: 'max-render-pixels' }),
    );
  });

  it('refuses an area whose RGBA bytes are not a safe integer however large maxPixels is', () => {
    const memory = new RenderMemory({ maxPixels: Number.MAX_SAFE_INTEGER });
    // 1e9 by 1e9 pixels is 1e18, past 2^53, so no maxPixels admits it.
    expect(() => deviceSpace(geometryOf([0, 0, 1e9, 1e9], 0, 1, [0, 0, 1e9, 1e9]), PPI_72, memory)).toThrow(ResourceLimitError);
    expect(() => deviceSpace(geometryOf([0, 0, 1e9, 1e9], 0, 1, [0, 0, 1e9, 1e9]), PPI_72, memory)).toThrow(
      expect.objectContaining({ reason: 'max-render-pixels' }),
    );
    // 47,453,132 squared times 4 is 9,007,198,946,437,696 bytes, inside 2^53 − 1, and passes a limit that large; one pixel more on each side is 9,007,199,326,062,756 bytes, past it, though its area of 2,251,799,831,515,689 pixels is a safe integer.
    expect(deviceSpace(geometryOf([0, 0, 47_453_132, 47_453_132], 0, 1, [0, 0, 47_453_132, 47_453_132]), PPI_72, memory)).toMatchObject({
      width: 47_453_132,
      height: 47_453_132,
    });
    expect(() => deviceSpace(geometryOf([0, 0, 47_453_133, 47_453_133], 0, 1, [0, 0, 47_453_133, 47_453_133]), PPI_72, memory)).toThrow(
      expect.objectContaining({ reason: 'max-render-pixels' }),
    );
  });

  it('refuses a size that is not finite', () => {
    // A scale of 1e308 / 72 times 600 points overflows to Infinity.
    expect(() => deviceSpace(geometryOf([0, 0, 600, 800]), { kind: 'resolution', pixelsPerInch: 1e308 }, new RenderMemory())).toThrow(ResourceLimitError);
    expect(() => deviceSpace(geometryOf([0, 0, 600, 800]), { kind: 'resolution', pixelsPerInch: 1e308 }, new RenderMemory())).toThrow(
      expect.objectContaining({ reason: 'max-render-pixels' }),
    );
  });
});

describe('device space through renderPage', () => {
  it('draws each box of one page at its own size and position', () => {
    // Every box holds the marker, a 2 by 1 rectangle at x 40 to 42 and y 50 to 51; the box's own origin and top edge decide where it lands: column = 40 - left, row = top - 51.
    const content = '1 0 0 rg 40 50 2 1 re f';
    const entries = '/CropBox[10 20 110 70]/BleedBox[30 40 90 80]/TrimBox[36 44 90 74]/ArtBox[38 48 78 92]';
    const document = documentOf(entries, content);
    const expected = [
      { box: 'CropBox', size: [100, 50], ink: red([30, 31], [19]) },
      { box: 'BleedBox', size: [60, 40], ink: red([10, 11], [29]) },
      { box: 'TrimBox', size: [54, 30], ink: red([4, 5], [23]) },
      { box: 'ArtBox', size: [40, 44], ink: red([2, 3], [41]) },
      { box: 'MediaBox', size: [600, 800], ink: red([40, 41], [749]) },
    ] as const;
    for (const { box, size, ink: marker } of expected) {
      const page = renderPage(document, 0, { size: PPI_72, box });
      expect({ box, size: [page.width, page.height], warnings: page.warnings, ink: ink(page) }).toStrictEqual({ box, size, warnings: [], ink: marker });
    }
  });

  it('draws the CropBox by default', () => {
    const page = renderPage(documentOf('/CropBox[10 20 110 70]/ArtBox[38 48 78 92]', '1 0 0 rg 40 50 2 1 re f'), 0, { size: PPI_72 });
    expect([page.width, page.height, ink(page)]).toStrictEqual([100, 50, red([30, 31], [19])]);
  });

  // The page is 4 by 3 points with a red 2 by 1 rectangle at the lower left and a green 1 by 1 square above it, so no reflection or other rotation of the result gives the same pixels.
  const lShape = '1 0 0 rg 0 0 2 1 re f 0 1 0 rg 0 1 1 1 re f';

  it.each([
    {
      rotate: '0',
      size: [4, 3],
      // The marker stays at the lower left.
      rows: ['....', 'G...', 'RR..'],
    },
    {
      rotate: '90',
      size: [3, 4],
      // Clockwise: x' = y and the device row is x, so the red cells (0, 0) and (1, 0) are column 0 of rows 0 and 1, and the green cell (0, 1) is column 1 of row 0.
      rows: ['RG.', 'R..', '...', '...'],
    },
    {
      rotate: '180',
      size: [4, 3],
      // The device column is 3 - x and the device row is y, so red cells (0, 0) and (1, 0) are columns 3 and 2 of row 0, and green (0, 1) is column 3 of row 1.
      rows: ['..RR', '...G', '....'],
    },
    {
      rotate: '270',
      size: [3, 4],
      // The device column is 2 - y and the device row is 3 - x, so red cells (0, 0) and (1, 0) are column 2 of rows 3 and 2, and green (0, 1) is column 1 of row 3.
      rows: ['...', '...', '..R', '.GR'],
    },
    {
      rotate: '-90',
      size: [3, 4],
      // Normalised to 270.
      rows: ['...', '...', '..R', '.GR'],
    },
    {
      rotate: '450',
      size: [3, 4],
      // Normalised to 90.
      rows: ['RG.', 'R..', '...', '...'],
    },
  ] as const)('rotates the page by $rotate degrees', ({ rotate, size, rows }) => {
    const page = renderPage(documentOf(`/CropBox[0 0 4 3]/Rotate ${rotate}`, lShape), 0, { size: PPI_72 });
    expect([page.width, page.height, page.warnings]).toStrictEqual([...size, []]);
    expect([...page.rgba]).toStrictEqual(grid(...rows));
  });

  it('scales a page by its UserUnit', () => {
    // The 4 by 3 box is 8 by 6 pixels at UserUnit 2: the red rectangle x 0 to 2, y 0 to 1 is columns 0 to 3 of rows 4 and 5, and the green square x 0 to 1, y 1 to 2 is columns 0 and 1 of rows 2 and 3.
    const page = renderPage(documentOf('/CropBox[0 0 4 3]/UserUnit 2', lShape), 0, { size: PPI_72 });
    expect([page.width, page.height, page.warnings]).toStrictEqual([8, 6, []]);
    expect([...page.rgba]).toStrictEqual(grid('........', '........', 'GG......', 'GG......', 'RRRR....', 'RRRR....'));
  });

  it('rotates and scales a page together', () => {
    // At UserUnit 2 and Rotate 90 the page is 6 by 8 pixels with the pixel cell (i, j) of the unrotated page at column j and row i: red is columns 0 and 1 of rows 0 to 3, and green is columns 2 and 3 of rows 0 and 1.
    const page = renderPage(documentOf('/CropBox[0 0 4 3]/UserUnit 2/Rotate 90', lShape), 0, { size: PPI_72 });
    expect([page.width, page.height, page.warnings]).toStrictEqual([6, 8, []]);
    expect([...page.rgba]).toStrictEqual(grid('RRGG..', 'RRGG..', 'RR....', 'RR....', '......', '......', '......', '......'));
  });

  it.each([
    // The scale is min(20 / 4, 60 / 3) = 5, so the 1 by 1 square at the origin is 5 by 5 pixels in a 20 by 15 buffer.
    { name: 'a wide page limited by the width', crop: '0 0 4 3', fit: [20, 60], size: [20, 15], columns: range(0, 4), rows: range(10, 14) },
    // The scale is min(60 / 4, 30 / 3) = 10, a 40 by 30 buffer, and the square is 10 by 10.
    { name: 'a wide page limited by the height', crop: '0 0 4 3', fit: [60, 30], size: [40, 30], columns: range(0, 9), rows: range(20, 29) },
    // The scale is min(60 / 3, 20 / 4) = 5, a 15 by 20 buffer, and the square is 5 by 5.
    { name: 'a tall page limited by the height', crop: '0 0 3 4', fit: [60, 20], size: [15, 20], columns: range(0, 4), rows: range(15, 19) },
    // The scale is min(30 / 3, 80 / 4) = 10, a 30 by 40 buffer, and the square is 10 by 10.
    { name: 'a tall page limited by the width', crop: '0 0 3 4', fit: [30, 80], size: [30, 40], columns: range(0, 9), rows: range(30, 39) },
  ] as const)('fits $name without stretching it', ({ crop, fit, size, columns, rows }) => {
    const document = documentOf(`/CropBox[${crop}]`, '1 0 0 rg 0 0 1 1 re f');
    const page = renderPage(document, 0, { size: { kind: 'fit', width: fit[0], height: fit[1] } });
    expect([page.width, page.height, page.warnings, ink(page)]).toStrictEqual([...size, [], red(columns, rows)]);
  });

  it('fits a 1024 by 1024 buffer by default', () => {
    const page = renderPage(documentOf('/CropBox[0 0 4 3]'), 0);
    expect([page.width, page.height]).toStrictEqual([1024, 768]);
  });

  it('keeps the content at the scale when the buffer is rounded up past the page', () => {
    // A 4 by 3 page at 90 pixels per inch is 5 by 3.75 device pixels in a 5 by 4 buffer, so the last row is covered for 0.75 of its height by the page: byte 191 of 255, which over paper is green and blue 255 - 191 = 64.
    // The fill runs a point past the page's bottom edge, so that the page alone cuts the last row; stretched to the buffer, the last row would be fully red.
    const page = renderPage(documentOf('/CropBox[0 0 4 3]', '1 0 0 rg 0 -1 4 4 re f'), 0, { size: { kind: 'resolution', pixelsPerInch: 90 } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([5, 4, []]);
    expect([...page.rgba]).toStrictEqual(grid('RRRRR', 'RRRRR', 'RRRRR', 'PPPPP'));
  });

  it('cuts the page at the buffer when the buffer is rounded down', () => {
    // A 5 by 5 page at 90 pixels per inch is 6.25 by 6.25 device pixels in a 6 by 6 buffer, and the page fills every pixel of it.
    const page = renderPage(documentOf('/CropBox[0 0 5 5]', '1 0 0 rg 0 0 5 5 re f'), 0, { size: { kind: 'resolution', pixelsPerInch: 90 } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([6, 6, []]);
    expect([...page.rgba]).toStrictEqual(grid('RRRRRR', 'RRRRRR', 'RRRRRR', 'RRRRRR', 'RRRRRR', 'RRRRRR'));
  });

  it('draws nothing outside the page box', () => {
    // The rectangle x 2 to 6, y 0 to 3 passes the right edge of a 4 by 3 page: the columns 2 and 3 are red and nothing else is drawn.
    const page = renderPage(documentOf('/CropBox[0 0 4 3]', '1 0 0 rg 2 0 4 3 re f'), 0, { size: PPI_72 });
    expect([...page.rgba]).toStrictEqual(grid('..RR', '..RR', '..RR'));
  });

  describe('limits', () => {
    it('renders a page of exactly maxPixels at its exact size', () => {
      const page = renderPage(documentOf('/CropBox[0 0 4 3]', '1 0 0 rg 0 0 4 3 re f'), 0, { size: PPI_72, maxPixels: 12 });
      expect([page.width, page.height]).toStrictEqual([4, 3]);
      expect([...page.rgba]).toStrictEqual(grid('RRRR', 'RRRR', 'RRRR'));
    });

    it('refuses a page one pixel past maxPixels', () => {
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: PPI_72, maxPixels: 11 })).toThrow(ResourceLimitError);
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: PPI_72, maxPixels: 11 })).toThrow(
        expect.objectContaining({ reason: 'max-render-pixels' }),
      );
    });

    it('counts the rounded buffer of a fractional size against maxPixels', () => {
      const size = { kind: 'resolution', pixelsPerInch: 90 } as const;
      const document = documentOf('/CropBox[0 0 5 5]');
      expect(renderPage(document, 0, { size, maxPixels: 36 })).toMatchObject({ width: 6, height: 6 });
      expect(() => renderPage(document, 0, { size, maxPixels: 35 })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    });

    it('takes a maxPixels of 0 as a limit that refuses every page', () => {
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: PPI_72, maxPixels: 0 })).toThrow(ResourceLimitError);
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: PPI_72, maxPixels: 0 })).toThrow(
        expect.objectContaining({ reason: 'max-render-pixels' }),
      );
    });

    it('applies the default limit of 2,097,152 pixels', () => {
      // A MediaBox of 1,448 by 1,448 points at 72 pixels per inch is 2,096,704 pixels; one of 1,449 by 1,448 is 2,098,152, past the limit.
      expect(renderPage(pageOf('0 0 1448 1448'), 0, { size: PPI_72 })).toMatchObject({ width: 1448, height: 1448 });
      expect(() => renderPage(pageOf('0 0 1449 1448'), 0, { size: PPI_72 })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    });

    it('refuses an enormous page with max-render-pixels rather than failing to allocate its buffer', () => {
      // 1e9 by 1e9 pixels would need 4e18 bytes, which allocating throws a RangeError for, and the area is not even a safe integer.
      const huge = pageOf('0 0 1000000000 1000000000');
      expect(() => renderPage(huge, 0, { size: PPI_72 })).toThrow(ResourceLimitError);
      expect(() => renderPage(huge, 0, { size: PPI_72 })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
      expect(() => renderPage(huge, 0, { size: PPI_72, maxPixels: Number.MAX_SAFE_INTEGER })).toThrow(ResourceLimitError);
      expect(() => renderPage(huge, 0, { size: PPI_72, maxPixels: Number.MAX_SAFE_INTEGER })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    });

    it('refuses a safe area past maxPixels before allocating its 40 gigabytes', () => {
      expect(() => renderPage(pageOf('0 0 100000 100000'), 0, { size: PPI_72 })).toThrow(ResourceLimitError);
      expect(() => renderPage(pageOf('0 0 100000 100000'), 0, { size: PPI_72 })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    });

    it('refuses a size that is not finite', () => {
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: { kind: 'resolution', pixelsPerInch: 1e308 } })).toThrow(ResourceLimitError);
      expect(() => renderPage(documentOf('/CropBox[0 0 4 3]'), 0, { size: { kind: 'resolution', pixelsPerInch: 1e308 } })).toThrow(
        expect.objectContaining({ reason: 'max-render-pixels' }),
      );
    });
  });
});
