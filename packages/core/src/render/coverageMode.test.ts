import type { PathSegment, PathSubpath, Point } from './path.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { coverageModeOf } from './coverageMode.ts';

const point = (x: number, y: number): Point => ({ x, y });
const polygon = (...points: ReadonlyArray<readonly [number, number]>): PathSubpath => {
  const [[x, y] = [0, 0], ...rest] = points;
  return { start: point(x, y), segments: rest.map(([u, v]): PathSegment => ({ kind: 'line', end: point(u, v) })), closed: false };
};
const square = (left: number, top: number, size: number, clockwise = true): PathSubpath =>
  clockwise
    ? polygon([left, top], [left + size, top], [left + size, top + size], [left, top + size])
    : polygon([left, top], [left, top + size], [left + size, top + size], [left + size, top]);

// Four cubic quarter arcs around (cx, cy), each with handles 0.5523 of the radius long.
const ring = (cx: number, cy: number, radius: number, reverse: boolean): PathSubpath => {
  const k = radius * 0.5523;
  const arcs: Array<PathSegment> = [
    { kind: 'cubic', first: point(cx + radius, cy + k), second: point(cx + k, cy + radius), end: point(cx, cy + radius) },
    { kind: 'cubic', first: point(cx - k, cy + radius), second: point(cx - radius, cy + k), end: point(cx - radius, cy) },
    { kind: 'cubic', first: point(cx - radius, cy - k), second: point(cx - k, cy - radius), end: point(cx, cy - radius) },
    { kind: 'cubic', first: point(cx + k, cy - radius), second: point(cx + radius, cy - k), end: point(cx + radius, cy) },
  ];
  const start = point(cx + radius, cy);
  if (!reverse) {
    return { start, segments: arcs, closed: true };
  }
  // Each arc reversed ends where the arc before it ended, and the last one at the start.
  const reversed = arcs.toReversed().map((arc, index, list): PathSegment => {
    const end = list[index + 1]?.end ?? start;
    return arc.kind === 'cubic' ? { kind: 'cubic', first: arc.second, second: arc.first, end } : arc;
  });
  return { start, segments: reversed, closed: true };
};

const flip = ({ x, y }: Point): Point => ({ x: -x, y });
const reflect = ({ start, segments, closed }: PathSubpath): PathSubpath => {
  return {
    start: flip(start),
    segments: segments.map((s): PathSegment =>
      s.kind === 'line' ? { kind: 'line', end: flip(s.end) } : { kind: 'cubic', first: flip(s.first), second: flip(s.second), end: flip(s.end) },
    ),
    closed,
  };
};

// A staircase from (0, 0) to (steps, steps) closed below by three lines: 2 × steps + 4 segments, the closing line included.
const staircase = (steps: number, split: boolean): PathSubpath => {
  const points: Array<readonly [number, number]> = [[0, 0]];
  for (let i = 0; i < steps; i++) {
    points.push([i + 1, i], [i + 1, i + 1]);
  }
  points.push([steps + 1, steps], [steps + 1, -1]);
  if (split) {
    points.push([steps / 2, -1]);
  }
  points.push([0, -1]);
  return polygon(...points);
};

// Far to the right of the diamonds, each triangle adds three steps.
const triangles = (count: number): Array<PathSubpath> => Array.from({ length: count }, (_, j) => polygon([100 + 5 * j, 0], [102 + 5 * j, 0], [101 + 5 * j, 1]));

// An independent winding count of the polygons around a point that lies on no grid line.
const windingAt = (subpaths: ReadonlyArray<ReadonlyArray<readonly [number, number]>>, x: number, y: number): number => {
  let winding = 0;
  for (const points of subpaths) {
    points.forEach(([ax, ay], index) => {
      const [bx, by] = points[(index + 1) % points.length] ?? [ax, ay];
      if (ay <= y && by > y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) > 0) {
        winding++;
      } else if (ay > y && by <= y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) < 0) {
        winding--;
      }
    });
  }
  return winding;
};

