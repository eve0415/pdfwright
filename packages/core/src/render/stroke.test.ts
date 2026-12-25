import type { Bounds, DevicePath, FlatPath, FlatSubpath, PathSegment, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';
import type { StrokeStyle } from './stroke.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';

import { flattenPath } from './flatten.ts';
import { PATH_TOLERANCE, geometryWork } from './path.ts';
import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';
import { strokePath } from './stroke.ts';

const p = (x: number, y: number): Point => ({ x, y });
const subpath = (start: Point, ...points: ReadonlyArray<Point>): FlatSubpath => ({ start, points, closed: false });
const path = (...subpaths: ReadonlyArray<FlatSubpath>): FlatPath => ({ fillRule: 'even-odd', subpaths });
const band: Bounds = { left: 0, top: 0, right: 8, bottom: 7 };
const draw = (shape: FlatPath, bounds = band, mode: CoverageMode = 'accumulate'): Array<number> => {
  const bytes = new Uint8Array((bounds.right - bounds.left) * (bounds.bottom - bounds.top));
  scanCoverage(shape, bounds, bytes, new RenderMemory(), mode);
  return [...bytes];
};
const stroke = (shape: FlatSubpath, style: StrokeStyle): Array<number> => {
  const outline = strokePath(path(shape), style);
  return draw(outline, band, outline.coverageMode);
};
const polygon = (...points: Parameters<typeof subpath>): FlatPath => ({ fillRule: 'nonzero', subpaths: [subpath(...points)] });
const box = (l: number, t: number, r: number, b: number): FlatSubpath => subpath(p(l, t), p(r, t), p(r, b), p(l, b));

const quarter: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0.9807852804032304, 0.1950903220161283],
  [0.9238795325112867, 0.3826834323650898],
  [0.8314696123025452, 0.5555702330196022],
  [Math.sqrt(0.5), Math.sqrt(0.5)],
  [0.5555702330196022, 0.8314696123025452],
  [0.3826834323650898, 0.9238795325112867],
  [0.1950903220161283, 0.9807852804032304],
  [0, 1],
];

it('uses a butt, projecting square or round cap at the ends of an open stroke', () => {
  const line = subpath(p(2, 3), p(6, 3));
  expect(stroke(line, { width: 2, cap: 'butt' })).toStrictEqual(draw(path(box(2, 2, 6, 4))));
  expect(stroke(line, { width: 2, cap: 'square' })).toStrictEqual(draw(path(box(1, 2, 7, 4))));
  const right = [...quarter.toReversed().map(([x, y]) => p(6 + x, 3 - y)), ...quarter.map(([x, y]) => p(6 + x, 3 + y))];
  const left = [...quarter.toReversed().map(([x, y]) => p(2 - x, 3 + y)), ...quarter.map(([x, y]) => p(2 - x, 3 - y))];
  expect(stroke(line, { width: 2, cap: 'round' })).toStrictEqual(draw(polygon(p(2, 2), ...right, ...left)));
});

const corner = subpath(p(2, 2), p(5, 2), p(5, 5));
const bevel = polygon(p(2, 1), p(5, 1), p(6, 2), p(6, 5), p(4, 5), p(4, 3), p(2, 3));
const miter = polygon(p(2, 1), p(6, 1), p(6, 5), p(4, 5), p(4, 3), p(2, 3));

it('uses bevel, miter and round joins at the outside of a turn', () => {
  expect(stroke(corner, { width: 2, join: 'bevel' })).toStrictEqual(draw(bevel));
  expect(stroke(corner, { width: 2, join: 'miter' })).toStrictEqual(draw(miter));
  const outside = quarter.map(([x, y]) => p(5 + y, 2 - x));
  const round = polygon(p(2, 1), ...outside, p(6, 5), p(4, 5), p(4, 3), p(2, 3));
  expect(stroke(corner, { width: 2, join: 'round' })).toStrictEqual(draw(round));
});

it('uses the miter at the limit and bevels when the ratio is one representable step past it', () => {
  expect(stroke(corner, { width: 2, miterLimit: Math.sqrt(2) })).toStrictEqual(draw(miter));
  expect(stroke(corner, { width: 2, miterLimit: Math.sqrt(2) - Number.EPSILON })).toStrictEqual(draw(bevel));
});

