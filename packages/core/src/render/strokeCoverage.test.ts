import type { Bounds, FlatPath, Point } from './path.ts';
import type { StrokeStyle } from './stroke.ts';

import { expect, it } from 'vitest';

import { compositeBand } from './composite.ts';
import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';
import { strokePath } from './stroke.ts';

const p = (x: number, y: number): Point => ({ x, y });
const line = (start: Point, ...points: ReadonlyArray<Point>): FlatPath => ({ fillRule: 'nonzero', subpaths: [{ start, points, closed: false }] });
const corner = line(p(-1.25, 0.375), p(0.375, 0.375), p(-0.625, 1.125));
const bounds = (left: number, top: number, right: number, bottom: number): Bounds => ({ left, top, right, bottom });

const tightArc = (): FlatPath => {
  let x = 8;
  let y = 0;
  const points = Array.from({ length: 24 }, () => {
    [x, y] = [(x * 255) / 257 - (y * 32) / 257, (x * 32) / 257 + (y * 255) / 257];
    return p(x + 0.375, y + 0.625);
  });
  return line(p(8.375, 0.625), ...points);
};

const draw = (shape: FlatPath, style: StrokeStyle, band: Bounds): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  const stroke = strokePath(shape, style);
  scanCoverage(stroke, band, bytes, new RenderMemory(), stroke.coverageMode);
  return bytes;
};

const distances = (bytes: Uint8Array, reference: ReadonlyArray<number>): Array<number> => {
  expect(bytes).toHaveLength(reference.length);
  return reference.map((level, i) => Math.abs((bytes[i] ?? 0) - level));
};

it('fills the union of overlapping stroke pieces on the edge of a tight arc', () => {
  const bytes = draw(tightArc(), { width: 20, join: 'bevel' }, bounds(-5, -2, 7, 1));
  // Reference areas from the union of the segment rectangles and bevel triangles.
  const reference = [
    [0, 0, 0, 0, 56, 105, 32, 0, 0, 0, 0, 0],
    [0, 0, 0, 82, 254, 255, 240, 32, 0, 0, 0, 0],
    [0, 18, 71, 202, 255, 255, 255, 211, 173, 157, 141, 126],
  ];
  expect(Math.max(...distances(bytes, reference.flat()))).toBeLessThanOrEqual(2);
});

it('fills the union of a sharp corner at fractional coordinates', () => {
  const bytes = draw(corner, { width: 6, join: 'bevel' }, bounds(-5, -2, 4, 2));
  const reference = [0, 0, 40, 223, 255, 191, 0, 0, 0, 0, 0, 8, 207, 255, 252, 24, 0, 0, 0, 0, 0, 72, 255, 255, 106, 0, 0, 0, 0, 0, 64, 255, 255, 191, 0, 0];
  expect(Math.max(...distances(bytes, reference))).toBeLessThanOrEqual(2);
});

it('keeps exact coverage for a corner whose inner trims fit the segments', () => {
  const shape = line(p(0.125, 1.25), p(3.375, 1.25), p(3.375, 4.5));
  const style = { width: 2, join: 'bevel' } as const;
  expect(strokePath(shape, style).coverageMode).toBe('accumulate');
  expect([...draw(shape, style, bounds(-1, 0, 5, 5))]).toStrictEqual([
    0, 167, 191, 191, 141, 2, 0, 223, 255, 255, 255, 88, 0, 56, 64, 183, 255, 96, 0, 0, 0, 159, 255, 96, 0, 0, 0, 80, 128, 48,
  ]);
});

it('wounds round wedges in both turn directions and fills both caps without holes', () => {
  const style = { width: 6, join: 'round', cap: 'round' } as const;
  const bytes = draw(corner, style, bounds(-5, -2, 4, 4));
  const reflected = draw(line(p(1.25, 0.375), p(-0.375, 0.375), p(0.625, 1.125)), style, bounds(-4, -2, 5, 4));
  const reference = [
    [0, 143, 255, 255, 255, 255, 255, 175, 0],
    [28, 253, 255, 255, 255, 255, 255, 255, 58],
    [59, 255, 255, 255, 255, 255, 255, 255, 91],
    [15, 243, 255, 255, 255, 255, 255, 253, 37],
    [0, 94, 255, 255, 255, 255, 254, 117, 0],
    [0, 0, 111, 242, 255, 225, 73, 0, 0],
  ];
  expect(Math.max(...distances(bytes, reference.flat()))).toBeLessThanOrEqual(4);
  expect(
    Math.max(
      ...distances(
        reflected,
        reference.flatMap(row => row.toReversed()),
      ),
    ),
  ).toBeLessThanOrEqual(4);
  expect(Array.from(bytes.slice(20, 26))).toStrictEqual([255, 255, 255, 255, 255, 255]);
});

it('fills the round join of a stroke that doubles back', () => {
  const shape = line(p(-1.25, 0.375), p(0.375, 0.375), p(-0.625, 0.375));
  expect([...draw(shape, { width: 6, join: 'round' }, bounds(0, 0, 4, 1))]).toStrictEqual([255, 255, 255, 89]);
});

