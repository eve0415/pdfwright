import type { PathGeometry, Point, Segment } from '../model/illustratorDocument.ts';
import type { AffineMatrix } from './convertPageToItems.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ACCURACY, dashRange, keepsStroke, penWidth, scaledDash, singularValues } from './transform.ts';

describe('singularValues', () => {
  it.each([
    { case: 'a quarter turn scaled by 2', matrix: [0, 2, -2, 0, 5, 6], expected: { sum: 4, difference: 0 } },
    { case: 'a mirror scaled by 2', matrix: [-2, 0, 0, 2, 5, 6], expected: { sum: 4, difference: 0 } },
    { case: 'a mirror across the diagonal scaled by 3', matrix: [0, 3, 3, 0, 5, 6], expected: { sum: 6, difference: 0 } },
    { case: 'scales of 3 and 1', matrix: [3, 0, 0, 1, 5, 6], expected: { sum: 4, difference: 2 } },
    { case: 'scales of 3 and 1, mirrored', matrix: [3, 0, 0, -1, 5, 6], expected: { sum: 4, difference: 2 } },
  ] as const satisfies Array<{ case: string; matrix: AffineMatrix; expected: object }>)(
    'gives the sum and difference of the scales of $case',
    ({ matrix, expected }) => {
      expect(singularValues(matrix)).toStrictEqual(expected);
    },
  );
});

it('scales exact dash lengths and an exact phase by the mean scale', () => {
  const dash = { array: [{ numerator: 1n, denominator: 2n }, 3], phase: { numerator: 3n, denominator: 4n } };
  expect(scaledDash(dash, [3, 0, 0, 1, 5, 6])).toStrictEqual({ array: [1, 6], phase: 1.5 });
});

it('gives the shortest positive and the longest dash length, reading each array once', () => {
  let reads = 0;
  const counted: Array<number> = [];
  for (const [at, length] of [3, 0, 0.5, 7, 2].entries()) {
    Object.defineProperty(counted, at, {
      get: () => {
        reads++;
        return length;
      },
    });
  }
  expect([dashRange(counted), dashRange(counted)]).toStrictEqual([
    [0.5, 7],
    [0.5, 7],
  ]);
  expect(reads).toBe(5);
});

const path = (start: Point, segments: ReadonlyArray<Segment>, closed = true): PathGeometry => ({ subpaths: [{ start, segments, closed }] });
const polygon = (start: Point, ...points: ReadonlyArray<Point>): PathGeometry =>
  path(
    start,
    points.map(to => ({ kind: 'line', to })),
  );
const HAIRLINE = { width: 0, join: 'miter', miterLimit: 10, dash: [1] } as const;
// Scales of 1 + 2⁻¹⁰ and 1, under which a dash end t along a subpath in user space moves by up to t · 2⁻¹¹, which passes 0.01 pt at t = 20.48.
const SLIGHT: AffineMatrix = [1 + 2 ** -10, 0, 0, 1, 0, 0];

describe('keepsStroke on dashes', () => {
  // Each curve starts and ends at 0 0 and reaches `reach` by one control point alone, so that the other points are no longer than 0.
  it.each([
    { case: 'the first control point of a curve', segment: (reach: number) => ({ kind: 'curve', control1: [0, reach], control2: [0, 0], to: [0, 0] }) },
    { case: 'the second control point of a curve', segment: (reach: number) => ({ kind: 'curve', control1: [0, 0], control2: [0, reach], to: [0, 0] }) },
    { case: 'the control point of a quadratic', segment: (reach: number) => ({ kind: 'quadratic', control: [0, reach], to: [0, 0] }) },
  ] as const satisfies Array<{ case: string; segment: (reach: number) => Segment }>)('measures the path through $case', ({ segment }) => {
    const keeps = [10, 10.3].map(reach => keepsStroke(path([0, 0], [segment(reach)], false), HAIRLINE, SLIGHT));
    expect(keeps).toStrictEqual([true, false]);
  });

  // Under scales of 3 and 1, a path L long as mapped is up to L long in user space, where a dash end t along it moves by up to t, so that L passes at 0.01; the mean scale of 2 would admit 0.02.
  it('takes the path to be as long in user space as the smaller scale allows', () => {
    expect([0.0045, 0.0075].map(height => keepsStroke(polygon([0, 0], [0, height]), HAIRLINE, [3, 0, 0, 1, 0, 0]))).toStrictEqual([true, false]);
  });
});

