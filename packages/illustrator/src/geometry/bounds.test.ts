import type { IllustratorDocument, Paint, PathGeometry, PathItem, Stroke, Subpath } from '../model/illustratorDocument.ts';

import { mm, pdfDate } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { artBounds } from '../model/artBounds.ts';
import { writeNative } from '../native/writeNative.ts';
import { MATRIX_PLACEMENTS, cornerRaster } from '../testing/matrixRasters.ts';

import { integerBounds, pathBounds } from './bounds.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0, offset: 'Z' });
const rectangle: PathGeometry = {
  subpaths: [
    {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [10, 0] },
        { kind: 'line', to: [10, 10] },
        { kind: 'line', to: [0, 10] },
      ],
    },
  ],
};

const black: Paint = { kind: 'process', cmyk: [0, 0, 0, 1] };
// An open triangle that the writer closes with a line back to (10, 10); every join is 45° or 90°, well inside the miter limit.
const triangle: ReadonlyArray<Subpath> = [
  {
    start: [10, 10],
    segments: [
      { kind: 'line', to: [60, 60] },
      { kind: 'line', to: [110, 10] },
    ],
  },
];
const strokedDocument = (subpaths: ReadonlyArray<Subpath>, width: number): IllustratorDocument => ({
  artboards: [{ width: 120, height: 100 }],
  lastModified: date,
  layers: [{ name: 'Stroked', items: [{ kind: 'path', geometry: { subpaths }, stroke: { paint: black, width } }] }],
});

const filledSquare = (left: number): PathItem => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [left, left],
        segments: [
          { kind: 'line', to: [left + 10, left] },
          { kind: 'line', to: [left + 10, left + 10] },
          { kind: 'line', to: [left, left + 10] },
        ],
      },
    ],
  },
  fill: { paint: black },
});

// A quadratic coordinate (1 − t)² p0 + 2 (1 − t) t q + t² p2 is extreme at t = (p0 − q) / (p0 − 2q + p2).
const quadraticRange = (p0: number, q: number, p2: number): readonly [number, number] => {
  const t = (p0 - q) / (p0 - 2 * q + p2);
  const ends = [p0, p2];
  const values = t > 0 && t < 1 ? [...ends, (1 - t) ** 2 * p0 + 2 * (1 - t) * t * q + t ** 2 * p2] : ends;
  return [Math.min(...values), Math.max(...values)];
};

