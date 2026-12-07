import type { StrokeLine } from './dash.ts';
import type { FlatPath, Point } from './path.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { DashPattern } from './dash.ts';
import { flattenPath } from './flatten.ts';
import { clipToBox, guardBandFlat, guardBandPath } from './guardBand.ts';
import { geometryWork } from './path.ts';
import { RenderMemory } from './renderMemory.ts';
import { strokePath } from './stroke.ts';

const point = (x: number, y: number): Point => ({ x, y });

type Build = (memory: RenderMemory) => void;

interface Taken {
  // The bytes still taken when `build` returns at the gauge of its peak.
  readonly kept: number;
  // The reason of the ResourceLimitError `build` throws one byte under its peak, or what it did instead.
  readonly under: string;
}

// Runs `build` with a render memory of `peak` bytes as the records it takes, and then of one byte fewer.
const taken = (build: Build, peak: number): Taken => {
  const memory = new RenderMemory({ maxRenderBytes: peak });
  build(memory);
  try {
    build(new RenderMemory({ maxRenderBytes: peak - 1 }));
    return { kept: memory.usedBytes, under: 'returned' };
  } catch (error) {
    return { kept: memory.usedBytes, under: error instanceof ResourceLimitError ? error.reason : 'another error' };
  }
};

const REFUSED = 'max-render-bytes';

// The guard box of an 8 by 8 page, one pixel beyond each side.
const GUARD = { left: -1, top: -1, right: 9, bottom: 9 };

// A closed triangle with one side past the guard box's right side, and an open line inside the box.
const flatPaths: FlatPath = {
  fillRule: 'nonzero',
  subpaths: [
    { start: point(0, 0), points: [point(40, 0), point(0, 4)], closed: true },
    { start: point(1, 1), points: [point(2, 2)], closed: false },
  ],
};

// A closed triangle of two lines, and an open subpath of one point.
const flattenTriangle: Build = memory => {
  flattenPath(
    {
      fillRule: 'nonzero',
      subpaths: [
        {
          start: point(0, 0),
          segments: [
            { kind: 'line', end: point(4, 0) },
            { kind: 'line', end: point(0, 4) },
          ],
          closed: true,
        },
        { start: point(9, 9), segments: [], closed: false },
      ],
    },
    {},
    geometryWork(memory),
  );
};

// A closed subpath of a line to x 40, past the guard box, and a cubic inside it, and an open line inside the box.
const guardLineAndCubic: Build = memory => {
  guardBandPath(
    {
      fillRule: 'nonzero',
      subpaths: [
        {
          start: point(0, 0),
          segments: [
            { kind: 'line', end: point(40, 0) },
            { kind: 'cubic', first: point(1, 1), second: point(2, 2), end: point(0, 4) },
          ],
          closed: true,
        },
        { start: point(1, 1), segments: [{ kind: 'line', end: point(2, 2) }], closed: false },
      ],
    },
    GUARD,
    memory,
  );
};

const guardFlat: Build = memory => {
  guardBandFlat(flatPaths, GUARD, geometryWork(memory));
};

const clipFlat: Build = memory => {
  clipToBox(flatPaths, { left: 0, top: 0, right: 9, bottom: 9 }, geometryWork(memory));
};

const LINE_OF_TEN: FlatPath = { fillRule: 'nonzero', subpaths: [{ start: point(0, 0), points: [point(10, 0)], closed: false }] };

const strokeLine: Build = memory => {
  strokePath(LINE_OF_TEN, { width: 2 }, geometryWork(memory));
};

const strokeDashed: Build = memory => {
  strokePath(LINE_OF_TEN, { width: 2, dash: [2, 2] }, geometryWork(memory));
};

// A pen one pixel across, the width a pen thinner than a pixel is stroked at once its runs are mapped to the page.
const strokeMappedRuns: Build = memory => {
  strokePath(LINE_OF_TEN, { width: 1, dash: [2, 2], runMap: run => ({ points: [...run.points], closed: run.closed }) }, geometryWork(memory));
};

const LINE: StrokeLine = { from: point(0, 0), to: point(10, 0), direction: point(1, 0), length: 10 };

const dashRuns: Build = memory => {
  new DashPattern([2, 2], 0).runs([LINE], false, memory);
};