// A diamond of right angles in user space, mapped by x · `stretch`: its side corners sharpen as it is stretched and widen as it is narrowed.
const diamond = (stretch: number): PathGeometry => polygon([100 * stretch, 50], [150 * stretch, 100], [100 * stretch, 150], [50 * stretch, 100]);
const solid = (width: number, miterLimit: number) => ({ width, join: 'miter', miterLimit, dash: [] }) as const;

const spike = (stretch: number): PathGeometry => polygon([99 * stretch, 20], [100 * stretch, 100], [101 * stretch, 20]);
const mirrored = (stretch: number): boolean => keepsStroke(diamond(-stretch), solid(10, 1.4143), [-stretch, 0, 0, 1, 0, 0]);

// The point `length` from 0 0 at `turn` degrees past the diagonal, y scaled by 0.97 as mapped.
const diagonal = (length: number, turn: number): Point => {
  const angle = ((45 + turn) * Math.PI) / 180;
  return [length * Math.cos(angle), 0.97 * length * Math.sin(angle)];
};

// An open path up to a joint on the diagonal, where it turns by `degrees`, half before and half after, and on, y scaled by 0.97 as mapped.
const SQUASHED: AffineMatrix = [1, 0, 0, 0.97, 0, 0];
const jointed = (degrees: number): PathGeometry => {
  const [x, y] = diagonal(40, degrees / 2);
  return path(
    [-Number(diagonal(40, -degrees / 2)[0]), -Number(diagonal(40, -degrees / 2)[1])],
    [
      { kind: 'line', to: [0, 0] },
      { kind: 'line', to: [x, y] },
    ],
    false,
  );
};

const opened = (start: Point, ...points: ReadonlyArray<Point>): PathGeometry =>
  path(
    start,
    points.map(to => ({ kind: 'line', to })),
    false,
  );

// A regular octagon of circumradius 1 about 0 0, its first vertex at 0° or at 22.5°, from the cosines √(2 + √2)/2, √2/2 and √(2 − √2)/2 of 22.5°, 45° and 67.5°.
const [COS, HALF, SIN] = [Math.sqrt(2 + Math.SQRT2) / 2, Math.SQRT1_2, Math.sqrt(2 - Math.SQRT2) / 2];
const OCTAGON = [
  [1, 0],
  [HALF, HALF],
  [0, 1],
  [-HALF, HALF],
  [-1, 0],
  [-HALF, -HALF],
  [0, -1],
  [HALF, -HALF],
] as const satisfies Array<Point>;
const TURNED_OCTAGON = [
  [COS, SIN],
  [SIN, COS],
  [-SIN, COS],
  [-COS, SIN],
  [-COS, -SIN],
  [-SIN, -COS],
  [SIN, -COS],
  [COS, -SIN],
] as const satisfies Array<Point>;
// The points scaled by 40 about 200 200, y scaled by 0.97 as mapped.
const at = (u: number, v: number): Point => [200 + 40 * u, 0.97 * (200 + 40 * v)];
const squashed = (points: ReadonlyArray<readonly [number, number]>): [Point, ...Array<Point>] => {
  const [[x, y] = [0, 0], ...rest] = points;
  return [at(x, y), ...rest.map(([u, v]) => at(u, v))];
};