it('pins the RGBA bytes of a tight arc and a sharp corner with round caps', async () => {
  const scenes = [
    draw(tightArc(), { width: 20, join: 'bevel' }, bounds(-19, -10, 20, 20)),
    draw(corner, { width: 6, join: 'round', cap: 'round' }, bounds(-5, -3, 4, 5)),
  ];
  const hashes = await Promise.all(
    scenes.map(async coverage => {
      const rgba = new Uint8ClampedArray(coverage.length * 4);
      const box = { left: 0, top: 0, right: coverage.length, bottom: 1 };
      compositeBand({ rgba, box }, box, coverage, [47, 111, 211, 255]);
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', rgba));
      return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }),
  );
  expect(hashes).toStrictEqual([
    '24f5f5251ccd9b5da059258a2c1253680cd832a7ccdb2d459475301e93a4bb9c',
    'e2ba4ecf1a7ee75fe562bf1b49d15b48a85cc53a1a90849e35243bba84be32fa',
  ]);
});

it.each([0, 4.75])('uses a miter exactly at its limit with a segment starting at %s', start => {
  const shape = line(p(start, 2), p(5, 2), p(2, 4));
  const band = bounds(6, 0, 10, 3);
  // The normalized tip for the (−3, 2) direction has a squared length of exactly one at this limit.
  const limit = 3.450844376844019;
  expect(Array.from(draw(shape, { width: 2, miterLimit: limit }, band))).toStrictEqual([0, 0, 0, 0, 252, 136, 8, 0, 55, 0, 0, 0]);
  expect(Array.from(draw(shape, { width: 2, miterLimit: limit - 2 * Number.EPSILON }, band))).toStrictEqual(Array.from({ length: 12 }, () => 0));
});

it('uses the same closed piece outline for square and butt caps', () => {
  const shape: FlatPath = { fillRule: 'nonzero', subpaths: [{ start: p(0.375, 0.25), points: [p(2.375, 0.25), p(2.375, 2.25)], closed: true }] };
  const band = bounds(-2, -2, 5, 5);
  const style = { width: 3, join: 'bevel' } as const;
  expect(draw(shape, { ...style, cap: 'square' }, band)).toStrictEqual(draw(shape, { ...style, cap: 'butt' }, band));
});

it('retains a finite miter on a near reversal within a large miter limit', () => {
  const shape = line(p(-1, 0), p(0, 0), p(-1, 1 / 134_217_728));
  const style = { width: 2, miterLimit: 268_435_457 };
  expect(Array.from(draw(shape, style, bounds(1, -1, 4, 1)))).toStrictEqual([255, 255, 255, 255, 255, 255]);
});

it('keeps the round wedge filled where it overlaps a later segment', () => {
  const shape = line(p(-1.25, 0.375), p(0.375, 0.375), p(-0.625, -0.375), p(-2.625, 4.375));
  const bytes = draw(shape, { width: 6, join: 'round', cap: 'round' }, bounds(-5, -2, 8, -1));
  const reference = [0, 144, 255, 255, 255, 255, 255, 175, 0, 0, 0, 0, 0];
  expect(Math.max(...distances(bytes, reference))).toBeLessThanOrEqual(4);
  expect(Array.from(bytes.slice(2, 7))).toStrictEqual([255, 255, 255, 255, 255]);
});

it('preserves the miter extension when a nearly straight turn rounds its cosine to one', () => {
  const shape = line(p(-300_000_000, 0), p(0, 0), p(134_217_728, 1));
  const { subpaths } = strokePath(shape, { width: 536_870_912 });
  expect(subpaths).toStrictEqual([
    {
      start: p(-300_000_000, -268_435_456),
      points: [p(1, -268_435_456), p(134_217_730, -268_435_455), p(134_217_726, 268_435_457), p(-1, 268_435_456), p(-300_000_000, 268_435_456)],
      closed: true,
    },
  ]);
});

it('fills the union of overlapping dashed round caps', () => {
  const shape = line(p(0.375, 0.375), p(4.375, 0.375));
  const bytes = draw(shape, { width: 2, cap: 'round', dash: [1, 0.5] }, bounds(-1, -1, 6, 0));
  expect(Array.from(bytes)).toStrictEqual([49, 157, 158, 159, 158, 148, 18]);
});

it('keeps the adjacent rectangle where it extends past a short butt cap', () => {
  const a = p(-0.375, 0.625);
  const b = p(0.375, 0.625);
  const c = p(1.175, 1.225);
  const band = bounds(-3, 1, 4, 3);
  const style = { width: 4, join: 'bevel' } as const;
  const reference = [0, 0, 109, 227, 20, 0, 0, 0, 0, 108, 71, 0, 0, 0];
  expect(Math.max(...distances(draw(line(a, b, c), style, band), reference))).toBeLessThanOrEqual(2);
  expect(Math.max(...distances(draw(line(c, b, a), style, band), reference))).toBeLessThanOrEqual(2);
});

