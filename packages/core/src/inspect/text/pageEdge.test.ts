import type { Quad } from '../../content/clip.ts';
import type { PageBox } from './pageEdge.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { partInBox, reachesInto, somePoint } from './pageEdge.ts';

const BOX: PageBox = [0, 0, 10, 20];

const pointsOf = (polygon: ReturnType<typeof partInBox>, samples: number): Array<ReadonlyArray<number>> => {
  const points: Array<ReadonlyArray<number>> = [];
  somePoint(polygon, samples, (x, y) => {
    points.push([x, y]);
    return false;
  });
  return points;
};

describe('the part of a quad on the page', () => {
  it.each<[string, Quad, boolean]>([
    ['holds the page', [-50, -50, 50, -50, 50, 50, -50, 50], true],
    ['crosses a corner of it', [9, 19, 30, 19, 30, 30, 9, 30], true],
    ['touches its right edge', [10, 5, 30, 5, 30, 9, 10, 9], false],
    ['touches its top edge', [2, 20, 8, 20, 8, 30, 2, 30], false],
    ['is a line inside it', [5, 5, 5, 5, 5, 9, 5, 9], true],
    ['is a line along its left edge', [0, 5, 0, 5, 0, 9, 0, 9], false],
    ['is turned past a corner that its bounds hold', [9, 26, 16, 19, 20, 23, 13, 30], false],
    ['has a corner that is not a number', [Number.NaN, 0, Number.NaN, 0, Number.NaN, 5, Number.NaN, 5], false],
  ])('reaches into the page or not when the quad %s', (_, quad, expected) => {
    expect(reachesInto(quad, BOX)).toBe(expected);
  });

  it('spreads its points over the part alone, edges included', () => {
    expect(pointsOf(partInBox([-90, 10, 6, 10, 6, 90, -90, 90], BOX), 3)).toStrictEqual([
      [0, 10],
      [3, 10],
      [6, 10],
      [0, 15],
      [3, 15],
      [6, 15],
      [0, 20],
      [3, 20],
      [6, 20],
    ]);
  });

  it('spreads its points across a triangle by the width at each height', () => {
    expect(
      pointsOf(
        [
          [0, 0],
          [8, 0],
          [0, 8],
        ],
        3,
      ),
    ).toStrictEqual([
      [0, 0],
      [4, 0],
      [8, 0],
      [0, 4],
      [2, 4],
      [4, 4],
      [0, 8],
      [0, 8],
      [0, 8],
    ]);
  });

  it('stops at the first point that passes, and has none for an empty part', () => {
    const tested: Array<number> = [];
    const found = somePoint(partInBox([0, 0, 8, 0, 8, 8, 0, 8], BOX), 5, x => {
      tested.push(x);
      return x === 4;
    });
    expect([found, tested, somePoint([], 5, () => true)]).toStrictEqual([true, [0, 2, 4], false]);
  });

  describe('properties', () => {
    it('reaches into the page exactly when no side of either separates them', async () => {
      const whole = fc.integer({ min: -40, max: 40 });
      await fc.assert(
        fc.property(fc.tuple(whole, whole), fc.tuple(whole, whole), fc.tuple(whole, whole), ([x, y], [ax, ay], [bx, by]) => {
          const corners: ReadonlyArray<readonly [number, number]> = [
            [x, y],
            [x + ax, y + ay],
            [x + ax + bx, y + ay + by],
            [x + bx, y + by],
          ];
          const page: typeof corners = [
            [BOX[0], BOX[1]],
            [BOX[2], BOX[1]],
            [BOX[2], BOX[3]],
            [BOX[0], BOX[3]],
          ];
          // The separating axis theorem in whole numbers, over the normals of the sides that have a length.
          const normals: ReadonlyArray<readonly [number, number]> = [
            [1, 0],
            [0, 1],
            [-ay, ax],
            [-by, bx],
          ];
          const depths = normals.flatMap(([nx, ny]) => {
            if (nx === 0 && ny === 0) {
              return [];
            }
            const [own, other] = [corners.map(([px, py]) => px * nx + py * ny), page.map(([px, py]) => px * nx + py * ny)];
            return [Math.min(Math.max(...own) - Math.min(...other), Math.max(...other) - Math.min(...own))];
          });
          // A quad that touches the page without entering it is left out, since rounding decides where its sides cross the page's.
          fc.pre(!depths.includes(0));
          expect(reachesInto([x, y, x + ax, y + ay, x + ax + bx, y + ay + by, x + bx, y + by], BOX)).toBe(depths.every(depth => depth > 0));
        }),
      );
    });
  });
});