it('joins the closing edge and keeps the interior of a closed stroke hollow', () => {
  const closed = { ...box(2, 2, 6, 5), closed: true };
  const expected = { fillRule: 'nonzero', subpaths: [box(1, 1, 7, 6), box(5, 3, 3, 4)] } as const;
  expect(stroke(closed, { width: 2, cap: 'round' })).toStrictEqual(draw(expected));
});

it('fills the centre of a closed stroke wider than its enclosed space', () => {
  const closed = { ...box(3, 3, 5, 5), closed: true };
  expect(stroke(closed, { width: 3 })).toStrictEqual(draw(path(box(1.5, 1.5, 6.5, 6.5))));
});

it('restarts a phased dash pattern at each subpath and repeats an odd dash array with alternating parity', () => {
  const input = path(subpath(p(0, 1), p(8, 1)), subpath(p(0, 4), p(8, 4)));
  const expected = path(
    box(0, 0.5, 1, 1.5),
    box(2, 0.5, 3, 1.5),
    box(5, 0.5, 6, 1.5),
    box(7, 0.5, 8, 1.5),
    box(0, 3.5, 1, 4.5),
    box(2, 3.5, 3, 4.5),
    box(5, 3.5, 6, 4.5),
    box(7, 3.5, 8, 4.5),
  );
  const outline = strokePath(input, { width: 1, dash: [2, 1, 1], phase: 1 });
  expect(draw(outline, band, outline.coverageMode)).toStrictEqual(draw(expected));
});

it('ends a dash exactly at a corner and preserves a join inside a dash', () => {
  const input = subpath(p(2, 2), p(4, 2), p(4, 6));
  expect(stroke(input, { width: 2, dash: [2, 1] })).toStrictEqual(draw(path(box(2, 1, 4, 3), box(3, 3, 5, 5))));
  const joined = polygon(p(2, 1), p(5, 1), p(5, 3), p(2, 3));
  expect(stroke(input, { width: 2, dash: [3, 10] })).toStrictEqual(draw(joined));
});

it('joins a painted dash across the seam of a closed contour', () => {
  const input = { ...box(2, 2, 5, 5), closed: true };
  const expected = polygon(p(1, 1), p(5, 1), p(5, 3), p(3, 3), p(3, 5), p(1, 5));
  expect(stroke(input, { width: 2, dash: [3, 6] })).toStrictEqual(draw(expected));
});

it('draws zero-length dashes using the direction of the underlying segment', () => {
  const line = subpath(p(2, 3), p(6, 3));
  expect(stroke(line, { width: 2, cap: 'square', dash: [0, 2] })).toStrictEqual(draw(path(box(1, 2, 3, 4), box(3, 2, 5, 4), box(5, 2, 7, 4))));
  expect(stroke(line, { width: 2, cap: 'butt', dash: [0, 2] })).toStrictEqual(draw(path()));
});

it('renders a line one pixel wide and ignores coincident points along a stroke', () => {
  const line = subpath(p(2, 3), p(2, 3), p(6, 3), p(6, 3));
  expect(stroke(line, { width: 1 })).toStrictEqual(draw(path(box(2, 2.5, 6, 3.5))));
});

// The stroker takes the width it is given: widening a pen thinner than a pixel is decided where the stroke is mapped to the page.
it('strokes a width of 0 as a pen of no width, which covers nothing', () => {
  const line = subpath(p(2, 3), p(6, 3));
  expect(stroke(line, { width: 0 })).toStrictEqual(draw(path()));
  expect(stroke(line, { width: 0, cap: 'square', dash: [1, 1] })).toStrictEqual(draw(path()));
});

it('paints a degenerate subpath as a circle for round caps and skips a lone move', () => {
  const centre = p(2, 3);
  const zero = subpath(centre, centre);
  expect(stroke(zero, { width: 2, cap: 'square' })).toStrictEqual(draw(path()));
  expect(stroke(zero, { width: 2, cap: 'butt' })).toStrictEqual(draw(path()));
  expect(stroke(subpath(centre), { width: 2, cap: 'round' })).toStrictEqual(draw(path()));
  const dot = polygon(
    p(3, 3),
    ...quarter.map(([x, y]) => p(2 + x, 3 + y)),
    ...quarter.map(([x, y]) => p(2 - y, 3 + x)),
    ...quarter.map(([x, y]) => p(2 - x, 3 - y)),
    ...quarter.map(([x, y]) => p(2 + y, 3 - x)),
  );
  expect(stroke(zero, { width: 2, cap: 'round' })).toStrictEqual(draw(dot));
});

