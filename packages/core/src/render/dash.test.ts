import type { StrokeLine } from './dash.ts';

import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { DashPattern } from './dash.ts';
import { geometryWork } from './path.ts';

const p = (x: number, y: number) => ({ x, y });
const line = (x: number, y: number, dx: number, dy: number): StrokeLine => {
  const length = Math.abs(dx) + Math.abs(dy);
  return { from: p(x, y), to: p(x + dx, y + dy), direction: p(dx / length, dy / length), length };
};

it('retains a trailing zero-length dash at a closed seam without duplicating a dot already there', () => {
  const lines = [line(0, 0, 10, 0), line(10, 0, 0, 12.5), line(10, 12.5, -10, 0), line(0, 12.5, 0, -12.5)];
  const dots = (closed: boolean) => new DashPattern([0, 10], 5).runs(lines, closed).flatMap(run => run.points);
  const expected = [p(5, 0), p(10, 5), p(7.5, 12.5), p(0, 10), p(0, 0)];
  expect(dots(false)).toStrictEqual(expected);
  expect(dots(true)).toStrictEqual(expected);
  const square = [line(0, 0, 10, 0), line(10, 0, 0, 10), line(10, 10, -10, 0), line(0, 10, 0, -10)];
  expect(new DashPattern([0, 10], 0).runs(square, true).flatMap(run => run.points)).toStrictEqual([p(0, 0), p(10, 0), p(10, 10), p(0, 10)]);
});

const dot = (x: number, y: number, dx: number, dy: number) => ({ points: [p(x, y)], closed: false, direction: p(dx, dy) });

it('paints consecutive zero-length dashes at one point as one dot, at the seam and along the path', () => {
  const square = [line(0, 0, 10, 0), line(10, 0, 0, 10), line(10, 10, -10, 0), line(0, 10, 0, -10)];
  const corners = [dot(0, 0, 1, 0), dot(10, 0, 0, 1), dot(10, 10, -1, 0), dot(0, 10, 0, -1)];
  expect(new DashPattern([0, 0, 0, 10], 0).runs(square, true)).toStrictEqual(corners);
  expect(new DashPattern([0, 0, 0, 10], 0).runs(square, false)).toStrictEqual([...corners, dot(0, 0, 0, -1)]);
});

it('starts at the exact phase boundary and wraps negative phases', () => {
  const lines = [line(0, 0, 7, 0)];
  const expected = [{ points: [p(4, 0), p(6, 0)], closed: false }];
  expect(new DashPattern([2, 0, 0, 4], 2).runs(lines, false)).toStrictEqual([
    { points: [p(0, 0)], direction: p(1, 0), closed: false },
    ...expected,
    { points: [p(6, 0)], direction: p(1, 0), closed: false },
  ]);
  expect(new DashPattern([2, 4], -4).runs(lines, false)).toStrictEqual(expected);
});

it('joins a painted seam only when both runs reach it and closes a continuous dash', () => {
  const lines = [line(0, 0, 4, 0), line(4, 0, 0, 3), line(4, 3, -4, 0), line(0, 3, 0, -3)];
  expect(new DashPattern([2, 3], 3).runs(lines, true)).toStrictEqual([
    { points: [p(2, 0), p(4, 0)], closed: false },
    { points: [p(4, 3), p(2, 3)], closed: false },
    { points: [p(0, 2), p(0, 0)], closed: false },
  ]);
  expect(new DashPattern([13, 2], 3).runs(lines, true)).toStrictEqual([{ points: [p(0, 2), p(0, 0), p(4, 0), p(4, 3), p(1, 3)], closed: false }]);
  expect(new DashPattern([15, 2], 0).runs(lines, true)).toStrictEqual([{ points: [p(0, 0), p(4, 0), p(4, 3), p(0, 3), p(0, 0)], closed: true }]);
});

it('accepts a dash array at the length limit and refuses one extra entry', () => {
  const lengths = Array.from({ length: 65_536 }, () => 1);
  expect(new DashPattern(lengths, 0).runs([line(0, 0, 1.5, 0)], false)).toStrictEqual([{ points: [p(0, 0), p(1, 0)], closed: false }]);
  const beyond = () => new DashPattern([...lengths, 1], 0);
  expect(beyond).toThrow(ResourceLimitError);
  expect(beyond).toThrow(expect.objectContaining({ reason: 'render-dash-steps' }));
});

