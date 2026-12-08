import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';

type Engine = 'gs' | 'mutool' | 'pdftoppm';

const ENGINES = ['gs', 'mutool', 'pdftoppm'] as const satisfies Array<Engine>;

// One and two pixels to the point.
const RESOLUTIONS = [72, 144] as const;

/** A rendered page as its ink, 255 minus the red sample of black strokes on white paper, rows from the top. */
interface InkImage {
  readonly width: number;
  readonly height: number;
  readonly ink: Uint8Array;
}

// A binary PPM with 8-bit samples; Ghostscript writes a comment line after the magic number, and exactly one whitespace byte follows the maxval.
const parsePpm = (bytes: Uint8Array): InkImage => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('the renderer wrote no 8-bit binary PPM');
  }
  const [width, height] = [Number(header[1]), Number(header[2])];
  const samples = bytes.subarray(header[0].length);
  if (samples.length !== width * height * 3) {
    throw new Error(`a ${String(width)} by ${String(height)} PPM holds ${String(samples.length)} sample bytes`);
  }
  return { width, height, ink: Uint8Array.from({ length: width * height }, (_, pixel) => 255 - (samples[pixel * 3] ?? Number.NaN)) };
};

// Page 1 of `pdf` with each renderer's graphics anti-aliasing on and the CropBox as the image, as renderPage.oracle.test.ts renders it. Ghostscript's ppmraw device writes the same samples as png16m without a PNG to decode, and only the exit code is read, since MuPDF warns on standard error on every run that it has no ICC support.
const renderWith = async (engine: Engine, pdf: Uint8Array, pixelsPerInch: number): Promise<InkImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-render-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
  const resolution = String(pixelsPerInch);
  if (engine === 'gs') {
    await runChecked('gs', [
      '-q',
      '-dSAFER',
      '-dBATCH',
      '-dNOPAUSE',
      '-sDEVICE=ppmraw',
      `-r${resolution}`,
      '-dGraphicsAlphaBits=4',
      '-dTextAlphaBits=4',
      '-dOverprint=/disable',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      `-sOutputFile=${output}`,
      input,
    ]);
  } else if (engine === 'mutool') {
    await runChecked('mutool', ['draw', '-q', '-r', resolution, '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  } else {
    await runChecked('pdftoppm', ['-r', resolution, '-f', '1', '-l', '1', '-singlefile', '-cropbox', input, path.join(directory.path, 'page')]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

const rendered = (pdf: Uint8Array, pixelsPerInch: number): InkImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch } });
  return {
    width: page.width,
    height: page.height,
    ink: Uint8Array.from({ length: page.width * page.height }, (_, pixel) => 255 - (page.rgba[pixel * 4] ?? Number.NaN)),
  };
};

// The page is 170 by 100 points. Its first two rows of five cells, 32 points square, hold the shapes at a pen width of 0.001 point and then of 0; below them, from 70 points down, a dashed line of each width. Every coordinate below is in points from the top left, and every shape sits off the pixel grid at 72 and at 144 pixels per inch.
const WIDTH = 170;
const HEIGHT = 100;
const CELL = 32;
const PEN_WIDTHS = [0.001, 0] as const;
const SHAPES = ['horizontal', 'vertical', 'diagonal', 'rectangle', 'circle'] as const;
type Shape = (typeof SHAPES)[number];

const DASH_LEFT = 5.3;
const DASH_RIGHT = 165.3;
const DASH_TOP = 70.35;
const DASH_PITCH = 12;
// The pattern `[3 2] 0 d` repeats every 5 points, so a line of 160 points holds 32 dashes of 3 points, the last ending 2 points before the line does.
const DASHES = 32;

const cellOrigin = (shape: Shape, penRow: number) => ({ x: SHAPES.indexOf(shape) * CELL, y: penRow * CELL });

const LINES = {
  horizontal: (x: number, y: number) => ({ x0: x + 3.3, y0: y + 16.35, x1: x + 27.3, y1: y + 16.35 }),
  vertical: (x: number, y: number) => ({ x0: x + 16.35, y0: y + 3.3, x1: x + 16.35, y1: y + 27.3 }),
  diagonal: (x: number, y: number) => ({ x0: x + 4.3, y0: y + 4.6, x1: x + 26.3, y1: y + 26.6 }),
} as const;

