import type { Bounds } from './path.ts';

import { describe, expect, it } from 'vitest';

import { bandPixels, intersectBounds, rectangle } from './path.ts';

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
