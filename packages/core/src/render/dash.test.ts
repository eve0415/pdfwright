import type { StrokeLine } from './dash.ts';

import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { DashPattern } from './dash.ts';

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