const cubicAt = ([p0, p1, p2, p3]: readonly [number, number, number, number], t: number): number =>
  (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3;

// Golden-section search for the largest value of f on [low, high], with the interval's ends as candidates too.
const refinedMaximum = (f: (t: number) => number, low: number, high: number): number => {
  const ratio = (Math.sqrt(5) - 1) / 2;
  let [a, b] = [low, high];
  for (let step = 0; step < 100; step++) {
    const left = b - ratio * (b - a);
    const right = a + ratio * (b - a);
    if (f(left) < f(right)) {
      a = left;
    } else {
      b = right;
    }
  }
  return Math.max(f(low), f(high), f((a + b) / 2));
};

// The range of one cubic coordinate found without its derivative: the extremes of 1001 samples, each refined between its neighbouring samples.
const sampledRange = (coordinates: readonly [number, number, number, number]): readonly [number, number] => {
  const steps = 1000;
  const samples = Array.from({ length: steps + 1 }, (_, index) => cubicAt(coordinates, index / steps));
  const around = (index: number, sign: number): number =>
    sign * refinedMaximum(t => sign * cubicAt(coordinates, t), Math.max(0, (index - 1) / steps), Math.min(1, (index + 1) / steps));
  return [around(samples.indexOf(Math.min(...samples)), -1), around(samples.indexOf(Math.max(...samples)), 1)];
};

// The triangle above, closed, stroked 10 wide: its apex joins at 90°, a miter ratio of √2, and its base corners at 45°, a ratio of 1 / sin 22.5° ≈ 2.61 (ISO 32000-1:2008, 8.4.3.5).
// A mitered apex reaches 60 + 5√2 and a mitered base corner x = 5 − 5√2 on the left and 115 + 5√2 on the right; every other join stays within 5 of the path, and so does a cap that is not projecting.
// A projecting cap, which a closed path has only at the ends of dashes, reaches 5√2 from the path at its corners (8.4.3.3).
const styledBounds = (style: Partial<Stroke>): readonly [number, number, number, number] => {
  const bounds = artBounds({
    artboards: [{ width: 120, height: 100 }],
    lastModified: date,
    layers: [{ name: 'Styled', items: [{ kind: 'path', geometry: { subpaths: triangle }, stroke: { paint: black, width: 10, ...style } }] }],
  });
  return [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY];
};
const openBounds = (subpaths: ReadonlyArray<Subpath>, style: Partial<Stroke>): readonly [number, number, number, number] => {
  const bounds = artBounds({
    artboards: [{ width: 120, height: 100 }],
    lastModified: date,
    layers: [
      {
        name: 'Open',
        items: [
          { kind: 'path', geometry: { subpaths: subpaths.map(subpath => ({ ...subpath, closed: false })) }, stroke: { paint: black, width: 10, ...style } },
        ],
      },
    ],
  });
  return [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY];
};

describe('native art bounds', () => {
  it('includes the miter tip of a stroked triangle', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 120, height: 100 }],
      lastModified: date,
      layers: [
        {
          name: 'Triangle',
          items: [
            {
              kind: 'path',
              geometry: {
                subpaths: [
                  {
                    start: [10, 10],
                    segments: [
                      { kind: 'line', to: [60, 60] },
                      { kind: 'line', to: [110, 10] },
                    ],
                  },
                ],
              },
              stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 10 },
            },
          ],
        },
      ],
    };
    expect(artBounds(document).maxY).toBeCloseTo(60 + 5 * Math.SQRT2);
    expect(integerBounds(artBounds(document))).toStrictEqual([-3, 5, 123, 68]);
    expect(new TextDecoder().decode(writeNative(document).bytes)).toContain('%%BoundingBox: -3 5 123 68');
  });

  it('bevels a miter above the default limit of 10', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 120, height: 100 }],
      lastModified: date,
      layers: [
        {
          name: 'Sharp',
          items: [
            {
              kind: 'path',
              geometry: {
                subpaths: [
                  {
                    start: [10, 10],
                    segments: [
                      { kind: 'line', to: [60, 60] },
                      { kind: 'line', to: [12, 10] },
                    ],
                  },
                ],
              },
              stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 10 },
            },
          ],
        },
      ],
    };
    expect(artBounds(document).maxY).toBe(65);
  });

  const root2 = Math.sqrt(2);
  const mitered = [5 - 5 * root2, 5, 115 + 5 * root2, 60 + 5 * root2] as const;
  const within = [5, 5, 115, 65] as const;
  it.each([
    { case: 'miter joins at the default limit', style: {}, expected: mitered },
    { case: 'round joins', style: { join: 'round' }, expected: within },
    { case: 'bevel joins', style: { join: 'bevel' }, expected: within },
    { case: 'a miter limit of 2, which bevels the base and miters the apex', style: { miterLimit: 2 }, expected: [5, 5, 115, 60 + 5 * root2] },
    // ISO 32000-1:2008, 8.4.3.5 bevels a join only when its ratio exceeds the limit, so a limit equal to the apex ratio 1 / sin 45° still miters it.
    { case: 'a miter limit equal to the apex ratio', style: { miterLimit: 1 / Math.SQRT1_2 }, expected: [5, 5, 115, 60 + 5 * root2] },
    { case: 'a miter limit just above the apex ratio √2', style: { miterLimit: Math.SQRT2 + 1e-9 }, expected: [5, 5, 115, 60 + 5 * root2] },
    { case: 'a miter limit just below the apex ratio √2', style: { miterLimit: Math.SQRT2 - 1e-9 }, expected: within },
    { case: 'a miter limit of 1', style: { miterLimit: 1 }, expected: within },
    { case: 'round caps on a dash', style: { cap: 'round', join: 'round', dash: { array: [3, 3], phase: 0 } }, expected: within },
    { case: 'butt caps on a dash', style: { cap: 'butt', join: 'round', dash: { array: [3, 3], phase: 0 } }, expected: within },
    { case: 'projecting caps without a dash', style: { cap: 'projecting', join: 'round' }, expected: within },
    { case: 'projecting caps on an empty dash', style: { cap: 'projecting', join: 'round', dash: { array: [], phase: 2 } }, expected: within },
    {
      case: 'projecting caps on a dash',
      style: { cap: 'projecting', join: 'round', dash: { array: [3, 3], phase: 0 } },
      expected: [10 - 5 * root2, 10 - 5 * root2, 110 + 5 * root2, 60 + 5 * root2],
    },
    {
      case: 'projecting caps on a dash with miter joins',
      style: { cap: 'projecting', dash: { array: [3, 3], phase: 0 } },
      expected: [5 - 5 * root2, 10 - 5 * root2, 115 + 5 * root2, 60 + 5 * root2],
    },
  ] as const satisfies Array<{ case: string; style: Partial<Stroke>; expected: readonly [number, number, number, number] }>)(
    'bounds a closed stroke with $case',
    ({ style, expected }) => {
      const actual = styledBounds(style);
      for (const [index, value] of expected.entries()) {
        expect(actual[index]).toBeCloseTo(value, 9);
      }
    },
  );

  // The triangle above left open: its apex still joins, but its base corners are its ends, which take caps rather than joins (ISO 32000-1:2008, 8.5.3.2).
  // A projecting cap reaches 5 beyond each end along the 45° direction the path leaves (10, 10) and enters (110, 10), so its outer corners lie at (10 − 5√2, 10) and (10, 10 − 5√2) on the left, mirrored on the right (8.4.3.3), beyond the 5 that every other point of the stroke reaches.
  // A curve leaves its start toward its first control point and enters its end from its second, so the curve below takes its start cap along 45° and its end cap straight down; its chord would point both caps along x instead. Its height is 20 + 30t − 30t³, highest at t = 1/√3, where it is 20 + 20/√3, 5 below the top of its bounds.
  // A zero-length segment has no direction, so a cap takes the direction of the nearest segment that has one; the triangle above with a zero-length segment at each end takes the same caps as without them.
  // A subpath whose points all coincide has no direction at its ends, so its projecting caps add nothing beyond half the width.
  it.each([
    { case: 'butt caps and miter joins, which miter only the apex', subpaths: triangle, style: {}, expected: [5, 5, 115, 60 + 5 * root2] },
    { case: 'round caps', subpaths: triangle, style: { cap: 'round' }, expected: [5, 5, 115, 60 + 5 * root2] },
    { case: 'projecting caps', subpaths: triangle, style: { cap: 'projecting' }, expected: [10 - 5 * root2, 10 - 5 * root2, 110 + 5 * root2, 60 + 5 * root2] },
    {
      case: 'projecting caps and round joins',
      subpaths: triangle,
      style: { cap: 'projecting', join: 'round' },
      expected: [10 - 5 * root2, 10 - 5 * root2, 110 + 5 * root2, 65],
    },
    {
      case: 'projecting caps at curved ends',
      subpaths: [{ start: [20, 20], segments: [{ kind: 'curve', control1: [30, 30], control2: [60, 40], to: [60, 20] }] }],
      style: { cap: 'projecting' },
      expected: [20 - 5 * root2, 20 - 5 * root2, 65, 25 + 20 / Math.sqrt(3)],
    },
    {
      case: 'projecting caps past zero-length end segments',
      subpaths: [
        {
          start: [10, 10],
          segments: [
            { kind: 'line', to: [10, 10] },
            { kind: 'line', to: [60, 60] },
            { kind: 'line', to: [110, 10] },
            { kind: 'line', to: [110, 10] },
          ],
        },
      ],
      style: { cap: 'projecting' },
      expected: [10 - 5 * root2, 10 - 5 * root2, 110 + 5 * root2, 60 + 5 * root2],
    },
    {
      case: 'projecting caps on a degenerate subpath',
      subpaths: [{ start: [50, 50], segments: [{ kind: 'line', to: [50, 50] }] }],
      style: { cap: 'projecting' },
      expected: [45, 45, 55, 55],
    },
  ] as const satisfies Array<{ case: string; subpaths: ReadonlyArray<Subpath>; style: Partial<Stroke>; expected: readonly [number, number, number, number] }>)(
    'bounds an open stroke with $case',
    ({ subpaths, style, expected }) => {
      const actual = openBounds(subpaths, style);
      for (const [index, value] of expected.entries()) {
        expect(actual[index]).toBeCloseTo(value, 9);
      }
    },
  );

  it('uses a curve end tangent at a miter join', () => {
    // The curve arrives at (60, 60) travelling straight up, from its second control point (60, 40), while its chord from (10, 10) runs at 45°.
    // With the 45° line leaving downward, the outer stroke edges x = 55 and (x − 60 + y − 60) / √2 = 5 meet at the miter tip (55, 65 + 5√2); the chord's direction would put the tip at (60, 60 + 5√2) instead.
    const document = strokedDocument(
      [
        {
          start: [10, 10],
          segments: [
            { kind: 'curve', control1: [25, 25], control2: [60, 40], to: [60, 60] },
            { kind: 'line', to: [110, 10] },
          ],
        },
      ],
      10,
    );
    const bounds = artBounds(document);
    expect(bounds.maxY).toBeCloseTo(65 + 5 * Math.SQRT2, 9);
    // The joins at (10, 10) and (110, 10) put their tips 5 + 5√2 beyond the ends of the base, and the base's stroke edge is at y = 5.
    expect(bounds.minX).toBeCloseTo(5 - 5 * Math.SQRT2, 9);
    expect(bounds.maxX).toBeCloseTo(115 + 5 * Math.SQRT2, 9);
    expect(bounds.minY).toBeCloseTo(5, 9);
  });

  it('unions the children of nested groups', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [{ name: 'Grouped', items: [{ kind: 'group', items: [filledSquare(0), { kind: 'group', items: [filledSquare(50)] }] }] }],
    };
    expect(artBounds(document)).toStrictEqual({ minX: 0, minY: 0, maxX: 60, maxY: 60 });
  });

  it('falls back to the artboard when the only layer is hidden', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 50 }],
      lastModified: date,
      layers: [{ name: 'Hidden', visible: false, items: [{ kind: 'path', geometry: rectangle, fill: { paint: black } }] }],
    };
    expect(artBounds(document)).toStrictEqual({ minX: 0, minY: 0, maxX: 100, maxY: 50 });
  });

  it('gives a zero-width stroke the bounds of its path', () => {
    expect(artBounds(strokedDocument(triangle, 0))).toStrictEqual({ minX: 10, minY: 10, maxX: 110, maxY: 60 });
  });

  // ISO 32000-1:2008, 8.4.3.5: a miter join is bevelled when the miter length divided by the line width, 1 / sin(φ / 2) for a join angle φ, exceeds the miter limit of 10.
  // A line along y = 50 arrives at (100, 50) and leaves at angle φ back towards the start; an unbevelled tip lies at (100 + 5 cot(φ / 2), 45).
  // Just below the limit the tip lies near 100 + 5√99 ≈ 149.7, about 45 points beyond the bevel's 105, so a ratio within 1e-6 of 10 still separates the two.
  it.each([
    { join: 'miters', ratio: 10 - 1e-6, maxX: 100 + 5 * Math.sqrt((10 - 1e-6) ** 2 - 1) },
    { join: 'bevels', ratio: 10 + 1e-6, maxX: 105 },
  ])('$join a join whose miter ratio is $ratio', ({ ratio, maxX }) => {
    const angle = 2 * Math.asin(1 / ratio);
    const document = strokedDocument(
      [
        {
          start: [0, 50],
          segments: [
            { kind: 'line', to: [100, 50] },
            { kind: 'line', to: [100 - 100 * Math.cos(angle), 50 + 100 * Math.sin(angle)] },
          ],
        },
      ],
      10,
    );
    expect(artBounds(document).maxX).toBeCloseTo(maxX, 9);
  });

  it('miters the join at the start of an explicitly closed subpath', () => {
    const closed: ReadonlyArray<Subpath> = [
      {
        start: [10, 10],
        segments: [
          { kind: 'line', to: [60, 60] },
          { kind: 'line', to: [110, 10] },
          { kind: 'line', to: [10, 10] },
        ],
      },
    ];
    // The tip at (10, 10) reaches 5 + 5√2 left of the vertex, as it does when the writer closes the subpath itself.
    expect(artBounds(strokedDocument(closed, 10)).minX).toBeCloseTo(5 - 5 * Math.SQRT2, 9);
  });

  // A segment whose end and control points all equal its start has no direction, so the join at that corner is taken between the segments on either side of it.
  // Every row is the triangle with zero-length segments added, so every row keeps the triangle's three miter tips: 60 + 5√2 above the apex, and 5 + 5√2 beyond the base corners, 5 (1 + √2) left of (10, 10) and right of (110, 10).
  const tipped = { minX: 10 - 5 * (1 + Math.SQRT2), minY: 5, maxX: 110 + 5 * (1 + Math.SQRT2), maxY: 60 + 5 * Math.SQRT2 };
  const apex: readonly [number, number] = [60, 60];
  it.each([
    {
      case: 'a zero-length line at the apex',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'line', to: apex },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'two zero-length lines at the apex',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'line', to: apex },
        { kind: 'line', to: apex },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'a zero-length curve at the apex',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'curve', control1: apex, control2: apex, to: apex },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'a zero-length quadratic at the apex',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'quadratic', control: apex, to: apex },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'a zero-length first segment',
      segments: [
        { kind: 'line', to: [10, 10] },
        { kind: 'line', to: apex },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'a zero-length last segment before the closing line',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'line', to: [110, 10] },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'a zero-length segment after an explicit closing line',
      segments: [
        { kind: 'line', to: apex },
        { kind: 'line', to: [110, 10] },
        { kind: 'line', to: [10, 10] },
        { kind: 'line', to: [10, 10] },
      ],
    },
  ] as const satisfies Array<{ case: string; segments: Subpath['segments'] }>)('keeps every miter tip of a triangle with $case', ({ segments }) => {
    const bounds = artBounds(strokedDocument([{ start: [10, 10], segments }], 10));
    expect([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY]).toStrictEqual([
      expect.closeTo(tipped.minX, 9),
      expect.closeTo(tipped.minY, 9),
      expect.closeTo(tipped.maxX, 9),
      expect.closeTo(tipped.maxY, 9),
    ]);
  });

  it('adds no tip for a zero-length segment on a straight edge', () => {
    const edge: Subpath = {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [50, 0] },
        { kind: 'line', to: [50, 0] },
        { kind: 'line', to: [100, 0] },
        { kind: 'line', to: [100, 50] },
        { kind: 'line', to: [0, 50] },
      ],
    };
    expect(artBounds(strokedDocument([edge], 10))).toStrictEqual({ minX: -5, minY: -5, maxX: 105, maxY: 55 });
  });

  it('bevels a corner beyond the miter limit that carries a zero-length segment', () => {
    // The corner at (60, 60) is the one 'bevels a miter above the default limit of 10' uses; its tip would lie far above 65.
    const sharp: Subpath = {
      start: [10, 10],
      segments: [
        { kind: 'line', to: [60, 60] },
        { kind: 'line', to: [60, 60] },
        { kind: 'line', to: [12, 10] },
      ],
    };
    expect(artBounds(strokedDocument([sharp], 10)).maxY).toBe(65);
  });

  it('gives a subpath of one repeated point the bounds of its stroke width', () => {
    const point: Subpath = { start: [10, 10], segments: [{ kind: 'line', to: [10, 10] }] };
    expect(artBounds(strokedDocument([point], 10))).toStrictEqual({ minX: 5, minY: 5, maxX: 15, maxY: 15 });
  });

  it('takes a miter tip from each subpath of a compound path', () => {
    const inverted: Subpath = {
      start: [10, -10],
      segments: [
        { kind: 'line', to: [110, -10] },
        { kind: 'line', to: [60, -60] },
      ],
    };
    const bounds = artBounds(strokedDocument([...triangle, inverted], 10));
    expect(bounds.maxY).toBeCloseTo(60 + 5 * Math.SQRT2, 9);
    expect(bounds.minY).toBeCloseTo(-60 - 5 * Math.SQRT2, 9);
  });

  it('uses exact cubic extrema and expands stroked paths by half their width', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [
        {
          name: 'Curves',
          items: [
            {
              kind: 'path',
              geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'curve', control1: [0, 2], control2: [1, 2], to: [1, 0] }] }] },
              stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 1 },
            },
          ],
        },
      ],
    };
    expect(artBounds(document)).toStrictEqual({ minX: -0.5, minY: -0.5, maxX: 1.5, maxY: 2 });
    expect(integerBounds(artBounds(document))).toStrictEqual([-1, -1, 2, 2]);
  });

  it.each([
    { start: [10.5, 20.25], control: [30, 70.5], end: [60.75, 5] },
    { start: [100, 200.9], control: [600, 3000.4], end: [1100, 0.3] },
    { start: [12_000.4, 29_001], control: [25_000, 1], end: [38_000.2, 29_000.7] },
    { start: [1_000_000, 0.8], control: [1_500_000, 3_000_000.1], end: [2_000_000.5, 0.3] },
  ] as const)('finds the extrema of the quadratic from $start through $control to $end', ({ start, control, end }) => {
    const document: IllustratorDocument = {
      artboards: [{ width: 3_000_000, height: 3_000_000 }],
      lastModified: date,
      layers: [
        {
          name: 'Quadratic',
          items: [
            {
              kind: 'path',
              geometry: { subpaths: [{ start, segments: [{ kind: 'quadratic', control, to: end }] }] },
              fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
            },
          ],
        },
      ],
    };
    const [minX, maxX] = quadraticRange(start[0], control[0], end[0]);
    const [minY, maxY] = quadraticRange(start[1], control[1], end[1]);
    const bounds = artBounds(document);
    expect(bounds.minX).toBeCloseTo(minX, 6);
    expect(bounds.minY).toBeCloseTo(minY, 6);
    expect(bounds.maxX).toBeCloseTo(maxX, 6);
    expect(bounds.maxY).toBeCloseTo(maxY, 6);
  });

  it('finds the extrema of a cubic segment far from the origin', () => {
    const offset = 1e6;
    const document: IllustratorDocument = {
      artboards: [{ width: 2 * offset, height: 2 * offset }],
      lastModified: date,
      layers: [
        {
          name: 'Cubic',
          items: [
            {
              kind: 'path',
              geometry: {
                subpaths: [
                  {
                    start: [offset, offset],
                    segments: [{ kind: 'curve', control1: [offset - 1, offset + 3], control2: [offset + 2, offset + 1], to: [offset + 1, offset] }],
                  },
                ],
              },
              fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
            },
          ],
        },
      ],
    };
    // x(t) = 1e6 − 3t + 12t² − 8t³ and y(t) = 1e6 + 9t − 15t² + 6t³ for this segment.
    const x = (t: number): number => offset - 3 * t + 12 * t ** 2 - 8 * t ** 3;
    const y = (t: number): number => offset + 9 * t - 15 * t ** 2 + 6 * t ** 3;
    const bounds = artBounds(document);
    expect(bounds.minX).toBeCloseTo(x((1 - Math.sqrt(0.5)) / 2), 6);
    expect(bounds.maxX).toBeCloseTo(x((1 + Math.sqrt(0.5)) / 2), 6);
    expect(bounds.minY).toBe(offset);
    expect(bounds.maxY).toBeCloseTo(y((5 - Math.sqrt(7)) / 6), 6);
  });

  // The curve runs along y = −100 and turns back in x, so evaluating y at the x extremum rounds away from −100; the native top-left copy stores that edge at −100.
  it('keeps a constant coordinate exact at the other axis’s extremum', () => {
    const flat: Subpath = {
      start: [0, -100],
      segments: [
        { kind: 'curve', control1: [26, -100], control2: [50, -100], to: [10, -100] },
        { kind: 'line', to: [10, -80] },
      ],
    };
    const bounds = pathBounds({ subpaths: [flat] });
    expect([bounds.minY, bounds.maxY]).toStrictEqual([-100, -80]);
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [
        {
          name: 'Flat',
          items: [
            {
              kind: 'path',
              geometry: {
                subpaths: [
                  {
                    start: [0, 0],
                    segments: [
                      { kind: 'curve', control1: [26, 0], control2: [50, 0], to: [10, 0] },
                      { kind: 'line', to: [10, 20] },
                    ],
                  },
                ],
              },
              fill: { paint: black },
            },
          ],
        },
      ],
    };
    expect(new TextDecoder().decode(writeNative(document, { nativeOrigin: 'artboard-top-left' }).bytes)).toMatch(/%%BoundingBox: 0 -100 32 -80\r/u);
  });

  // The curve reaches x = 500 only at its end, where its x derivative has a double root; the root found in floating point lies just inside t = 1, and evaluating there rounds above 500.
  it('keeps a cubic extremum within its control points', () => {
    const subpath: Subpath = {
      start: [0.5714285714, 0],
      segments: [
        { kind: 'curve', control1: [500, 0], control2: [500, 0], to: [500, 10] },
        { kind: 'line', to: [0.5714285714, 10] },
      ],
    };
    expect(pathBounds({ subpaths: [subpath] }).maxX).toBe(500);
    const document: IllustratorDocument = {
      artboards: [{ width: 1000, height: 100 }],
      lastModified: date,
      layers: [{ name: 'Curve', items: [{ kind: 'path', geometry: { subpaths: [subpath] }, fill: { paint: black } }] }],
    };
    expect(new TextDecoder().decode(writeNative(document).bytes)).toMatch(/%%BoundingBox: 0 0 500 10\r/u);
  });

  // Each curve is highest at a whole number, which an engine's own rounding of a power would miss by a unit in the last place, one below it in some engines and one above it in every one.
  it.each([
    { x: [0, 4, 14, 3], top: 8 },
    { x: [3, 11, 24, 17], top: 19 },
  ] as const)('gives the extremum $top of the curve $x exactly in every runtime', ({ x: [start, control1, control2, to], top }) => {
    const curve: Subpath = {
      start: [start, 0],
      segments: [
        { kind: 'curve', control1: [control1, 10], control2: [control2, 20], to: [to, 30] },
        { kind: 'line', to: [start, 30] },
      ],
    };
    const bounds = pathBounds({ subpaths: [curve] });
    expect(bounds).toStrictEqual({ minX: start, minY: 0, maxX: top, maxY: 30 });
    expect(integerBounds(bounds)).toStrictEqual([start, 0, top, 30]);
  });

  // The x coordinates 10, 10, 10.0000000001 and 9.9999999993 are stored as written, and the curve reaches x = 10 + 4e-12 at t = 0.2, between two units one digit finer than stored.
  it('keeps the integer header box outside a curve extremum the high-resolution box rounds inside', () => {
    const subpath: Subpath = {
      start: [10, 0],
      segments: [
        { kind: 'curve', control1: [10, 5], control2: [10.0000000001, 10], to: [9.9999999993, 15] },
        { kind: 'line', to: [0, 15] },
      ],
    };
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [{ name: 'Curve', items: [{ kind: 'path', geometry: { subpaths: [subpath] }, fill: { paint: black } }] }],
    };
    const header = new TextDecoder()
      .decode(writeNative(document).bytes)
      .split('\r')
      .filter(line => line.includes('BoundingBox:'));
    expect(header).toStrictEqual(['%%BoundingBox: 0 0 11 15', '%%HiResBoundingBox: 0 0 10 15']);
  });

  it('uses the clipping path bounds and ignores hidden layers', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [
        { name: 'Hidden', visible: false, items: [{ kind: 'path', geometry: rectangle, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }] },
        {
          name: 'Clipped',
          items: [
            {
              kind: 'clipGroup',
              clip: {
                subpaths: [
                  {
                    start: [20, 30],
                    segments: [
                      { kind: 'line', to: [40, 30] },
                      { kind: 'line', to: [40, 50] },
                      { kind: 'line', to: [20, 50] },
                    ],
                  },
                ],
              },
              items: [{ kind: 'path', geometry: rectangle, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }],
            },
          ],
        },
      ],
    };
    expect(artBounds(document)).toStrictEqual({ minX: 20, minY: 30, maxX: 40, maxY: 50 });
  });

  it('uses raster placement and the artboard when no visible art exists', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: mm(100), height: 50 }],
      lastModified: date,
      layers: [
        {
          name: 'Image',
          items: [
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 2, y: 3, width: 4, height: 5 },
              color: { space: 'cmyk', samples: new Uint8Array(4) },
              alpha: new Uint8Array([255]),
            },
          ],
        },
      ],
    };
    expect(artBounds(document)).toStrictEqual({ minX: 2, minY: 3, maxX: 6, maxY: 8 });
    expect(artBounds({ ...document, layers: [] })).toStrictEqual({ minX: 0, minY: 0, maxX: 36_000 / 127, maxY: 50 });
  });

  // ISO 32000-1:2008, 8.9.4: the matrix maps the unit square to a parallelogram with corners (e, f), (e + a, f + b), (e + a + c, f + b + d) and (e + c, f + d).
  it('bounds a raster turned 30 degrees by the four corners of its matrix', () => {
    const document: IllustratorDocument = {
      artboards: [{ width: 100, height: 100 }],
      lastModified: date,
      layers: [{ name: 'Image', items: [cornerRaster(MATRIX_PLACEMENTS.turned30)] }],
    };
    expect(artBounds(document)).toStrictEqual({ minX: 40, minY: 50, maxX: 71.98076211353316, maxY: 75.39230484541326 });
  });

  describe('properties', () => {
    const coordinate = fc.integer({ min: -1000, max: 1000 });
    const point = fc.tuple(coordinate, coordinate);

    it('agrees with a refined sampling of each cubic segment', async () => {
      await fc.assert(
        fc.property(point, point, point, point, (start, control1, control2, to) => {
          const [minX, maxX] = sampledRange([start[0], control1[0], control2[0], to[0]]);
          const [minY, maxY] = sampledRange([start[1], control1[1], control2[1], to[1]]);
          const bounds = pathBounds({ subpaths: [{ start, segments: [{ kind: 'curve', control1, control2, to }] }] });
          expect([bounds.minX - minX, bounds.minY - minY, bounds.maxX - maxX, bounds.maxY - maxY].map(difference => Math.abs(difference) < 1e-6)).toStrictEqual(
            [true, true, true, true],
          );
        }),
      );
    });

    it('agrees with the closed-form extremes of each quadratic segment', async () => {
      await fc.assert(
        fc.property(point, point, point, (start, control, to) => {
          const [minX, maxX] = quadraticRange(start[0], control[0], to[0]);
          const [minY, maxY] = quadraticRange(start[1], control[1], to[1]);
          const bounds = pathBounds({ subpaths: [{ start, segments: [{ kind: 'quadratic', control, to }] }] });
          expect([bounds.minX - minX, bounds.minY - minY, bounds.maxX - maxX, bounds.maxY - maxY].map(difference => Math.abs(difference) < 1e-6)).toStrictEqual(
            [true, true, true, true],
          );
        }),
      );
    });
  });
});