// A parallelogram along the slope 0.7, 100 wide and `height` high.
const sliver = (height: number): PathSubpath => polygon([0, 0], [100, 70], [100, 70 + height], [0, height]);
// A rectangle from y = 0 to y = top, clockwise in a y-up frame.
const under = (top: number): PathSubpath => polygon([0, 0], [0, top], [10, top], [10, 0]);

// The mode coverageModeOf decides for a path, its work discarded.
const modeOf = (subpaths: ReadonlyArray<PathSubpath>): ReturnType<typeof coverageModeOf> => coverageModeOf(subpaths, () => undefined);

// The work coverageModeOf reports for a path, one entry per call of its charge.
const charged = (subpaths: ReadonlyArray<PathSubpath>): Array<number> => {
  const calls: Array<number> = [];
  coverageModeOf(subpaths, steps => calls.push(steps));
  return calls;
};

describe('coverageModeOf', () => {
  it('accumulates a rectangle, a ring of cubics with an opposite counter, and disjoint same-wound squares', () => {
    expect(modeOf([square(0, 0, 4)])).toBe('accumulate');
    expect(modeOf([ring(0, 0, 10, false), ring(0, 0, 5, true)])).toBe('accumulate');
    expect(modeOf([ring(0, 0, 10, false), ring(0, 0, 5, true)].map(reflect))).toBe('accumulate');
    expect(modeOf([square(0, 0, 4), square(6, 1, 2)])).toBe('accumulate');
  });

  it('accumulates alternating nested squares and a ring with two counters', () => {
    expect(modeOf([square(0, 0, 9), square(1, 1, 7, false), square(2, 2, 5), square(3, 3, 3, false)])).toBe('accumulate');
    expect(modeOf([ring(0, 0, 20, false), ring(-8, 0, 5, true), ring(8, 0, 5, true)])).toBe('accumulate');
  });

  it('decides overlapping where subpaths cross, overlap or abut with opposite winding', () => {
    expect(modeOf([square(0, 0, 4), polygon([2, -1], [6, 2], [2, 5])])).toBe('overlapping');
    expect(modeOf([square(0, 0, 4), square(2, 2, 4)])).toBe('overlapping');
    expect(modeOf([square(0, 0, 4), square(4, 0, 4, false)])).toBe('overlapping');
    expect(modeOf([ring(0, 0, 10, false), ring(6, 0, 5, false)])).toBe('overlapping');
  });

  it('decides overlapping for disjoint outermost subpaths of opposite orientation', () => {
    expect(modeOf([square(0, 0, 4), square(6, 0, 4, false)])).toBe('overlapping');
  });

  it('decides overlapping for nested subpaths of the same orientation', () => {
    expect(modeOf([square(0, 0, 9), square(2, 2, 5)])).toBe('overlapping');
    expect(modeOf([ring(0, 0, 10, false), ring(0, 0, 5, false)])).toBe('overlapping');
    expect(modeOf([square(0, 0, 9), square(1, 1, 7, false), square(2, 2, 5, false)])).toBe('overlapping');
  });

  it('decides overlapping for a cubic that rises past an outer edge only between its control points', () => {
    // The curve peaks at y = 9.5 inside the rectangle, while its control points reach y = 11 above it.
    const bump: PathSubpath = { start: point(6, 5), segments: [{ kind: 'cubic', first: point(6, 11), second: point(4, 11), end: point(4, 5) }], closed: false };
    expect(modeOf([polygon([0, 0], [10, 0], [10, 9.8], [0, 9.8]), bump])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [0, 9.8], [10, 9.8], [10, 0]), bump])).toBe('accumulate');
  });

  it('decides overlapping for a thin triangle far from the origin inside a square of the same orientation', () => {
    // The triangle's area is about 0.426, and a cross product of its absolute coordinates rounds to the opposite sign.
    const sliver = polygon(
      [101_752_771.20042628, 102_784_184.43214482],
      [101_752_779.62736328, 102_784_184.43214482],
      [101_752_779.13119656, 102_784_184.53320491],
    );
    expect(modeOf([polygon([1e8, 1e8], [1.1e8, 1e8], [1.1e8, 1.1e8], [1e8, 1.1e8]), sliver])).toBe('overlapping');
  });

  // A parallelogram along the slope 0.7, 100 wide: the sum of its cross products is twice its area, 200 times its height, and their magnitudes add up to about 14,000, so the rounding bound of four pieces is about 1.2e-10. A height of 4e-13 gives 8e-11, within it, and one of 2e-12 gives 4e-10, past it.
  it('decides overlapping for an area within the rounding bound of its sum, and not for one past it', () => {
    expect([modeOf([sliver(4e-13)]), modeOf([sliver(2e-12)])]).toStrictEqual(['overlapping', 'accumulate']);
  });

  it('decides overlapping for a pentagram, a figure-eight and a contour traced twice', () => {
    expect(modeOf([polygon([0, -10], [6, 8], [-10, -3], [10, -3], [-6, 8])])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [4, 4], [4, 0], [0, 4])])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [4, 0], [4, 4], [0, 4], [0, 0], [4, 0], [4, 4], [0, 4])])).toBe('overlapping');
    expect(modeOf([square(0, 0, 4), square(0, 0, 4)])).toBe('overlapping');
  });

  it('decides overlapping for a cubic that crosses its own chord and one that loops', () => {
    const across: PathSubpath = {
      start: point(0, 0),
      segments: [{ kind: 'cubic', first: point(6, 4), second: point(-2, -4), end: point(4, 0) }],
      closed: false,
    };
    const loop: PathSubpath = { start: point(0, 0), segments: [{ kind: 'cubic', first: point(12, 8), second: point(-8, 8), end: point(4, 0) }], closed: false };
    expect(modeOf([across])).toBe('overlapping');
    expect(modeOf([loop])).toBe('overlapping');
    const bulge: PathSubpath = { start: point(0, 0), segments: [{ kind: 'cubic', first: point(1, 4), second: point(3, 4), end: point(4, 0) }], closed: false };
    expect(modeOf([bulge])).toBe('accumulate');
  });

  it('splits a cubic six times to separate it from an edge and no more', () => {
    // The bump peaks at y = 9.13349 under the rectangle's top edge; its hull clears an edge at 9.1345 after six splits, and one at 9.1337 only after seven.
    const bump: PathSubpath = { start: point(6, 5), segments: [{ kind: 'cubic', first: point(7, 11), second: point(3, 10), end: point(4, 5) }], closed: false };
    expect(modeOf([under(9.1345), bump])).toBe('accumulate');
    expect(modeOf([under(9.1337), bump])).toBe('overlapping');
  });

  it('decides a single cubic whose end points coincide like any other simple closed curve', () => {
    // The teardrop runs anticlockwise in a y-up frame, as square() does by default.
    const teardrop: PathSubpath = {
      start: point(0, 0),
      segments: [{ kind: 'cubic', first: point(10, 10), second: point(-10, 10), end: point(0, 0) }],
      closed: true,
    };
    expect(modeOf([teardrop])).toBe('accumulate');
    expect(modeOf([square(-5, -2, 12, false), teardrop])).toBe('accumulate');
    expect(modeOf([square(-5, -2, 12), teardrop])).toBe('overlapping');
    expect(modeOf([teardrop, square(3, 0, 2)])).toBe('accumulate');
    expect(modeOf([teardrop, square(1, 1, 2)])).toBe('overlapping');
  });

  it('ignores a subpath with two distinct points and keeps one with three collinear points', () => {
    expect(modeOf([square(0, 0, 4), polygon([-2, 2], [6, 2])])).toBe('accumulate');
    expect(
      modeOf([
        square(0, 0, 4),
        { start: point(-2, 2), segments: [{ kind: 'cubic', first: point(6, 2), second: point(-2, 2), end: point(6, 2) }], closed: true },
      ]),
    ).toBe('accumulate');
    expect(modeOf([square(0, 0, 4), polygon([-2, 2], [6, 2], [2, 2])])).toBe('overlapping');
    expect(modeOf([])).toBe('accumulate');
    expect(modeOf([polygon([1, 1], [1, 1])])).toBe('accumulate');
  });

  it('decides a path at 1,024 segments and decides overlapping one segment past', () => {
    expect(modeOf([staircase(510, false)])).toBe('accumulate');
    expect(modeOf([staircase(510, true)])).toBe('overlapping');
    expect(modeOf([staircase(100, true)])).toBe('accumulate');
  });

  it('decides a path at 32,768 steps and decides overlapping one step past', () => {
    // 57 concentric diamonds of alternating orientation: the boxes of all 228 edges overlap pairwise, 25,878 steps, and each diamond lies inside every larger one, four steps for each of 1,596 pairs.
    const diamonds = Array.from({ length: 57 }, (_, index) => {
      const r = 57 - index;
      return index % 2 === 0 ? polygon([0, -r], [r, 0], [0, r], [-r, 0]) : polygon([0, -r], [-r, 0], [0, r], [r, 0]);
    });
    // With a square far to the right, five steps: 25,878 + 6,384 + 3 × 167 + 5 = 32,768.
    expect(modeOf([...diamonds, ...triangles(167), square(2000, 0, 1)])).toBe('accumulate');
    // A square's top and bottom edges overlap horizontally but not vertically, which is still a step: 25,878 + 6,384 + 3 × 99 + 5 × 42 = 32,769.
    const squares = Array.from({ length: 42 }, (_, j) => square(2000 + 5 * j, 0, 1));
    expect(modeOf([...diamonds, ...triangles(99), ...squares])).toBe('overlapping');
  });

  it('reports the steps it takes and the pieces each sweep places, and nothing for a path it decides without the test', () => {
    // The triangle's three edges overlap horizontally in pairs, three steps, in one sweep of three pieces; the unit square's left edge leaves the sweep before its right edge, five steps in a sweep of four.
    expect([charged([polygon([0, 0], [10, 0], [5, 10])]), charged([square(0, 0, 1)]), charged([staircase(510, true)])]).toStrictEqual([[3 + 3], [5 + 4], []]);
  });

  it('decides overlapping for a coordinate past 1e150 or a non-finite one', () => {
    const past = 1e150 * (1 + Number.EPSILON);
    expect(past).toBeGreaterThan(1e150);
    expect(modeOf([polygon([0, 0], [1e150, 0], [0, -1e150])])).toBe('accumulate');
    expect(modeOf([polygon([0, 0], [past, 0], [0, -1e150])])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [1e150, 0], [0, -past])])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [Number.NaN, 0], [0, 4])])).toBe('overlapping');
    expect(modeOf([polygon([0, 0], [4, 0], [0, Number.POSITIVE_INFINITY])])).toBe('overlapping');
  });

  describe('properties', () => {
    const vertex = fc.tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 6 }));
    const rectangle = fc.tuple(vertex, vertex, fc.boolean()).map(([[a, b], [c, d], clockwise]): ReadonlyArray<readonly [number, number]> => {
      const corners = [
        [a, b],
        [c, b],
        [c, d],
        [a, d],
      ] as const;
      return clockwise ? corners : corners.toReversed();
    });
    const shape = fc.oneof({ arbitrary: rectangle, weight: 2 }, { arbitrary: fc.array(vertex, { minLength: 3, maxLength: 6 }), weight: 1 });

    it('accumulates only paths whose winding takes one sign besides zero', async () => {
      let accumulated = 0;
      await fc.assert(
        fc.property(fc.array(shape, { minLength: 1, maxLength: 3 }), shapes => {
          if (modeOf(shapes.map(points => polygon(...points))) === 'overlapping') {
            return;
          }
          accumulated++;
          const windings = new Set<number>([0]);
          for (let y = 0; y < 6; y++) {
            for (let x = 0; x < 6; x++) {
              for (const [dx, dy] of [
                [0.37, 0.61],
                [0.83, 0.29],
                [0.11, 0.93],
              ] as const) {
                windings.add(windingAt(shapes, x + dx, y + dy));
              }
            }
          }
          windings.delete(0);
          const [sign = 1] = windings;
          expect([...windings].filter(winding => winding !== sign)).toStrictEqual([]);
          expect(Math.abs(sign)).toBe(1);
        }),
        { numRuns: 400 },
      );
      expect(accumulated).toBeGreaterThan(100);
    });
  });
});