// The sides of the closed square (0, 0) to (4, 4), clockwise in device space.
const SQUARE: Array<StrokeLine> = [
  { from: point(0, 0), to: point(4, 0), direction: point(1, 0), length: 4 },
  { from: point(4, 0), to: point(4, 4), direction: point(0, 1), length: 4 },
  { from: point(4, 4), to: point(0, 4), direction: point(-1, 0), length: 4 },
  { from: point(0, 4), to: point(0, 0), direction: point(0, -1), length: 4 },
];

const dashSeam: Build = memory => {
  new DashPattern([3, 2], 0).runs(SQUARE, true, memory);
};

const dashDots: Build = memory => {
  new DashPattern([0, 4], 0).runs([LINE], false, memory);
};

describe('the records geometry takes before it makes them', () => {
  it('takes 320 bytes for each flattened subpath and 96 for each point it keeps, none for a closing segment or a lone open point', () => {
    // The closed triangle keeps two points, 320 + 2 × 96 = 512, and its closing segment keeps none; the open subpath of one point is skipped.
    expect(taken(flattenTriangle, 512)).toStrictEqual({ kept: 512, under: REFUSED });
  });

  it('takes 152 bytes for each subpath the guard band changes and for each line it makes, 72 for each cubic it keeps, and none for a subpath inside the box', () => {
    // The first subpath's line to x 40 is cut at the box's right side into two lines, and its cubic, inside the box, is kept: 152 + 2 × 152 + 72 = 528; the second subpath lies inside the box and is kept as it is.
    expect(taken(guardLineAndCubic, 528)).toStrictEqual({ kept: 528, under: REFUSED });
  });

  it('takes 320 bytes for each flat subpath the guard band projects and 96 for each point the projection keeps, and none for a subpath inside the box', () => {
    // The triangle is projected to (0, 0), (9, 0), (9, 3.1) and (0, 4): 320 + 3 × 96 = 608.
    expect(taken(guardFlat, 608)).toStrictEqual({ kept: 608, under: REFUSED });
  });

  it('takes 320 bytes for each flat subpath a clip rectangle cuts and 96 for each point the cut keeps, and none for a subpath inside the rectangle', () => {
    expect(taken(clipFlat, 608)).toStrictEqual({ kept: 608, under: REFUSED });
  });

  it('takes 320 bytes for each line of the subpath being stroked until it is stroked, and keeps 96 for each outline point and 320 for each contour', () => {
    // The line's record, 320, is held while its outline of one contour of four points is made, 4 × 96 + 320 = 704, and given back after.
    expect(taken(strokeLine, 320 + 704)).toStrictEqual({ kept: 704, under: REFUSED });
  });

  it('takes 96 bytes for each dash run and 96 for each point it keeps, until the subpath they are cut from is stroked', () => {
    // A line of length 10 under the dash [2 2] is cut into the runs 0 to 2, 4 to 6 and 8 to 10, each of two points: 3 × (96 + 2 × 96) = 864.
    expect(taken(dashRuns, 864)).toStrictEqual({ kept: 864, under: REFUSED });
    // Around the closed square of perimeter 16 the dash [3 2] cuts 0 to 3, two points, 5 to 8, two, 10 to 13, three with the corner (0, 4), and 15 to 16, two, 4 × 96 + 9 × 96 = 1,248, and the run across the seam joins the last to the first, 96 + 4 × 96 = 480.
    expect(taken(dashSeam, 1248 + 480)).toStrictEqual({ kept: 1248 + 480, under: REFUSED });
    // Under the dash [0 4] the zero-length dashes at 0, 4 and 8 are dots of one point each: 3 × (96 + 96) = 576.
    expect(taken(dashDots, 576)).toStrictEqual({ kept: 576, under: REFUSED });
    // Stroked, the line's record and the runs are held while the three runs' outlines, 704 each, are made, and only the outlines are kept.
    expect(taken(strokeDashed, 320 + 864 + 3 * 704)).toStrictEqual({ kept: 3 * 704, under: REFUSED });
    // Runs a run map copies before they are stroked are taken as the runs are, 96 + 2 × 96 each, and given back with them; each butt-capped run 1 wide is still an outline of four points.
    expect(taken(strokeMappedRuns, 320 + 864 + 864 + 3 * 704)).toStrictEqual({ kept: 3 * 704, under: REFUSED });
  });
});