it('limits dash work even for gaps and zero-length dashes', () => {
  const style = { width: 1, dash: [0, 1 / 65_536] };
  const at = path(subpath(p(0, 0), p(0.5 - 1 / 131_072, 0)));
  const beyond = path(subpath(p(0, 0), p(0.5, 0)));
  expect(strokePath(at, style)).toStrictEqual({ fillRule: 'nonzero', subpaths: [], coverageMode: 'overlapping' });
  const over = (): FlatPath => strokePath(beyond, style);
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'render-dash-steps' }));
});

it('adds each outline point and each dash step to the work, up to the step past the dash limit', () => {
  const style = { width: 1, dash: [0, 1 / 65_536] };
  const atWork = geometryWork();
  strokePath(path(subpath(p(0, 0), p(0.5 - 1 / 131_072, 0))), style, atWork);
  const beyondWork = geometryWork();
  expect(() => strokePath(path(subpath(p(0, 0), p(0.5, 0))), style, beyondWork)).toThrow(expect.objectContaining({ reason: 'render-dash-steps' }));
  // A butt-capped line 2 wide is a rectangle of four outline points, and a dash pattern [1 1] along a line 3 long takes three steps after reading its two entries.
  const rectangleWork = geometryWork();
  strokePath(path(subpath(p(0, 1), p(3, 1))), { width: 2 }, rectangleWork);
  const dashedWork = geometryWork();
  const dashed = strokePath(path(subpath(p(0, 1), p(3, 1))), { width: 2, dash: [1, 1] }, dashedWork);
  expect([atWork, beyondWork, rectangleWork, { work: dashedWork, contours: dashed.subpaths.length }]).toStrictEqual([
    { segments: 0, dashSteps: 2 + 65_536 },
    { segments: 0, dashSteps: 2 + 65_537 },
    { segments: 4, dashSteps: 0 },
    { work: { segments: 8, dashSteps: 2 + 3 }, contours: 2 },
  ]);
});

it('keeps chords of a 100-pixel-radius cap and join within a tenth of the circle', () => {
  const input = path(subpath(p(-300, 0), p(0, 0), p(-180, 240)));
  const { subpaths } = strokePath(input, { width: 200, cap: 'round', join: 'round' });
  const [outline] = subpaths;
  if (outline === undefined) {
    throw new Error('Expected a stroke outline.');
  }
  const points = [outline.start, ...outline.points];
  const chordErrors = [p(-300, 0), p(0, 0), p(-180, 240)].map(centre => {
    let greatest = 0;
    for (const [index, a] of points.entries()) {
      const b = points[index + 1] ?? outline.start;
      const ar = Math.sqrt((a.x - centre.x) * (a.x - centre.x) + (a.y - centre.y) * (a.y - centre.y));
      const br = Math.sqrt((b.x - centre.x) * (b.x - centre.x) + (b.y - centre.y) * (b.y - centre.y));
      if (Math.abs(ar - 100) < 1e-9 && Math.abs(br - 100) < 1e-9) {
        const mx = (a.x + b.x) / 2 - centre.x;
        const my = (a.y + b.y) / 2 - centre.y;
        greatest = Math.max(greatest, 100 - Math.sqrt(mx * mx + my * my));
      }
    }
    return greatest;
  });
  expect(chordErrors.map(error => error > 0 && error <= 0.1)).toStrictEqual([true, true, true]);
});

it('outlines 5,000 round dots within the path segment limit', () => {
  const input = path(subpath(p(0, 0), p(4999, 0)));
  const { subpaths } = strokePath(input, { width: 1, cap: 'round', dash: [0, 1] });
  expect(subpaths.map(({ start }) => start)).toStrictEqual(Array.from({ length: 5000 }, (_, i) => p(i + 0.5, 0)));
});

const squareDots = (end: number) => strokePath(path(subpath(p(0, 0), p(end, 0))), { width: 1, cap: 'square', dash: [0, 1] });

it('bounds the points in a stroke outline independently of dash steps', () => {
  expect(squareDots(16_383).subpaths.map(({ start, points }) => [start, ...points])).toStrictEqual(
    Array.from({ length: 16_384 }, (_, i) => [p(i - 0.5, -0.5), p(i + 0.5, -0.5), p(i + 0.5, 0.5), p(i - 0.5, 0.5)]),
  );
  const beyond = () => squareDots(16_384);
  expect(beyond).toThrow(ResourceLimitError);
  expect(beyond).toThrow(expect.objectContaining({ reason: 'render-path-segments' }));
});

