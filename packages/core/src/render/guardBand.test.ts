import type { Bounds, DevicePath, FlatPath, PathSegment, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { flattenPath } from './flatten.ts';
import { clipToBox, guardBandPath } from './guardBand.ts';
import { geometryWork } from './path.ts';
import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';

const point = (x: number, y: number): Point => ({ x, y });
const line = (x: number, y: number): PathSegment => ({ kind: 'line', end: point(x, y) });
const cubic = (first: Point, second: Point, end: Point): PathSegment => ({ kind: 'cubic', first, second, end });
const fill = (start: Point, ...segments: ReadonlyArray<PathSegment>): DevicePath => ({ fillRule: 'nonzero', subpaths: [{ start, segments, closed: false }] });

const draw = (path: DevicePath, band: Bounds, mode: CoverageMode): Array<number> => {
  const coverage = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  scanCoverage(flattenPath(path), band, coverage, new RenderMemory(), mode);
  return [...coverage];
};

// Rows of an 8 by 8 page, each row one character per pixel: '#' is 255 and '.' is 0.
const page = (...rows: ReadonlyArray<string>): Array<number> =>
  rows.flatMap(row => Array.from({ length: row.length }, (_, column) => (row.charAt(column) === '#' ? 255 : 0)));

const PAGE = { left: 0, top: 0, right: 8, bottom: 8 };
const GUARD = { left: -1, top: -1, right: 9, bottom: 9 };

describe('guardBandPath', () => {
  it('keeps a triangle outside the box outside, where clamping its corners would cover the box', () => {
    // Clamping each corner to [0, 10]² gives (0, 5), (5, 0), (0, 0), which covers the pixel at (1, 1).
    const triangle = fill(point(-6, 5), line(5, -6), line(-6, -6));
    const box = { left: 0, top: 0, right: 10, bottom: 10 };
    const empty = Array.from({ length: 100 }, () => 0);
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guardBandPath(triangle, box), box, mode)).toStrictEqual(empty);
      expect(draw(triangle, box, mode)).toStrictEqual(empty);
    }
  });

  it('keeps the coverage inside the box of a triangle with corners beyond three sides', () => {
    // The first edge crosses x = 0, y = 0 and x = 10 at t = 1/4, 1/2 and 9/16; clamping the corners would give the edge (0, 0) to (10, 8).
    const triangle = fill(point(-8, -8), line(24, 8), line(-8, 8));
    const box = { left: 0, top: 0, right: 10, bottom: 10 };
    const guarded = guardBandPath(triangle, box);
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guarded, box, mode)).toStrictEqual(draw(triangle, box, mode));
    }
    const corners = guarded.subpaths.flatMap(({ start, segments }) => [start, ...segments.map(segment => segment.end)]);
    expect(corners.every(({ x, y }) => x >= 0 && x <= 10 && y >= 0 && y <= 10)).toBe(true);
  });

  it('fills exactly half of the page for a half plane bounded by a line from x = -1e16 to x = 1e16', () => {
    const halfPlane = fill(point(-1e16, 0), line(1e16, 8), line(1e16, 1e16), line(-1e16, 1e16));
    const half = page('........', '........', '........', '........', '########', '########', '########', '########');
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guardBandPath(halfPlane, GUARD), PAGE, mode)).toStrictEqual(half);
    }
  });

  it('fills the page below a diagonal through it from corners at 1e17 and 1e300', () => {
    // Pixels right of the diagonal are filled and pixels on it are half filled.
    const below = Array.from({ length: 64 }, (_, index) => {
      const column = index % 8;
      const row = (index - column) / 8;
      if (column === row) {
        return 128;
      }
      return column > row ? 255 : 0;
    });
    for (const far of [1e17, 1e300]) {
      const halfPlane = fill(point(-far, -far), line(far, far), line(far, -far));
      for (const mode of ['accumulate', 'overlapping'] as const) {
        expect(draw(guardBandPath(halfPlane, GUARD), PAGE, mode)).toStrictEqual(below);
      }
    }
  });

  it('fills the page above a line through end points of very different sizes', () => {
    // The line runs from (-3e15, 3 - 3e15) on y = x + 3 to (7e40, 7e40), which lies 1e-25 off y = x + 3 at the page; halving it toward the page would put its crossing with x = -1 at y = 1.75 instead of 2.
    const above = Array.from({ length: 64 }, (_, index) => {
      const column = index % 8;
      const row = (index - column) / 8;
      if (row === column + 3) {
        return 128;
      }
      return row > column + 3 ? 255 : 0;
    });
    const halfPlane = fill(point(-3e15, 3 - 3e15), line(7e40, 7e40), line(-7e40, 7e40));
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guardBandPath(halfPlane, GUARD), PAGE, mode)).toStrictEqual(above);
    }
  });

  it('draws a cubic with control points at 1e12 beyond one side as its chord', () => {
    const curved = fill(point(2, 2), line(20, 2), cubic(point(1e12, -1e12), point(1e12, 1e12), point(20, 6)), line(2, 6));
    const chord = fill(point(2, 2), line(20, 2), line(20, 6), line(2, 6));
    expect(() => flattenPath(curved)).toThrow(expect.objectContaining({ reason: 'flatten-depth' }));
    expect(() => flattenPath(curved)).toThrow(ResourceLimitError);
    const rectangle = page('........', '........', '..######', '..######', '..######', '..######', '........', '........');
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guardBandPath(curved, GUARD), PAGE, mode)).toStrictEqual(rectangle);
      expect(draw(guardBandPath(chord, GUARD), PAGE, mode)).toStrictEqual(rectangle);
    }
  });

  it('keeps a cubic that reaches into the box and joins it to the projected lines', () => {
    // The cubic ends left of the box, and the next line crosses x = -1 at t = 1/4.
    const path = fill(point(6, 1), cubic(point(-6, 1), point(-6, 6), point(-3, 6)), line(5, 2));
    const guarded = guardBandPath(path, GUARD);
    expect(guarded.subpaths[0]?.segments[0]).toStrictEqual(path.subpaths[0]?.segments[0]);
    for (const mode of ['accumulate', 'overlapping'] as const) {
      expect(draw(guarded, PAGE, mode)).toStrictEqual(draw(path, PAGE, mode));
    }
  });

  it('returns a path whose points all lie inside the box with the same coordinates', () => {
    const path: DevicePath = {
      fillRule: 'even-odd',
      subpaths: [
        { start: point(-1, -1), segments: [line(9, -1), cubic(point(9, 3), point(4.5, 9), point(-1, 9))], closed: true },
        { start: point(2.25, 3.5), segments: [line(6.75, 3.5), line(4.5, 7.125)], closed: false },
      ],
    };
    expect(guardBandPath(path, GUARD)).toStrictEqual({
      fillRule: 'even-odd',
      subpaths: [
        { start: { x: -1, y: -1 }, segments: [line(9, -1), cubic(point(9, 3), point(4.5, 9), point(-1, 9))], closed: true },
        { start: { x: 2.25, y: 3.5 }, segments: [line(6.75, 3.5), line(4.5, 7.125)], closed: false },
      ],
    });
  });

  it('writes out a closing line that projection changes and closes the subpath on its start', () => {
    const path = fill(point(2, 2), line(6, 2), line(10, 6));
    expect(guardBandPath(path, GUARD)).toStrictEqual({
      fillRule: 'nonzero',
      subpaths: [{ start: point(2, 2), segments: [line(6, 2), line(9, 5), line(9, 6), line(9, 5.5), line(2, 2)], closed: false }],
    });
  });

  it('throws RangeError for a non-finite coordinate or an unordered box', () => {
    expect(() => guardBandPath(fill(point(0, 0), cubic(point(1, Number.NaN), point(2, 2), point(3, 0))), GUARD)).toThrow(RangeError);
    expect(() => guardBandPath(fill(point(0, 0), line(Number.POSITIVE_INFINITY, 0), line(0, 1)), GUARD)).toThrow(RangeError);
    expect(() => guardBandPath(fill(point(0, 0), line(1, 0), line(0, 1)), { left: 1, top: 0, right: 0, bottom: 1 })).toThrow(RangeError);
    expect(() => guardBandPath(fill(point(0, 0), line(1, 0), line(0, 1)), { left: 0, top: 0, right: 1, bottom: Number.NaN })).toThrow(RangeError);
  });
});