describe('keepsStroke on miter joins', () => {
  // Along the diagonal each tip slides along the other stroke's edge, about 0.011 pt from the other tip, and lies within 0.01 pt of the other outline along the miter up to a turn of 83.59°: the written tip lies 0.00999 pt past it at 83.5° and just over 0.01 pt at 83.6°.
  it('keeps a joint whose tip slides along the stroke edge until a tip passes 0.01 pt from the other outline', () => {
    expect([0, 1e-6, 83.5, 83.6].map(degrees => keepsStroke(jointed(degrees), solid(1, 10), SQUASHED))).toStrictEqual([true, true, true, false]);
  });

  // ISO 32000-1:2008, 8.4.3.5: past its bevel a miter reaches half the width times sin² over cos of half the turn, here 0.00982 pt at 37.5° and 0.01009 pt at 38° for the source's miter drawn at the written width, while the tips lie 0.013 pt apart and the written tip lies 0.0104 pt past the source outline along the miter.
  it('keeps a corner whose miters reach at most 0.01 pt past their bevels', () => {
    // The cosines and sines of 37.5° and 38°.
    const turns = [
      [0.7933533402912352, 0.6087614290087207],
      [0.788010753606722, 0.6156614753256582],
    ] as const;
    expect(turns.map(([cos, sin]) => keepsStroke(opened([-40, 0], [0, 0], [40 * cos, 0.8 * 40 * sin]), solid(0.2, 10), [1, 0, 0, 0.8, 0, 0]))).toStrictEqual([
      true,
      false,
    ]);
  });

  // A corner turning by 120°, whose tips lie 0.00998 pt apart at a width of 1.33 and 0.01006 pt at 1.34, while along the miter the written tip lies twice as far past the source outline.
  it('keeps a corner whose tip as mapped lies within 0.01 pt of the written tip', () => {
    const corner = opened([-40, 0], [0, 0], [-20, 0.97 * 20 * Math.sqrt(3)]);
    expect([1.33, 1.34].map(width => keepsStroke(corner, solid(width, 10), SQUASHED))).toStrictEqual([true, false]);
  });

  // The tips lie up to 0.0139 pt apart, and each lies within 0.0059 pt of the other outline along the miter with a vertex at 0° and within 0.0081 pt with one at 22.5°.
  it('keeps the corners of a regular octagon 1 pt wide whose sides scale by 1 and 0.97, either way round', () => {
    expect([OCTAGON, TURNED_OCTAGON].map(points => keepsStroke(polygon(...squashed(points)), solid(1, 10), SQUASHED))).toStrictEqual([true, true]);
  });

  // At the diagonal corners the written tip passes the source outline by 0.01 pt along the miter at a width of 1.71496, while the tips lie 0.024 pt apart there.
  it('refuses the octagon once a tip lies more than 0.01 pt from the other outline along the miter', () => {
    expect([1.714, 1.715].map(width => keepsStroke(polygon(...squashed(OCTAGON)), solid(width, 10), SQUASHED))).toStrictEqual([true, false]);
  });

  // One corner of the turned octagon each way: up a vertical side onto a diagonal, where the source tip passes the written outline first, at a width of 1.23721, while the written tip stays within 0.0003 pt of the source outline; and down a diagonal onto a horizontal side, the other way round, at 1.23569.
  it.each([
    { case: 'the source tip from the written outline', points: [TURNED_OCTAGON[7], TURNED_OCTAGON[0], TURNED_OCTAGON[1]], widths: [1.237, 1.238] },
    { case: 'the written tip from the source outline', points: [TURNED_OCTAGON[0], TURNED_OCTAGON[1], TURNED_OCTAGON[2]], widths: [1.235, 1.236] },
  ])('measures $case', ({ points, widths }) => {
    const corner = opened(...squashed(points));
    expect(widths.map(width => keepsStroke(corner, solid(width, 10), SQUASHED))).toStrictEqual([true, false]);
  });

  // ISO 32000-1:2008, 8.4.3.5: the source's miter ratio at an octagon's corner is 1 / sin 67.5°, which the corner's points give as 1.0823922002923938, one unit in the last place below the nearest double, and the source bevels only past it; one unit in the last place below that limit the source bevels while the written stroke, whose ratio as mapped is smaller, still miters, its tip about 0.08 pt past the source bevel.
  it('keeps an octagon corner at the miter limit and refuses it one unit in the last place below', () => {
    const corner = opened(...squashed([OCTAGON[0], OCTAGON[1], OCTAGON[2]]));
    expect([1.0823922002923938, 1.0823922002923936].map(limit => keepsStroke(corner, solid(1, limit), SQUASHED))).toStrictEqual([true, false]);
  });

  // The tip of a right angle's miter moves by √2 · 0.0075 pt, 0.0106.
  it('refuses the corners of a rectangle 1 pt wide whose sides scale by 1 and 0.97, and keeps those of one 0.9 pt wide', () => {
    const rectangle = polygon([20, 19.4], [70, 19.4], [70, 67.9], [20, 67.9]);
    expect([1, 0.9].map(width => keepsStroke(rectangle, solid(width, 10), SQUASHED))).toStrictEqual([false, true]);
  });

  // ISO 32000-1:2008, 8.4.3.5: the miter length over the width of a right angle is √2, between 1.4138 and 1.4143.
  it.each([
    { case: 'a corner mitered in user space and beveled as mapped', stretch: 1.001, stroke: solid(10, 1.4143), keeps: false },
    { case: 'a corner beveled in user space and mitered as mapped', stretch: 0.999, stroke: solid(10, 1.4138), keeps: false },
    { case: 'corners mitered in both', stretch: 1.001, stroke: solid(10, 1.5), keeps: true },
    { case: 'corners beveled in both', stretch: 1.001, stroke: solid(10, 1.4), keeps: true },
    { case: 'a corner whose spike is under 0.01 pt', stretch: 1.001, stroke: solid(0.02, 1.4143), keeps: true },
    { case: 'round joins', stretch: 1.001, stroke: { ...solid(10, 1.4143), join: 'round' }, keeps: true },
    { case: 'a matrix that only scales', stretch: 1, stroke: solid(10, 1.4143), keeps: true },
  ] as const)('judges $case', ({ stretch, stroke, keeps }) => {
    expect(keepsStroke(diamond(stretch), stroke, [stretch, 0, 0, 1, 0, 0])).toBe(keeps);
  });

  // Two sides 80 pt high and 2 pt apart at the foot meet in a tip half the width times about 80 above the corner, so a width of 1 puts it about 40 pt up; stretching x by 1.039 narrows the tip's height as mapped by about 0.75 pt more than y keeps.
  it('refuses a miter tip that moves by more than 0.01 pt, and keeps the same spike stretched by a thousandth of that', () => {
    expect([1.039, 1.000039].map(stretch => keepsStroke(spike(stretch), solid(1, 100), [stretch, 0, 0, 1, 0, 0]))).toStrictEqual([false, true]);
  });

  // The cosine and sine of 59°. A square's corners have the ratio √2 exactly, which rounding takes past a limit of √2 once the square is turned.
  it('keeps a corner at the limit itself under a turn, whose rounding would change its decision', () => {
    const [cos, sin] = [0.5150380749100544, 0.8571673007021122];
    const at = (x: number, y: number): Point => [cos * x - sin * y, sin * x + cos * y];
    const square = polygon(at(0, 0), at(30, 40), at(-10, 70), at(-40, 30));
    // The second matrix differs in the last binary digit of one entry, as a product of matrices does.
    for (const last of [cos, cos + Number.EPSILON / 2]) {
      expect(keepsStroke(square, solid(10, Math.SQRT2), [cos, sin, -sin, last, 0, 0])).toBe(true);
    }
  });

  it('judges a mirrored path as the path itself', () => {
    expect([1, 1.001].map(stretch => mirrored(stretch))).toStrictEqual([true, false]);
  });
});