it('discards successive identical vertices when both sides of a round cap emit an endpoint', () => {
  const outline = strokePath(path(subpath(p(2, 3), p(6, 3))), { width: 2, cap: 'round' });
  const duplicates = outline.subpaths.flatMap(({ start, points }) => {
    const previous = [start, ...points];
    return points.filter(({ x, y }, i) => x === previous[i]?.x && y === previous[i].y);
  });
  expect(duplicates).toStrictEqual([]);
});

// Strokes `input` under a processed-bytes budget of `points` points, counting the outline points it keeps, and returns the outline or the error with what was charged and kept.
const metered = (input: FlatPath, style: StrokeStyle, points: number) => {
  const budget = operationBudgets({ maxProcessedBytes: points * 16, maxImageBytes: 0 });
  let kept = 0;
  const pointMap = (point: Point): Point => {
    kept++;
    return point;
  };
  try {
    return { outline: withBudgets(budget, () => strokePath(input, { ...style, pointMap })), charged: budget.meter.used, kept };
  } catch (error: unknown) {
    return { error, charged: budget.meter.used, kept };
  }
};

it('charges nothing for the arc points of round joins and caps at ordinary scales', () => {
  const corner = path(subpath(p(2, 3), p(6, 3), p(6, 7)));
  // The outer side keeps its two ends, the start of the join and the arc's eight points, and the inner side its two ends and the corner.
  expect(metered(corner, { width: 2, join: 'round' }, 0)).toStrictEqual({ outline: strokePath(corner, { width: 2, join: 'round' }), charged: 0, kept: 11 + 3 });
  // The outline keeps the ends of the sides and each cap's 16 arc points; the start of the second side, equal to the last point of the cap before it, is dropped uncharged, since no arc computed it.
  const line = path(subpath(p(2, 3), p(6, 3)));
  expect(metered(line, { width: 2, cap: 'round' }, 0)).toStrictEqual({ outline: strokePath(line, { width: 2, cap: 'round' }), charged: 0, kept: 3 + 2 * 16 });
  // Points sampled along a straight line turn by a few units in the last place at some vertices, where a join's single chord ends on the point it starts from and is dropped.
  const end = p(2400.3, 3100.7);
  const straight = path(subpath(p(0, 0), ...Array.from({ length: 100 }, (_, i) => p((end.x * (i + 1)) / 100, (end.y * (i + 1)) / 100))));
  expect(metered(straight, { width: 1, join: 'round' }, 0)).toStrictEqual({
    outline: strokePath(straight, { width: 1, join: 'round' }),
    charged: 0,
    kept: 2 * 101,
  });
});

it('charges each point of a bisected round dot arc that rounds to the point before it, and refuses a budget one point short', () => {
  // A radius of 1 needs eight chords a quadrant, and at 2^60 every point of them rounds to the centre.
  const centre = p(2 ** 60, 2 ** 60);
  const dot = path(subpath(centre, centre));
  expect(metered(dot, { width: 2, cap: 'round' }, 32)).toStrictEqual({
    outline: { fillRule: 'nonzero', subpaths: [{ start: centre, points: [], closed: true }], coverageMode: 'accumulate' },
    charged: 32 * 16,
    kept: 1,
  });
  const short = metered(dot, { width: 2, cap: 'round' }, 31);
  expect(short.error).toBeInstanceOf(ResourceLimitError);
  expect(short.error).toMatchObject({ reason: 'max-processed-bytes' });
  expect([short.charged, short.kept]).toStrictEqual([32 * 16, 1]);
  // A radius of 0.2 bisects each quadrant once, into two chords whose ends are charged.
  expect(metered(dot, { width: 0.4, cap: 'round' }, 8)).toStrictEqual({
    outline: { fillRule: 'nonzero', subpaths: [{ start: centre, points: [], closed: true }], coverageMode: 'accumulate' },
    charged: 8 * 16,
    kept: 1,
  });
});

// Far from the origin consecutive chord ends of this radius mostly round to the same coordinates, and a quadrant takes 65,536 chords, the most an arc can.
const far = 2 ** 70;
const farRadius = 250_658_593.99688867;