const along = (point: Point, direction: Point, distance: number): Point => p(point.x - direction.y * distance, point.y + direction.x * distance);

const positive = (piece: ReadonlyArray<Point>): ReadonlyArray<Point> => {
  let twiceArea = 0;
  for (const [i, a] of piece.entries()) {
    const b = piece[i + 1] ?? piece[0] ?? a;
    twiceArea += a.x * b.y - a.y * b.x;
  }
  return twiceArea > 0 ? piece : piece.toReversed();
};

// The reference is the stroke as the union of convex pieces: a rectangle per segment for butt caps and a bevel triangle on the outside of each join (ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4).
// Both scans apply the rule per sub-scanline at the same boundaries, so two levels bound their difference.
const bevelUnion = (points: ReadonlyArray<Point>, radius: number, closed: boolean): FlatPath => {
  const directions = points.map((from, i) => {
    const to = points[i + 1] ?? points[0] ?? from;
    const length = Math.sqrt((to.x - from.x) * (to.x - from.x) + (to.y - from.y) * (to.y - from.y));
    return p((to.x - from.x) / length, (to.y - from.y) / length);
  });
  const pieces: Array<ReadonlyArray<Point>> = [];
  const segments = closed ? points.length : points.length - 1;
  for (let i = 0; i < segments; i++) {
    const from = points[i] ?? p(0, 0);
    const to = points[i + 1] ?? points[0] ?? from;
    const d = directions[i] ?? p(1, 0);
    pieces.push([along(from, d, radius), along(to, d, radius), along(to, d, -radius), along(from, d, -radius)]);
  }
  for (let i = closed ? 0 : 1; i < (closed ? points.length : points.length - 1); i++) {
    const before = directions[(i + points.length - 1) % points.length] ?? p(1, 0);
    const after = directions[i] ?? p(1, 0);
    const vertex = points[i] ?? p(0, 0);
    const outside = before.x * after.y - before.y * after.x > 0 ? -radius : radius;
    pieces.push([vertex, along(vertex, before, outside), along(vertex, after, outside)]);
  }
  return {
    fillRule: 'nonzero',
    subpaths: pieces.map(positive).map(([start = p(0, 0), ...rest]) => ({ start, points: rest, closed: false })),
  };
};

const union = (shape: FlatPath, band: Bounds): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array((band.right - band.left) * (band.bottom - band.top));
  scanCoverage(shape, band, bytes, new RenderMemory(), 'overlapping');
  return bytes;
};

const openPath = (...points: ReadonlyArray<Point>): FlatPath => line(points[0] ?? p(0, 0), ...points.slice(1));
const closedPath = (...points: ReadonlyArray<Point>): FlatPath => ({
  fillRule: 'nonzero',
  subpaths: [{ start: points[0] ?? p(0, 0), points: points.slice(1), closed: true }],
});

it.each([
  { name: 'an open outline of three segments that crosses itself', points: [p(1.3, 2.4), p(9.2, 2.4), p(5.6, 6.7), p(5.6, 0.3)], closed: false },
  { name: 'a closed outline that crosses itself', points: [p(1.2, 1.3), p(8.7, 6.1), p(8.7, 1.3), p(1.2, 6.1)], closed: true },
])('fills the union of the pieces of $name', ({ points, closed }) => {
  const band = bounds(-1, -1, 11, 8);
  const shape = closed ? closedPath(...points) : openPath(...points);
  const errors = distances(draw(shape, { width: 1.3, join: 'bevel' }, band), [...union(bevelUnion(points, 0.65, closed), band)]);
  expect(Math.max(...errors)).toBeLessThanOrEqual(2);
});

it('fills the union of two crossing subpaths', () => {
  const band = bounds(0, -1, 10, 8);
  const shape: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [
      { start: p(1.3, 3.1), points: [p(8.6, 3.1)], closed: false },
      { start: p(4.7, 0.4), points: [p(4.7, 6.8)], closed: false },
    ],
  };
  const reference: FlatPath = {
    fillRule: 'nonzero',
    subpaths: [...bevelUnion([p(1.3, 3.1), p(8.6, 3.1)], 0.75, false).subpaths, ...bevelUnion([p(4.7, 0.4), p(4.7, 6.8)], 0.75, false).subpaths],
  };
  expect(Math.max(...distances(draw(shape, { width: 1.5 }, band), [...union(reference, band)]))).toBeLessThanOrEqual(2);
});

it('keeps the neighbouring rectangle where it extends past the butt cap at one end only', () => {
  const a = p(-0.375, 0.625);
  const b = p(0.375, 0.625);
  const c = p(2.775, 2.425);
  const band = bounds(-3, -2, 5, 5);
  const style = { width: 4, join: 'bevel' } as const;
  const forward = distances(draw(openPath(a, b, c), style, band), [...union(bevelUnion([a, b, c], 2, false), band)]);
  const backward = distances(draw(openPath(c, b, a), style, band), [...union(bevelUnion([c, b, a], 2, false), band)]);
  expect(Math.max(...forward, ...backward)).toBeLessThanOrEqual(2);
});