const RECTANGLE = { left: 4.3, top: 7.35, right: 28.3, bottom: 23.35 } as const;
const CIRCLE = { x: 16.4, y: 16.6, radius: 11 } as const;
// The control point offset of a Bézier quarter circle, 4 (√2 - 1) / 3 of the radius.
const KAPPA = 0.5522847498307936;

// PDF user space has its origin at the bottom left.
const flip = (top: number): number => HEIGHT - top;

const numbers = (values: ReadonlyArray<number>): string => values.map(String).join(' ');

const shapeContent = (shape: Shape, penRow: number): string => {
  const { x, y } = cellOrigin(shape, penRow);
  if (shape === 'horizontal' || shape === 'vertical' || shape === 'diagonal') {
    const line = LINES[shape](x, y);
    return `${String(line.x0)} ${String(flip(line.y0))} m ${String(line.x1)} ${String(flip(line.y1))} l S`;
  }
  if (shape === 'rectangle') {
    return `${String(x + RECTANGLE.left)} ${String(flip(y + RECTANGLE.bottom))} ${String(RECTANGLE.right - RECTANGLE.left)} ${String(RECTANGLE.bottom - RECTANGLE.top)} re S`;
  }
  const [cx, cy, r] = [x + CIRCLE.x, flip(y + CIRCLE.y), CIRCLE.radius];
  const k = r * KAPPA;
  return [
    `${numbers([cx + r, cy])} m`,
    `${numbers([cx + r, cy + k, cx + k, cy + r, cx, cy + r])} c`,
    `${numbers([cx - k, cy + r, cx - r, cy + k, cx - r, cy])} c`,
    `${numbers([cx - r, cy - k, cx - k, cy - r, cx, cy - r])} c`,
    `${numbers([cx + k, cy - r, cx + r, cy - k, cx + r, cy])} c`,
    'h S',
  ].join(' ');
};

const content = [
  ...PEN_WIDTHS.flatMap((penWidth, penRow) => ['q', `${String(penWidth)} w`, ...SHAPES.map(shape => shapeContent(shape, penRow)), 'Q']),
  ...PEN_WIDTHS.flatMap((penWidth, penRow) => {
    const y = HEIGHT - (DASH_TOP + penRow * DASH_PITCH);
    return ['q', `${String(penWidth)} w`, '[3 2] 0 d', `${String(DASH_LEFT)} ${String(y)} m ${String(DASH_RIGHT)} ${String(y)} l S`, 'Q'];
  }),
].join('\n');