it('charges every arc point of a round dot or join that the outline does not keep', () => {
  const dot = metered(path(subpath(p(far, far), p(far, far))), { width: 2 * farRadius, cap: 'round' }, 2 ** 30);
  // The dot keeps its first point and 11,376 of its 4 × 65,536 arc points, and is charged for the rest.
  expect([dot.charged, dot.kept]).toStrictEqual([(4 * 65_536 - 11_376) * 16, 1 + 11_376]);
  const join = metered(path(subpath(p(far - 2 ** 40, far), p(far, far), p(far, far + 2 ** 40))), { width: 2 * farRadius, join: 'round' }, 2 ** 30);
  // Besides the arc's points the outline keeps the ends of both sides, the start of the join and the inner corner.
  expect([join.charged, join.kept]).toStrictEqual([(65_536 - 2844) * 16, 6 + 2844]);
});

it('stops a round dot whose arc points mostly round to one another at the first dropped point past the budget', () => {
  const refused = metered(path(subpath(p(far, far), p(far, far))), { width: 2 * farRadius, cap: 'round' }, 4096);
  expect(refused.error).toBeInstanceOf(ResourceLimitError);
  expect(refused.error).toMatchObject({ reason: 'max-processed-bytes' });
  // Beside the dot's first point, it has kept 101 arc points when the 4,097th dropped one is charged.
  expect([refused.charged, refused.kept]).toStrictEqual([4097 * 16, 1 + 101]);
});

it('bisects a round dot 16 times and refuses a radius that needs a 17th bisection', () => {
  // Far from the origin consecutive chord ends round to the same coordinates, so the outline stays within its point limit.
  const centre = p(2 ** 70, 2 ** 70);
  const dot = (radius: number) => strokePath(path(subpath(centre, centre)), { width: 2 * radius, cap: 'round' });
  const radius = 250_658_593.99688867;
  const { subpaths } = dot(radius);
  const points = subpaths.flatMap(({ start, points: rest }) => [start, ...rest]);
  // One unit in the last place at 2^70 is 2^18, so a rounded point lies within 2^18 × √2 of the circle.
  const deviation = Math.max(...points.map(({ x, y }) => Math.abs(Math.sqrt((x - centre.x) * (x - centre.x) + (y - centre.y) * (y - centre.y)) - radius)));
  expect([subpaths.length, points.length, deviation <= 262_144 * Math.SQRT2]).toStrictEqual([1, 11_377, true]);
  const beyond = () => dot(250_658_593.9968887);
  expect(beyond).toThrow(ResourceLimitError);
  expect(beyond).toThrow(expect.objectContaining({ reason: 'render-path-segments' }));
});

type Join = NonNullable<StrokeStyle['join']>;
const joins: ReadonlyArray<Join> = ['miter', 'bevel', 'round'];

it('connects vertices inside a curve as a round join does, whatever the join, and keeps the join where a coincident vertex is not inside one', () => {
  // The turn at (50, 0) has a miter ratio of 8.58 toward (8, 10), under the default limit of 10, and 11.33 toward (-6, 10), past it.
  for (const end of [p(8, 10), p(-6, 10)]) {
    const unmarked = subpath(p(0, 0), p(50, 0), end, p(end.x + 40, end.y + 2));
    const marked = { ...unmarked, smooth: [0, 2] };
    const round = strokePath(path(unmarked), { width: 2, join: 'round' });
    expect(strokePath(path(unmarked), { width: 2, join: 'miter' })).not.toStrictEqual(round);
    expect(strokePath(path(unmarked), { width: 2, join: 'bevel' })).not.toStrictEqual(round);
    for (const join of joins) {
      expect(strokePath(path(marked), { width: 2, join })).toStrictEqual(round);
    }
  }
  // A vertex inside a curve that coincides with the curve's end, which is not inside it, is a joint, whichever of the two comes first.
  const corner = strokePath(path(subpath(p(0, 0), p(50, 0), p(8, 10))), { width: 2, join: 'miter' });
  const tip = 50 + (Math.sqrt(1864) + 42) / 10;
  expect(corner.subpaths.flatMap(({ start, points }) => [start, ...points]).filter(({ x }) => x > 51)).toStrictEqual([p(tip, -1)]);
  for (const smooth of [
    [0, 1],
    [1, 2],
  ]) {
    expect(strokePath(path({ ...subpath(p(0, 0), p(50, 0), p(50, 0), p(8, 10)), smooth }), { width: 2, join: 'miter' })).toStrictEqual(corner);
  }
});

