import type { DevicePath, FlatPath, PathSubpath } from './path.ts';

import { expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { flattenPath } from './flatten.ts';
import { geometryWork } from './path.ts';

const path = (...subpaths: ReadonlyArray<PathSubpath>): DevicePath => ({ fillRule: 'even-odd', subpaths });

it('keeps subpath starts, closure and collinear controls within the chord', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  expect(
    flattenPath(
      path(
        { start, closed: true, segments: [{ kind: 'cubic', first: { x: 1, y: 0 }, second: { x: 3, y: 0 }, end }] },
        { start: end, closed: false, segments: [] },
      ),
    ),
  ).toStrictEqual({
    fillRule: 'even-odd',
    subpaths: [{ start, closed: true, points: [end] }],
  });
});

it('subdivides a cubic at a tenth of a pixel', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  expect(flattenPath(path({ start, closed: false, segments: [{ kind: 'cubic', first: { x: 0, y: 0.25 }, second: { x: 4, y: 0.25 }, end }] }))).toStrictEqual({
    fillRule: 'even-odd',
    subpaths: [{ start, closed: false, points: [{ x: 0.625, y: 0.140625 }, { x: 2, y: 0.1875 }, { x: 3.375, y: 0.140625 }, end] }],
  });
});

it('retains excursions beyond a collinear chord and from a coincident endpoint', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 1, y: 0 };
  const first = { x: 2, y: 0 };
  expect(
    flattenPath(
      path({
        start,
        closed: false,
        segments: [
          { kind: 'cubic', first, second: first, end },
          { kind: 'cubic', first, second: first, end },
        ],
      }),
    ).subpaths,
  ).toStrictEqual([{ start, closed: false, points: [{ x: 1.625, y: 0 }, { x: 1.546875, y: 0 }, end, { x: 1.75, y: 0 }, end] }]);
});

it('accepts a flat leaf at the depth limit and refuses a further split', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  const input = path({ start, closed: false, segments: [{ kind: 'cubic', first: { x: 0, y: 0.25 }, second: { x: 4, y: 0.25 }, end }] });
  expect(flattenPath(input, { maxDepth: 2 }).subpaths).toStrictEqual([
    { start, closed: false, points: [{ x: 0.625, y: 0.140625 }, { x: 2, y: 0.1875 }, { x: 3.375, y: 0.140625 }, end] },
  ]);
  const over = (): FlatPath => flattenPath(input, { maxDepth: 1 });
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'flatten-depth' }));
});

it('counts emitted lines and closures toward the segment limit', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  const input = path({ start, closed: true, segments: [{ kind: 'line', end }] }, { start: end, closed: true, segments: [] });
  expect(flattenPath(input, { maxSegments: 3 }).subpaths).toStrictEqual([
    { start, closed: true, points: [end] },
    { start: end, closed: true, points: [] },
  ]);
  const over = (): FlatPath => flattenPath(input, { maxSegments: 2 });
  expect(over).toThrow(ResourceLimitError);
  expect(over).toThrow(expect.objectContaining({ reason: 'render-path-segments' }));
});

it('adds each emitted segment to the work as it is emitted, the one past the limit included', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  // Two closures and a line: three segments.
  const input = path({ start, closed: true, segments: [{ kind: 'line', end }] }, { start: end, closed: true, segments: [] });
  const within = geometryWork();
  flattenPath(input, { maxSegments: 3 }, within);
  const past = geometryWork();
  expect(() => flattenPath(input, { maxSegments: 1 }, past)).toThrow(expect.objectContaining({ reason: 'render-path-segments' }));
  expect([within, past]).toStrictEqual([
    { segments: 3, dashSteps: 0 },
    { segments: 2, dashSteps: 0 },
  ]);
});

it('accepts controls exactly a tenth of a pixel from the chord', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 4, y: 0 };
  const input = path({ start, closed: false, segments: [{ kind: 'cubic', first: { x: 1, y: 0.1 }, second: { x: 3, y: 0.1 }, end }] });
  expect(flattenPath(input, { maxDepth: 0 }).subpaths).toStrictEqual([{ start, closed: false, points: [end] }]);
});

it('accepts a depth setting of 16 and rejects 17', () => {
  expect(flattenPath(path(), { maxDepth: 16 })).toStrictEqual({ fillRule: 'even-odd', subpaths: [] });
  expect(() => flattenPath(path(), { maxDepth: 17 })).toThrow(RangeError);
});
