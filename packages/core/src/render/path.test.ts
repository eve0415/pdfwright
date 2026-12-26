import type { Bounds, FlatPath } from './path.ts';

import { describe, expect, it } from 'vitest';

import { compositeBand } from './composite.ts';
import { DashPattern } from './dash.ts';
import { GeometryError, bandPixels, checkPoint, intersectBounds, rectangle } from './path.ts';
import { RenderMemory } from './renderMemory.ts';
import { strokePath } from './stroke.ts';

const line = (from: number, to: number): FlatPath => ({
  subpaths: [{ start: { x: from, y: 0 }, points: [{ x: to, y: 0 }], closed: false }],
  fillRule: 'nonzero',
});

describe('GeometryError', () => {
  it.each([
    [
      'a device coordinate that is not finite',
      () => {
        checkPoint({ x: Number.NaN, y: 0 });
      },
    ],
    ['a dash length that is not finite', () => new DashPattern([Number.POSITIVE_INFINITY], 0)],
    ['a dash pattern whose period is not finite', () => new DashPattern([1e308, 1e308], 0)],
    ['a negative line width', () => strokePath(line(0, 1), { width: -1 })],
    ['a miter limit below 1', () => strokePath(line(0, 1), { width: 1, miterLimit: 0.5 })],
    // −1.5e308 to 1.5e308 is a span past the largest double.
    ['a stroke segment whose length is not finite', () => strokePath(line(-1.5e308, 1.5e308), { width: 1 })],
  ])('is what a geometry module throws for %s', (_name, run) => {
    expect(run).toThrow(GeometryError);
  });

  it.each([
    [
      'a release of more render bytes than are reserved',
      () => {
        new RenderMemory().release(1);
      },
    ],
    ['a band whose bounds are not integers', () => bandPixels({ left: 0.5, top: 0, right: 1, bottom: 1 })],
    [
      'a coverage that does not match its band',
      () => {
        const box = { left: 0, top: 0, right: 2, bottom: 2 };
        compositeBand({ rgba: new Uint8ClampedArray(16), box }, box, new Uint8Array(3), [0, 0, 0, 255]);
      },
    ],
  ])('is not what a module throws for its own state, %s, which is a plain RangeError', (_name, run) => {
    expect(run).toThrow(RangeError);
    expect(run).not.toThrow(GeometryError);
  });
});

describe('intersectBounds', () => {
  const page = { left: 0, top: 0, right: 10, bottom: 6 };

  it('gives the box two boxes share', () => {
    expect(intersectBounds(page, { left: 3, top: -2, right: 12, bottom: 5 })).toStrictEqual({ left: 3, top: 0, right: 10, bottom: 5 });
  });

  it.each([
    ['past the right and the bottom, beyond 2^53', { left: 1e18, top: 1e18, right: 2e18, bottom: 2e18 }, { left: 10, top: 6, right: 10, bottom: 6 }],
    ['past the left and the top, beyond 2^53', { left: -2e18, top: -2e18, right: -1e18, bottom: -1e18 }, { left: 0, top: 0, right: 0, bottom: 0 }],
    ['past the right alone', { left: 12, top: 1, right: 14, bottom: 4 }, { left: 10, top: 1, right: 10, bottom: 4 }],
  ])('gives an empty box inside the first for one that lies %s', (_case, far, expected) => {
    const shared = intersectBounds(page, far);
    expect(shared).toStrictEqual(expected);
    expect(bandPixels(shared)).toBe(0);
  });
});

// The rectangle `rectangle` reads from one closed subpath from the origin through `points`.
const read = (points: ReadonlyArray<readonly [x: number, y: number]>): Bounds | undefined =>
  rectangle({ fillRule: 'nonzero', subpaths: [{ start: { x: 0, y: 0 }, points: points.map(([x, y]) => ({ x, y })), closed: true }] });

// A closed rectangle ends where it starts: a fourth corner elsewhere, or a fifth point, makes it another shape.
describe('rectangle', () => {
  it('reads three corners, or a fourth point back at the start, and no other fourth or fifth point', () => {
    const corners = [
      [2, 0],
      [2, 2],
      [0, 2],
    ] as const;
    const box = { left: 0, top: 0, right: 2, bottom: 2 };
    expect([read(corners), read([...corners, [0, 0]]), read([...corners, [1, 1]]), read([...corners, [0, 0], [2.5, 1]])]).toStrictEqual([
      box,
      box,
      undefined,
      undefined,
    ]);
  });
});