// A path of one open subpath through `points`.
const flat = (start: Point, ...points: ReadonlyArray<Point>): FlatPath => ({ fillRule: 'nonzero', subpaths: [{ start, points, closed: false }] });

// 21,844 lines from x = -1 to x = 2 and back at heights that differ from line to line, then `inside` points inside the box x 0 to 1, y 0 to 1.
const zigzag = (inside: number): FlatPath => {
  const points: Array<Point> = [];
  for (let index = 1; index <= 21_844; index++) {
    points.push(point(index % 2 === 1 ? 2 : -1, index / 65_536));
  }
  for (let index = 1; index <= inside; index++) {
    points.push(point(0.5, 0.5 + index / 65_536));
  }
  return flat(point(-1, 0), ...points);
};

describe('clipToBox', () => {
  // The triangle (1, 0), (2, 1), (1, 1) under the box x 0 to 1.5: its slanted side is cut where it crosses x = 1.5, and the part beyond runs along that side.
  it('cuts each line where it crosses a side of the box and projects the part beyond onto the side', () => {
    const triangle = flat(point(1, 0), point(2, 1), point(1, 1));
    expect(clipToBox(triangle, { left: 0, top: 0, right: 1.5, bottom: 1 })).toStrictEqual(flat(point(1, 0), point(1.5, 0.5), point(1.5, 1), point(1, 1)));
  });

  it('returns a path whose points all lie in the box as it is', () => {
    const triangle = flat(point(1, 0), point(1.5, 1), point(1, 1));
    expect(clipToBox(triangle, { left: 0, top: 0, right: 1.5, bottom: 1 })).toBe(triangle);
  });

  // 21,844 lines from x = -1 to x = 2 and back, at heights that differ from line to line, each cut at both sides of the box x 0 to 1, y 0 to 1, then points inside the box: with one inside point the clipped path holds 65,536 segments, the most a flattened path holds, and with two it would hold more.
  it('clips to at most 65,536 segments and gives undefined past them', () => {
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    const segments = clipToBox(zigzag(1), box)?.subpaths.reduce((sum, { points, closed }) => sum + points.length + (closed ? 1 : 0), 0);
    expect({ segments, past: clipToBox(zigzag(2), box) }).toStrictEqual({ segments: 65_536, past: undefined });
  });

  // The work clipping does is counted whichever way it ends: the 65,536 segments of the clipped zigzag, the 65,537 of the one it stops at, and nothing for a path it returns unchanged.
  it('counts the segments it emits when it clips, when it gives up and not when nothing changes', () => {
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    const counted = (path: FlatPath): number => {
      const work = geometryWork();
      clipToBox(path, box, work);
      return work.segments;
    };
    expect([counted(zigzag(1)), counted(zigzag(2)), counted(flat(point(0.5, 0), point(1, 1), point(0, 1)))]).toStrictEqual([65_536, 65_537, 0]);
  });

  // Interpolated from (3.5, 3.5), the end with the smaller y, the crossing of y = 8 rounds to 0.7999999999999998, and from (0.5, 8.5) it would round to 0.8; both directions interpolate from the first.
  it('cuts a line and its reverse at the same point', () => {
    const box = { left: 0, top: 0, right: 8, bottom: 8 };
    const forward = clipToBox(flat(point(0.5, 8.5), point(3.5, 3.5)), box);
    const reverse = clipToBox(flat(point(3.5, 3.5), point(0.5, 8.5)), box);
    const x = 0.7999999999999998;
    expect([forward, reverse]).toStrictEqual([
      flat(point(0.5, 8), point(x, 8), point(3.5, 3.5), point(x, 8), point(0.5, 8)),
      flat(point(3.5, 3.5), point(x, 8), point(0.5, 8), point(x, 8), point(3.5, 3.5)),
    ]);
  });
});
