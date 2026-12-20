import type { PathGeometry, Point, Segment } from '../model/illustratorDocument.ts';
import type { AffineMatrix } from './convertPageToItems.ts';

import { describe, expect, it } from 'vitest';

import { keepsStroke, scaledDash, singularValues } from './transform.ts';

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

describe('keepsStroke on miter joins', () => {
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
    expect(keepsStroke(square, solid(10, Math.SQRT2), [cos, sin, -sin, cos, 0, 0])).toBe(true);
  });

  it('judges a mirrored path as the path itself', () => {
    expect([1, 1.001].map(stretch => mirrored(stretch))).toStrictEqual([true, false]);
  });
});