const curve = (start: Point, closed: boolean, ...segments: ReadonlyArray<PathSegment>): DevicePath => ({
  fillRule: 'nonzero',
  subpaths: [{ start, closed, segments }],
});
const cubicTo = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): PathSegment => ({
  kind: 'cubic',
  first: p(x1, y1),
  second: p(x2, y2),
  end: p(x3, y3),
});
const contours = ({ subpaths }: FlatPath): ReadonlyArray<ReadonlyArray<Point>> => subpaths.map(({ start, points }) => [start, ...points]);
const distance = (a: Point, b: Point): number => Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y));

const missing = (from: ReadonlyArray<ReadonlyArray<Point>>, other: ReadonlyArray<ReadonlyArray<Point>>): ReadonlyArray<Point> => {
  const kept = other.flat();
  return from.flat().filter(point => !kept.some(({ x, y }) => x === point.x && y === point.y));
};

// The points the miter outline keeps that the round outline lacks, each true when it lies farther than the radius and the flattening tolerance from a corner; those the round outline keeps that the miter outline lacks, each true when it lies at the radius from a corner; and the two outlines without them.
const joinsAt = (input: DevicePath, corners: ReadonlyArray<Point>, style: StrokeStyle) => {
  const flat = flattenPath(input, { curveVertices: true });
  const radius = style.width / 2;
  const miter = contours(strokePath(flat, { ...style, join: 'miter' }));
  const round = contours(strokePath(flat, { ...style, join: 'round' }));
  const tips = missing(miter, round);
  const arcs = missing(round, miter);
  const near = (point: Point, reach: (gap: number) => boolean): boolean => corners.some(corner => reach(distance(point, corner)));
  const shared = (contour: ReadonlyArray<Point>): ReadonlyArray<Point> => contour.filter(point => !tips.includes(point) && !arcs.includes(point));
  return {
    tips: tips.map(point => near(point, gap => gap > radius + PATH_TOLERANCE && gap < radius * 10)),
    arcs: arcs.map(point => near(point, gap => Math.abs(gap - radius) < 1e-9)),
    miter: miter.map(shared),
    round: round.map(shared),
  };
};

it('keeps the join at the corner between two curves and connects the vertices inside each as a round join does', () => {
  const input = curve(p(10, 30), false, cubicTo(30, 90, 60, 90, 80, 30), cubicTo(100, 90, 130, 90, 150, 30));
  const { tips, arcs, miter, round } = joinsAt(input, [p(80, 30)], { width: 6 });
  expect(tips).toStrictEqual([true]);
  expect(arcs.length > 1 && arcs.every(Boolean)).toBe(true);
  expect(miter).toStrictEqual(round);
  // A dash longer than the path strokes the same outline: the corner after the vertices inside the first curve keeps its join.
  const flat = flattenPath(input, { curveVertices: true });
  expect(strokePath(flat, { width: 6, dash: [500, 1] }).subpaths).toStrictEqual(strokePath(flat, { width: 6 }).subpaths);
});

it('keeps the joins where a closed curve meets its closing segment', () => {
  const { tips, arcs, miter, round } = joinsAt(curve(p(80, 80), true, cubicTo(70, 30, 80, 30, 70, 60)), [p(80, 80), p(70, 60)], { width: 9 });
  expect(tips).toStrictEqual([true, true]);
  expect(arcs.length > 2 && arcs.every(Boolean)).toBe(true);
  expect(miter).toStrictEqual(round);
});

it('strokes a cusp and a loop as round joins stroke them', () => {
  for (const input of [curve(p(30, 20), false, cubicTo(130, 110, 30, 110, 130, 20)), curve(p(20, 20), false, cubicTo(170, 110, -10, 110, 140, 20))]) {
    const flat = flattenPath(input, { curveVertices: true });
    expect(strokePath(flat, { width: 9, join: 'miter' })).toStrictEqual(strokePath(flat, { width: 9, join: 'round' }));
  }
});

describe('properties', () => {
  it('strokes a single open curve with butt caps under every join as under round joins', async () => {
    const coordinate = fc.integer({ min: 0, max: 200 });
    const point = fc.record({ x: coordinate, y: coordinate });
    await fc.assert(
      fc.property(point, point, point, point, fc.integer({ min: 1, max: 24 }), fc.constantFrom(...joins), (start, first, second, end, width, join) => {
        const flat = flattenPath(curve(start, false, { kind: 'cubic', first, second, end }), { curveVertices: true });
        expect(strokePath(flat, { width, join })).toStrictEqual(strokePath(flat, { width, join: 'round' }));
      }),
    );
  });
});
