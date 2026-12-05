import type { Bounds, FillRule, FlatPath, Point } from './path.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { RenderMemory } from './renderMemory.ts';
import { scanCoverage } from './scan.ts';

const polygon = (start: Point, ...points: ReadonlyArray<Point>): FlatPath['subpaths'][number] => ({ start, points, closed: false });
const point = (x: number, y: number): Point => ({ x, y });
const rectangle = (l: number, t: number, r: number, b: number): FlatPath['subpaths'][number] => polygon(point(l, t), point(r, t), point(r, b), point(l, b));

const draw = (subpaths: FlatPath['subpaths'], band: Bounds, fillRule: FillRule = 'nonzero'): Array<number> => {
  const output = new Uint8Array((band.right - band.left) * (band.bottom - band.top)).fill(77);
  scanCoverage({ fillRule, subpaths }, band, output, new RenderMemory());
  return [...output];
};

it('integrates fractional edges into an offset band and clears unwritten pixels', () => {
  expect(draw([rectangle(10.25, 2, 12.5, 3.5)], { left: 10, top: 1, right: 13, bottom: 5 })).toStrictEqual([0, 0, 0, 191, 255, 128, 96, 128, 64, 0, 0, 0]);
});

it('includes winding from edges left of the band and integrates a diagonal across cells', () => {
  const triangle = polygon(point(-2, 0), point(2, 0), point(2, 2));
  expect(draw([triangle], { left: 0, top: 0, right: 3, bottom: 2 })).toStrictEqual([255, 255, 0, 64, 191, 0]);
});

it('distinguishes nonzero and even-odd for equally oriented nested contours', () => {
  const nested = [rectangle(0, 0, 3, 3), rectangle(1, 1, 2, 2)];
  const band = { left: 0, top: 0, right: 3, bottom: 3 };
  expect(draw(nested, band)).toStrictEqual([255, 255, 255, 255, 255, 255, 255, 255, 255]);
  expect(draw(nested, band, 'even-odd')).toStrictEqual([255, 255, 255, 255, 0, 255, 255, 255, 255]);
});

it('distinguishes the fill rules where a self-intersecting contour winds twice', () => {
  const contour = polygon(point(0, 0), point(3, 0), point(3, 3), point(0, 3), point(0, 0), point(1, 1), point(4, 1), point(4, 4), point(1, 4), point(1, 1));
  const band = { left: 0, top: 0, right: 4, bottom: 4 };
  expect(draw([contour], band)).toStrictEqual([255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255]);
  expect(draw([contour], band, 'even-odd')).toStrictEqual([255, 255, 255, 0, 255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 255, 255]);
});

it('fills a crossing with opposite winding on the two sides', () => {
  const contour = polygon(point(0, 0), point(2, 2), point(0, 2), point(2, 0));
  const band = { left: 0, top: 0, right: 2, bottom: 2 };
  expect(draw([contour], band)).toStrictEqual([128, 128, 128, 128]);
  expect(draw([contour], band, 'even-odd')).toStrictEqual([128, 128, 128, 128]);
});

it('gives zero area to coincident and horizontal geometry', () => {
  expect(draw([polygon(point(1, 0), point(1, 0), point(2, 0))], { left: 0, top: 0, right: 3, bottom: 1 })).toStrictEqual([0, 0, 0]);
});

const convex = fc
  .tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 8 }))
  .map(([w, h, x, y]) => {
    const a = point(x / 8, y / 8);
    const b = point(a.x + w / 4, a.y + h / 16);
    const c = point(b.x + w / 16, b.y + h / 4);
    const d = point(a.x + w / 16, a.y + h / 4);
    return { a, b, c, d };
  });

describe('properties', () => {
  const band = { left: 0, top: 0, right: 6, bottom: 6 };

  it('preserves convex polygon area to within half a coverage level per pixel plus fixed-point rounding', () => {
    fc.assert(
      fc.property(convex, ({ a, b, c, d }) => {
        const twiceArea = a.x * b.y - a.y * b.x + b.x * c.y - b.y * c.x + c.x * d.y - c.y * d.x + d.x * a.y - d.y * a.x;
        const coverage = draw([polygon(a, b, c, d)], band).reduce((sum, value) => sum + value, 0) / 255;
        const bound = 36 * (0.5 / 255 + 4 / 4_294_967_296);
        expect(Math.max(0, Math.abs(coverage - twiceArea / 2) - bound)).toBe(0);
      }),
    );
  });

  it('gives a contour and its reversal identical even-odd coverage', () => {
    fc.assert(
      fc.property(convex, ({ a, b, c, d }) => {
        const inner = rectangle(0.875, 0.375, 3.125, 2.625);
        expect(draw([polygon(a, b, c, d), inner], band, 'even-odd')).toStrictEqual(
          draw([polygon(a, d, c, b), rectangle(3.125, 0.375, 0.875, 2.625)], band, 'even-odd'),
        );
      }),
    );
  });

  it('gives a split band the same bytes as one band', () => {
    fc.assert(
      fc.property(convex, fc.integer({ min: 1, max: 5 }), ({ a, b, c, d }, split) => {
        const shape = [polygon(a, b, c, d)];
        expect([...draw(shape, { ...band, bottom: split }), ...draw(shape, { ...band, top: split })]).toStrictEqual(draw(shape, band));
      }),
    );
  });
});
