import type { StrokeLine } from './dash.ts';
import type { FlatPath, FlatSubpath, Point } from './path.ts';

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

// A cubic that bends up and back down to y 0 over four units of x, which flattens to four points, three inside it.
const bend = (x: number) => ({ kind: 'cubic', first: point(x, 0.25), second: point(x + 4, 0.25), end: point(x + 4, 0) }) as const;

// A closed subpath of a line and two bending cubics, and an open subpath of a straight cubic, which flattens to its end alone; the vertices inside each cubic marked when `curveVertices` is set.
const flattenCurves =
  (curveVertices: boolean): Build =>
  memory => {
    flattenPath(
      {
        fillRule: 'nonzero',
        subpaths: [
          { start: point(-2, 0), segments: [{ kind: 'line', end: point(0, 0) }, bend(0), bend(4)], closed: true },
          { start: point(0, 5), segments: [{ kind: 'cubic', first: point(1, 5), second: point(3, 5), end: point(4, 5) }], closed: false },
        ],
      },
      { curveVertices },
      geometryWork(memory),
    );
  };

// Three lines along y 0, whose round-joined outline is the same whichever of its vertices `smooth` marks.
const ALONG: FlatSubpath = { start: point(0, 0), points: [point(10, 0), point(20, 0), point(30, 0)], closed: false };

const strokeAlong =
  (smooth?: ReadonlyArray<number>): Build =>
  memory => {
    strokePath({ fillRule: 'nonzero', subpaths: [smooth === undefined ? ALONG : { ...ALONG, smooth }] }, { width: 2, join: 'round' }, geometryWork(memory));
  };

// The axis-aligned line from `from` to `to`, which starts at a vertex inside a curve when `inside` is set.
const side = (from: Point, to: Point, inside: boolean): StrokeLine => {
  const length = Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
  const line = { from, to, direction: point((to.x - from.x) / length, (to.y - from.y) / length), length };
  return inside ? { ...line, smoothStart: true } : line;
};

// The open polyline (0, 0), (4, 0), (4, 4), (0, 4), (0, 8), (4, 8), whose vertices (4, 0), (4, 4) and (0, 8) lie inside a curve when `marked` is set, cut into one run.
const dashMarked =
  (marked: boolean): Build =>
  memory => {
    const lines = [
      side(point(0, 0), point(4, 0), false),
      side(point(4, 0), point(4, 4), marked),
      side(point(4, 4), point(0, 4), marked),
      side(point(0, 4), point(0, 8), false),
      side(point(0, 8), point(4, 8), marked),
    ];
    new DashPattern([100, 1], 0).runs(lines, false, memory);
  };

// The closed outline (0, 0), (4, 0), (4, 4), (0, 4), (0, 2) of perimeter 16, whose vertices (4, 0), (4, 4) and (0, 2) lie inside a curve when `marked` is set, cut by the dash [10 2].
const dashSeamMarked =
  (marked: boolean): Build =>
  memory => {
    const lines = [
      side(point(0, 0), point(4, 0), false),
      side(point(4, 0), point(4, 4), marked),
      side(point(4, 4), point(0, 4), marked),
      side(point(0, 4), point(0, 2), false),
      side(point(0, 2), point(0, 0), marked),
    ];
    new DashPattern([10, 2], 0).runs(lines, true, memory);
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

  it('takes 128 bytes for each cubic whose vertices inside it a centre line marks, and none for a cubic flattened to its end alone', () => {
    // The closed subpath keeps the line's end and four points of each bending cubic, 320 + 9 × 96 = 1,184, and the open one the straight cubic's end, 320 + 96 = 416: 1,600.
    expect(taken(flattenCurves(false), 1600)).toStrictEqual({ kept: 1600, under: REFUSED });
    // Marked, the vertices inside each bending cubic take 128 more, 1,600 + 2 × 128 = 1,856, and the straight cubic has none.
    expect(taken(flattenCurves(true), 1856)).toStrictEqual({ kept: 1856, under: REFUSED });
  });

  it('takes 32 bytes beside the 320 of each line for each vertex inside a curve of the subpath being stroked, until it is stroked', () => {
    // The three lines, 3 × 320 = 960, are held while their outline of one contour of eight points is made, 8 × 96 + 320 = 1,088, and given back after.
    expect(taken(strokeAlong(), 960 + 1088)).toStrictEqual({ kept: 1088, under: REFUSED });
    // Marking (10, 0) and (20, 0) adds 2 × 32 to the lines, and the outline is the same.
    expect(taken(strokeAlong([0, 2]), 960 + 2 * 32 + 1088)).toStrictEqual({ kept: 1088, under: REFUSED });
  });

  it('takes 128 bytes for each range of vertices inside a curve a dash run marks, none for a vertex that extends a range, and 128 for each range of the run across a seam', () => {
    // The one run keeps six points, 96 + 6 × 96 = 672.
    expect(taken(dashMarked(false), 672)).toStrictEqual({ kept: 672, under: REFUSED });
    // Marked, (4, 0) opens a range that (4, 4) extends, and (0, 8), after the corner (0, 4), opens a second: 672 + 2 × 128 = 928.
    expect(taken(dashMarked(true), 928)).toStrictEqual({ kept: 928, under: REFUSED });
    // The dash cuts 0 to 10, four points to (2, 4), and 12 to 16, three points from (0, 4), 96 + 4 × 96 + 96 + 3 × 96 = 864, and the run across the seam joins them, 96 + 7 × 96 = 768.
    expect(taken(dashSeamMarked(false), 864 + 768)).toStrictEqual({ kept: 864 + 768, under: REFUSED });
    // Marked, the first run holds the range of (4, 0) and (4, 4) and the second that of (0, 2), 2 × 128, and the run across the seam both again, 2 × 128.
    expect(taken(dashSeamMarked(true), 864 + 768 + 4 * 128)).toStrictEqual({ kept: 864 + 768 + 4 * 128, under: REFUSED });
  });
});