// A margin of 1e-9 keeps rounding from deciding a corner on either side of a limit.
const clear = (value: number, bound: number): boolean => Math.abs(value - bound) > 1e-9 * bound;

describe('properties', () => {
  type Vector = readonly [number, number];
  const unit = ([x, y]: Vector): Vector => [x / Math.sqrt(x * x + y * y), y / Math.sqrt(x * x + y * y)];
  const apply = ([a, b, c, d]: AffineMatrix, [x, y]: Vector): Vector => [a * x + c * y, b * x + d * y];
  // ISO 32000-1:2008, 8.4.3.5: a corner turning from `incoming` to `outgoing` meets at an angle φ with cos φ = −incoming · outgoing, and its miter tip lies 1 / sin(φ/2) times half the width from the corner, along the bisector of the two edge normals on the outer side, where the ratio of miter length to width is 1 / sin(φ/2) as well.
  const miter = (incoming: Vector, outgoing: Vector, radius: number): { readonly tip: Vector; readonly ratio: number } => {
    const ratio = 1 / Math.sqrt((1 + incoming[0] * outgoing[0] + incoming[1] * outgoing[1]) / 2);
    const outward = incoming[0] * outgoing[1] - incoming[1] * outgoing[0] > 0 ? 1 : -1;
    const [x, y] = unit([outward * (incoming[1] + outgoing[1]), -outward * (incoming[0] + outgoing[0])]);
    return { tip: [radius * ratio * x, radius * ratio * y], ratio };
  };
  // A fraction from 0 to 1 in steps of a millionth, spread evenly where a double would favour its bounds.
  const fraction = fc.integer({ min: 0, max: 1_000_000 }).map(steps => steps / 1_000_000);
  const between = (low: number, high: number) => fraction.map(part => low + (high - low) * part);
  // A corner turning left or right by up to 180°, three times in four by 60° or more, where the tip-to-tip clause decides; a pen of 0.05 to 20 pt; a matrix that turns, mirrors or not, scales by 0.1 to 10 and then unevenly by up to what penWidth accepts.
  const corner = fc
    .record({
      heading: between(0, 2 * Math.PI),
      turn: fc.oneof({ arbitrary: between(Math.PI / 3, Math.PI), weight: 3 }, { arbitrary: between(0, Math.PI / 3), weight: 1 }),
      left: fc.boolean(),
      width: fraction.map(part => 0.05 * 400 ** part),
      limit: between(1, 20),
      angle: between(0, 2 * Math.PI),
      mirror: fc.boolean(),
      scale: fraction.map(part => 0.1 * 100 ** part),
      uneven: fc.tuple(between(-1, 1), between(-1, 1), between(-1, 1), between(-1, 1)),
    })
    .map(({ heading, turn, left, width, limit, angle, mirror, scale, uneven }) => {
      const reach = 0.04 / width;
      const side = mirror ? -1 : 1;
      const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
      const matrix: AffineMatrix = [
        scale * cos + reach * uneven[0],
        scale * sin + reach * uneven[1],
        -side * scale * sin + reach * uneven[2],
        side * scale * cos + reach * uneven[3],
        0,
        0,
      ];
      const outgoing = heading + (left ? turn : -turn);
      const incoming: Vector = [Math.cos(heading), Math.sin(heading)];
      return { incoming, outgoing: [Math.cos(outgoing), Math.sin(outgoing)] as const, width, limit, matrix };
    })
    .filter(({ incoming, outgoing, width, limit, matrix }) => {
      const written = penWidth(width, matrix);
      const cross = incoming[0] * outgoing[1] - incoming[1] * outgoing[0];
      if (written === undefined || Math.abs(cross) < 1e-6 || incoming[0] * outgoing[0] + incoming[1] * outgoing[1] < -0.999) {
        return false;
      }
      const source = miter(incoming, outgoing, width / 2);
      const target = miter(unit(apply(matrix, incoming)), unit(apply(matrix, outgoing)), written / 2);
      if (!clear(source.ratio, limit) || !clear(target.ratio, limit)) {
        return false;
      }
      // How far each miter, drawn at the written width, reaches past its bevel, which lies half the width over the ratio from the corner.
      const spike = ({ ratio }: typeof source): number => (ratio > limit ? 0 : (written / 2) * (ratio - 1 / ratio));
      const [x, y] = apply(matrix, source.tip);
      const apart = Math.sqrt((x - target.tip[0]) * (x - target.tip[0]) + (y - target.tip[1]) * (y - target.tip[1]));
      const spikes = spike(source) <= ACCURACY - 1e-9 && spike(target) <= ACCURACY - 1e-9;
      return spikes || (source.ratio < limit && target.ratio < limit && apart <= ACCURACY - 1e-9);
    });

  it('keeps every corner whose tips lie within 0.01 pt of each other or whose miters both reach at most 0.01 pt past their bevels', async () => {
    await fc.assert(
      fc.property(corner, ({ incoming, outgoing, width, limit, matrix }) => {
        const [x, y] = apply(matrix, incoming);
        const [u, v] = apply(matrix, outgoing);
        expect(keepsStroke(opened([-40 * x, -40 * y], [0, 0], [40 * u, 40 * v]), solid(width, limit), matrix)).toBe(true);
      }),
    );
  });
});