it('reduces a phase equal to one fractional dash period to zero', () => {
  const lengths = [0.1, 0.2];
  const lines = [line(0, 0, 0.25, 0)];
  expect(new DashPattern(lengths, 0.1 + 0.2).runs(lines, false)).toStrictEqual([{ points: [p(0, 0), p(0.1, 0)], closed: false }]);
});

// A pattern of 65,536 entries is read whole; one of 65,537 is refused, its entries counted as read all the same.
it('counts the entries of a pattern at the entry limit and of one past it before refusing it', () => {
  const atLimit = geometryWork();
  new DashPattern(
    Array.from({ length: 65_536 }, () => 1),
    0,
    atLimit,
  );
  const past = geometryWork();
  expect(
    () =>
      new DashPattern(
        Array.from({ length: 65_537 }, () => 1),
        0,
        past,
      ),
  ).toThrow(expect.objectContaining({ reason: 'render-dash-steps' }));
  expect([atLimit.dashSteps, past.dashSteps]).toStrictEqual([65_536, 65_537]);
});

it('counts each entry the pattern reads and each step it takes as dash steps of the work', () => {
  const work = geometryWork();
  // The constructor reads both entries, then passes the first, 2 long, to start 0.5 into the gap.
  const pattern = new DashPattern([2, 1], 2.5, work);
  const read = work.dashSteps;
  // Along a line 6 long: the gap's last 0.5, a dash from 0.5 to 2.5, a gap, a dash from 3.5 to 5.5 and the first 0.5 of a gap.
  const runs = pattern.runs([line(0, 0, 6, 0)], false);
  expect({ read, steps: work.dashSteps - read, runs }).toStrictEqual({
    read: 3,
    steps: 5,
    runs: [
      { points: [p(0.5, 0), p(2.5, 0)], closed: false },
      { points: [p(3.5, 0), p(5.5, 0)], closed: false },
    ],
  });
});

const inside = (x: number, y: number, dx: number, dy: number): StrokeLine => ({ ...line(x, y, dx, dy), smoothStart: true });

it('marks the vertices inside a curve that a run passes, counted from the point after its start', () => {
  // A curve's interior vertices at (4, 0) and (4, 4), then a real corner at (0, 4).
  const lines = [line(0, 0, 4, 0), inside(4, 0, 0, 4), inside(4, 4, -4, 0), line(0, 4, 0, -4)];
  expect(new DashPattern([14, 2], 1).runs(lines, false)).toStrictEqual([
    { points: [p(0, 0), p(4, 0), p(4, 4), p(0, 4), p(0, 3)], closed: false, smooth: [0, 2] },
    { points: [p(0, 1), p(0, 0)], closed: false },
  ]);
});

it('marks no vertex inside a curve where a run starts or ends', () => {
  const lines = [line(0, 0, 4, 0), inside(4, 0, 0, 4), inside(4, 4, -4, 0)];
  expect(new DashPattern([4, 4], 0).runs(lines, false)).toStrictEqual([
    { points: [p(0, 0), p(4, 0)], closed: false },
    { points: [p(4, 4), p(0, 4)], closed: false },
  ]);
});

it('shifts the marks of the run after the seam of a closed subpath and leaves the seam a joint', () => {
  const lines = [line(0, 0, 4, 0), inside(4, 0, 0, 4), inside(4, 4, -4, 0), line(0, 4, 0, -2), inside(0, 2, 0, -2)];
  expect(new DashPattern([10, 2], 0).runs(lines, true)).toStrictEqual([
    { points: [p(0, 4), p(0, 2), p(0, 0), p(4, 0), p(4, 4), p(2, 4)], closed: false, smooth: [0, 1, 2, 4] },
  ]);
  expect(new DashPattern([100, 1], 0).runs(lines, true)).toStrictEqual([
    { points: [p(0, 0), p(4, 0), p(4, 4), p(0, 4), p(0, 2), p(0, 0)], closed: true, smooth: [0, 2, 3, 4] },
  ]);
});
