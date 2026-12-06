import type { DevicePath, PathSegment, Point } from './path.ts';

import { describe, expect, it } from 'vitest';

import { guardBandPath } from './guardBand.ts';

const point = (x: number, y: number): Point => ({ x, y });
const line = (x: number, y: number): PathSegment => ({ kind: 'line', end: point(x, y) });
const cubic = (first: Point, second: Point, end: Point): PathSegment => ({ kind: 'cubic', first, second, end });
const open = (start: Point, ...segments: ReadonlyArray<PathSegment>): DevicePath => ({ fillRule: 'nonzero', subpaths: [{ start, segments, closed: false }] });

const BOX = { left: 0, top: 0, right: 10, bottom: 10 };

describe('guardBandPath', () => {
  it('starts a subpath whose first segment is a cubic kept at its own start, outside the box, and closes it through the box', () => {
    // The cubic from (-5, 5) through (3, 5) and (6, 5) to (9, 5) reaches into the box, so it is kept and starts at (-5, 5), where a projected start (0, 5) would put a line before it.
    // The closing line from (9, 5) back to (-5, 5) crosses x = 0 at (0, 5), the box side, and runs on to the start.
    const path = open(point(-5, 5), cubic(point(3, 5), point(6, 5), point(9, 5)));
    expect(guardBandPath(path, BOX)).toStrictEqual(open(point(-5, 5), cubic(point(3, 5), point(6, 5), point(9, 5)), line(0, 5), line(-5, 5)));
  });

  it('projects the start of a subpath whose first segment is a line onto the box', () => {
    // The line from (-5, 5) to (5, 5) starts at the projection (0, 5), where it crosses x = 0.
    expect(guardBandPath(open(point(-5, 5), line(5, 5), line(5, 8)), BOX).subpaths[0]?.start).toStrictEqual(point(0, 5));
  });

  it('closes a subpath that starts outside the box and ends inside it with the line back to its start', () => {
    // The closing line runs from (5, 8) to (-5, 5): it crosses x = 0 at y = 8 + (0 - 5) × (5 - 8) / (-5 - 5) = 6.5, then the part beyond is projected onto the side, to (0, 5).
    expect(guardBandPath(open(point(-5, 5), line(5, 5), line(5, 8)), BOX)).toStrictEqual(open(point(0, 5), line(5, 5), line(5, 8), line(0, 6.5), line(0, 5)));
  });

  it('closes a subpath that starts inside the box and ends outside it with the line back to its start', () => {
    // The closing line from (15, 5) to (5, 5) crosses x = 10 at (10, 5), which is the projection of its first point, so only the line on to the start (5, 5) is added.
    expect(guardBandPath(open(point(5, 5), line(5, 8), line(15, 8), line(15, 5)), BOX)).toStrictEqual(
      open(point(5, 5), line(5, 8), line(10, 8), line(10, 5), line(5, 5)),
    );
  });

  it.each([
    { name: 'no width', box: { left: 5, top: 0, right: 5, bottom: 10 }, path: open(point(5, 2), line(5, 8)) },
    { name: 'no height', box: { left: 0, top: 5, right: 10, bottom: 5 }, path: open(point(2, 5), line(8, 5)) },
    { name: 'no extent', box: { left: 5, top: 5, right: 5, bottom: 5 }, path: open(point(5, 5), line(5, 5)) },
  ])('accepts a box of $name, which is ordered, and returns a path inside it as it is', ({ box, path }) => {
    expect(guardBandPath(path, box)).toBe(path);
  });
});