const PDF = buildPdf([
  {
    xref: 'classic',
    trailer: '/Root 1 0 R',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Contents 4 0 R/Resources<<>>>>` },
      { number: 4, body: streamBody('', content) },
    ],
  },
]).bytes;

interface PageRenders {
  readonly pixelsPerInch: number;
  readonly drawn: InkImage;
  readonly engines: ReadonlyArray<readonly [Engine, InkImage]>;
}

const PAGES: ReadonlyArray<PageRenders> = await Promise.all(
  RESOLUTIONS.map(async pixelsPerInch => ({
    pixelsPerInch,
    drawn: rendered(PDF, pixelsPerInch),
    engines: await Promise.all(ENGINES.map(async engine => [engine, await renderWith(engine, PDF, pixelsPerInch)] as const)),
  })),
);

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

// The pixels of `area`, given in points from the top left, that any part of it touches.
const pixelsOf = (area: PixelRect, pixelsPerInch: number): PixelRect => {
  const scale = pixelsPerInch / 72;
  return {
    left: Math.floor(area.left * scale),
    top: Math.floor(area.top * scale),
    right: Math.ceil(area.right * scale),
    bottom: Math.ceil(area.bottom * scale),
  };
};

const cellArea = (shape: Shape, penRow: number): PixelRect => {
  const { x, y } = cellOrigin(shape, penRow);
  return { left: x, top: y, right: x + CELL, bottom: y + CELL };
};

// Pixels carrying at least 2 of 255 levels of ink count as inked. The engines draw these strokes faint, Poppler at an eighth of the ink of a full pixel per pixel of length, and a faint stroke between two pixel rows leaves 3 percent of that in the lighter one; a higher threshold would lose the lighter row, and a lower one reads rounding noise.
const INKED = 2;

const inkAt = (image: InkImage, x: number, y: number): number =>
  x < 0 || y < 0 || x >= image.width || y >= image.height ? 0 : (image.ink[y * image.width + x] ?? Number.NaN);

const inkedPixels = (image: InkImage, area: PixelRect): Array<readonly [number, number]> => {
  const pixels: Array<readonly [number, number]> = [];
  for (let y = area.top; y < area.bottom; y++) {
    for (let x = area.left; x < area.right; x++) {
      if (inkAt(image, x, y) >= INKED) {
        pixels.push([x, y]);
      }
    }
  }
  return pixels;
};

// The number of 8-connected groups of the pixels.
const groupCount = (pixels: ReadonlyArray<readonly [number, number]>): number => {
  const unvisited = new Set(pixels.map(([x, y]) => `${String(x)},${String(y)}`));
  let groups = 0;
  for (const start of pixels) {
    if (!unvisited.delete(`${String(start[0])},${String(start[1])}`)) {
      continue;
    }
    groups++;
    const pending = [start];
    for (const [x, y] of pending) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (unvisited.delete(`${String(x + dx)},${String(y + dy)}`)) {
            pending.push([x + dx, y + dy]);
          }
        }
      }
    }
  }
  return groups;
};

const columnsOf = (pixels: ReadonlyArray<readonly [number, number]>): Set<number> => new Set(pixels.map(([x]) => x));
const rowsOf = (pixels: ReadonlyArray<readonly [number, number]>): Set<number> => new Set(pixels.map(([, y]) => y));

// The rows and columns the engines ink lie within 1 pixel of renderPage's, and the other way.
const PLACEMENT_TOLERANCE = 1;

// The members of `values` with no member of `others` within the placement tolerance.
const unmatched = (values: ReadonlySet<number>, others: ReadonlySet<number>): Array<number> =>
  [...values].filter(value => !others.has(value - PLACEMENT_TOLERANCE) && !others.has(value) && !others.has(value + PLACEMENT_TOLERANCE));

/** The ink across a stroke at each position along it. */
interface Crossing {
  /** The coverage summed over the pixels across the stroke, in pixels. */
  readonly coverage: number;
  /** The coverage-weighted centre across, in pixels from the page edge, taking each pixel at its middle. */
  readonly centre: number;
  /** The number of inked pixels across. */
  readonly inked: number;
}

// The stroke runs along x when `along` is 'x', else along y. Its centre across, in pixels, is `centreAt(position)` for the position along; the 7 pixels about it are read, which no other stroke reaches.
const crossings = (image: InkImage, along: 'x' | 'y', from: number, to: number, centreAt: (position: number) => number): Array<Crossing> =>
  Array.from({ length: Math.max(0, to - from) }, (_, offset) => {
    const position = from + offset;
    const middle = Math.floor(centreAt(position + 0.5));
    let coverage = 0;
    let weighted = 0;
    let inked = 0;
    for (let across = middle - 3; across <= middle + 3; across++) {
      const ink = along === 'x' ? inkAt(image, position, across) : inkAt(image, across, position);
      coverage += ink / 255;
      weighted += (ink / 255) * (across + 0.5);
      if (ink >= INKED) {
        inked++;
      }
    }
    return { coverage, centre: coverage === 0 ? Number.NaN : weighted / coverage, inked };
  });

interface Segment {
  readonly along: 'x' | 'y';
  /** Pixels along the stroke where its ends begin and end, and the pixels of margin kept clear of them. */
  readonly from: number;
  readonly to: number;
  readonly centreAt: (position: number) => number;
}

// The pixels along the stroke whose cross-section is read: those a whole pixel in from where either end, which is cut square, lies, and 2 more where a corner of another side of a rectangle joins it.
const MARGIN = 3;

const lineSegment = (shape: 'horizontal' | 'vertical' | 'diagonal', penRow: number, pixelsPerInch: number): Segment => {
  const scale = pixelsPerInch / 72;
  const { x, y } = cellOrigin(shape, penRow);
  const { x0, y0, x1, y1 } = LINES[shape](x, y);
  if (shape === 'vertical') {
    return { along: 'y', from: Math.ceil(y0 * scale) + MARGIN, to: Math.floor(y1 * scale) - MARGIN, centreAt: () => x0 * scale };
  }
  return {
    along: 'x',
    from: Math.ceil(x0 * scale) + MARGIN,
    to: Math.floor(x1 * scale) - MARGIN,
    centreAt: position => (y0 + ((position / scale - x0) * (y1 - y0)) / (x1 - x0)) * scale,
  };
};

const rectangleSegments = (penRow: number, pixelsPerInch: number): Array<Segment> => {
  const scale = pixelsPerInch / 72;
  const { x, y } = cellOrigin('rectangle', penRow);
  const [left, right, top, bottom] = [(x + RECTANGLE.left) * scale, (x + RECTANGLE.right) * scale, (y + RECTANGLE.top) * scale, (y + RECTANGLE.bottom) * scale];
  return [
    { along: 'x', from: Math.ceil(left) + MARGIN, to: Math.floor(right) - MARGIN, centreAt: () => top },
    { along: 'x', from: Math.ceil(left) + MARGIN, to: Math.floor(right) - MARGIN, centreAt: () => bottom },
    { along: 'y', from: Math.ceil(top) + MARGIN, to: Math.floor(bottom) - MARGIN, centreAt: () => left },
    { along: 'y', from: Math.ceil(top) + MARGIN, to: Math.floor(bottom) - MARGIN, centreAt: () => right },
  ];
};

const strokeSegments = (shape: Shape, penRow: number, pixelsPerInch: number): Array<Segment> =>
  shape === 'rectangle' ? rectangleSegments(penRow, pixelsPerInch) : shape === 'circle' ? [] : [lineSegment(shape, penRow, pixelsPerInch)];

const crossingsOf = (image: InkImage, segment: Segment): Array<Crossing> => crossings(image, segment.along, segment.from, segment.to, segment.centreAt);

// The coverage across a stroke is its pen width, 1 pixel, times 1 across a line along an axis and times the square root of 2 down a column for one at 45 degrees.
const expectedCoverage = (shape: Shape): number => (shape === 'diagonal' ? Math.SQRT2 : 1);

// 0.05 of the coverage a one pixel pen leaves across a cross-section; renderPage measures within 0.002 of it, and a pen 0.001 point wide misses by nearly all of it.
const COVERAGE_TOLERANCE = 0.05;
// The stroke is centred on its path, not moved to a pixel boundary: a tenth of a pixel across a cross-section, where renderPage measures within 0.004 and a pen snapped to the grid, moved by up to half a pixel, misses.
const CENTRE_TOLERANCE = 0.1;
// The renderers draw these strokes faint, Ghostscript at about 0.27, MuPDF at 0.2 and Poppler at 0.125 of the ink of a pixel wide pen, so their ink is not compared with renderPage's, only where it is and how far across it spreads.
// A pen one pixel wide inks at most 2 pixels across a row or column it crosses, and at most 3 down a column of a line at 45 degrees, where it spans 1.41 pixels.
const spread = (shape: Shape): number => (shape === 'diagonal' ? 3 : 2);

const PLACED = PAGES.flatMap(page => PEN_WIDTHS.flatMap((penWidth, penRow) => SHAPES.map(shape => ({ ...page, penWidth, penRow, shape }))));

// The runs of columns with ink along a dashed line, each as its first and last column.
const dashRuns = (image: InkImage, penRow: number, pixelsPerInch: number): Array<readonly [number, number]> => {
  const area = pixelsOf({ left: 0, top: DASH_TOP + penRow * DASH_PITCH - 4, right: WIDTH, bottom: DASH_TOP + penRow * DASH_PITCH + 4 }, pixelsPerInch);
  const columns = [...columnsOf(inkedPixels(image, area))].toSorted((left, right) => left - right);
  const runs: Array<[number, number]> = [];
  for (const column of columns) {
    const last = runs.at(-1);
    if (last?.[1] === column - 1) {
      last[1] = column;
    } else {
      runs.push([column, column]);
    }
  }
  return runs;
};

const LINE_PLACEMENTS = PLACED.filter(({ shape }) => shape !== 'circle');
const CIRCLE_PLACEMENTS = PLACED.filter(({ shape }) => shape === 'circle');

// The coverage of a circle's stroke, as a fraction of the 2 π r pixels a pen one pixel wide along its path covers.
const CIRCLE_TOLERANCE = 0.05;

describe('strokes thinner than a pixel in renderPage', () => {
  it.each(LINE_PLACEMENTS)(
    'draws $shape at width $penWidth and $pixelsPerInch ppi connected, one pixel across and centred on its path',
    ({ drawn, penRow, shape, pixelsPerInch }) => {
      expect(groupCount(inkedPixels(drawn, pixelsOf(cellArea(shape, penRow), pixelsPerInch)))).toBe(1);
      for (const segment of strokeSegments(shape, penRow, pixelsPerInch)) {
        const across = crossingsOf(drawn, segment);
        expect(across.length).toBeGreaterThan((4 * pixelsPerInch) / 72);
        expect(Math.max(...across.map(({ coverage }) => Math.abs(coverage - expectedCoverage(shape))))).toBeLessThanOrEqual(
          COVERAGE_TOLERANCE * expectedCoverage(shape),
        );
        expect(Math.max(...across.map(({ centre }, index) => Math.abs(centre - segment.centreAt(segment.from + index + 0.5))))).toBeLessThanOrEqual(
          CENTRE_TOLERANCE,
        );
      }
    },
  );

  it.each(CIRCLE_PLACEMENTS)(
    'draws $shape at width $penWidth and $pixelsPerInch ppi connected and one pixel across',
    ({ drawn, penRow, shape, pixelsPerInch }) => {
      const pixels = inkedPixels(drawn, pixelsOf(cellArea(shape, penRow), pixelsPerInch));
      expect(groupCount(pixels)).toBe(1);
      const coverage = pixels.reduce((sum, [x, y]) => sum + inkAt(drawn, x, y) / 255, 0);
      expect(Math.abs(coverage / (2 * Math.PI * CIRCLE.radius * (pixelsPerInch / 72)) - 1)).toBeLessThanOrEqual(CIRCLE_TOLERANCE);
    },
  );

  it.each(PAGES)('draws the 32 dashes of [3 2] 0 d at both widths at $pixelsPerInch ppi, none merged or dropped', ({ drawn, pixelsPerInch }) => {
    expect(PEN_WIDTHS.map((_, penRow) => dashRuns(drawn, penRow, pixelsPerInch).length)).toStrictEqual([DASHES, DASHES]);
  });
});

describe.each(ENGINES)('strokes thinner than a pixel in %s', engine => {
  it.each(PLACED)(
    'draws $shape at width $penWidth and $pixelsPerInch ppi connected, within a pixel of renderPage and at most two pixels across',
    ({ drawn, engines, penRow, shape, pixelsPerInch }) => {
      const image = engines.find(([name]) => name === engine)?.[1];
      if (image === undefined) {
        throw new Error(`${engine} did not render`);
      }
      const area = pixelsOf(cellArea(shape, penRow), pixelsPerInch);
      const theirs = inkedPixels(image, area);
      const ours = inkedPixels(drawn, area);
      expect(groupCount(theirs)).toBe(1);
      expect({
        columnsOnlyTheirs: unmatched(columnsOf(theirs), columnsOf(ours)),
        columnsOnlyOurs: unmatched(columnsOf(ours), columnsOf(theirs)),
        rowsOnlyTheirs: unmatched(rowsOf(theirs), rowsOf(ours)),
        rowsOnlyOurs: unmatched(rowsOf(ours), rowsOf(theirs)),
      }).toStrictEqual({ columnsOnlyTheirs: [], columnsOnlyOurs: [], rowsOnlyTheirs: [], rowsOnlyOurs: [] });
      for (const segment of strokeSegments(shape, penRow, pixelsPerInch)) {
        expect(Math.max(...crossingsOf(image, segment).map(({ inked }) => inked))).toBeLessThanOrEqual(spread(shape));
      }
    },
  );

  it.each(PAGES)('draws the 32 dashes of [3 2] 0 d at both widths at $pixelsPerInch ppi as renderPage does', ({ drawn, engines, pixelsPerInch }) => {
    const image = engines.find(([name]) => name === engine)?.[1];
    if (image === undefined) {
      throw new Error(`${engine} did not render`);
    }
    expect(PEN_WIDTHS.map((_, penRow) => dashRuns(image, penRow, pixelsPerInch).length)).toStrictEqual(
      PEN_WIDTHS.map((_, penRow) => dashRuns(drawn, penRow, pixelsPerInch).length),
    );
  });
});
