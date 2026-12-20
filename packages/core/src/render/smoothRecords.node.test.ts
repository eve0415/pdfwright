import type { StrokeLine } from './dash.ts';
import type { DevicePath, FlatPath, FlatSubpath, HeldRecords, PathSegment, Point } from './path.ts';

import { expect, it } from 'vitest';

import { DashPattern } from './dash.ts';
import { flattenPath } from './flatten.ts';
import { FLAT_SUBPATH_BYTES, SMOOTH_RANGE_BYTES } from './path.ts';
import { SMOOTH_LINE_BYTES, STROKE_LINE_BYTES, strokePath } from './stroke.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || !('arrayBuffers' in usage)) {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  const { heapUsed, arrayBuffers } = usage;
  if (typeof heapUsed !== 'number' || typeof arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return heapUsed + arrayBuffers;
};

// The bytes `make` holds in what it returns, once it is made, measured while the result is still reachable.
const bytesOf = <T>(make: () => T): { readonly bytes: number; readonly value: T } => {
  const before = heldBytes();
  const value = make();
  return { bytes: heldBytes() - before, value };
};

const COUNT = 10_000;
const p = (x: number, y: number): Point => ({ x, y });
// A cubic that flattens to four points from the point before it, three of them inside it.
const bend = (x: number, y: number): PathSegment => ({ kind: 'cubic', first: p(x, y + 0.25), second: p(x + 4, y + 0.25), end: p(x + 4, y) });

const flattened = (path: DevicePath, curveVertices: boolean): FlatPath => flattenPath(path, { curveVertices });

it.each([
  {
    label: 'one curve in each subpath',
    path: { fillRule: 'nonzero', subpaths: Array.from({ length: COUNT }, (_, i) => ({ start: p(0, i), closed: false, segments: [bend(0, i)] })) },
  },
  {
    label: 'every curve in one subpath',
    path: { fillRule: 'nonzero', subpaths: [{ start: p(0, 0), closed: false, segments: Array.from({ length: COUNT }, (_, i) => bend(4 * i, 0)) }] },
  },
] satisfies ReadonlyArray<{ label: string; path: DevicePath }>)(
  'holds no more than SMOOTH_RANGE_BYTES for each range a flattened centre line marks, with $label',
  ({ path }) => {
    flattened(path, true);
    const plain = bytesOf(() => flattened(path, false));
    const marked = bytesOf(() => flattened(path, true));
    const ranges = marked.value.subpaths.reduce((total, { smooth }) => total + (smooth?.length ?? 0) / 2, 0);
    expect({ ranges, plain: plain.value.subpaths.every(subpath => !('smooth' in subpath)) }).toStrictEqual({ ranges: COUNT, plain: true });
    expect((marked.bytes - plain.bytes) / ranges).toBeLessThan(SMOOTH_RANGE_BYTES);
  },
);

const segment = (from: Point, to: Point, smoothStart: boolean): StrokeLine => {
  const length = Math.abs(to.x - from.x);
  const direction = p((to.x - from.x) / length, 0);
  return smoothStart ? { from, to, direction, length, smoothStart } : { from, to, direction, length };
};

it('holds no more than SMOOTH_RANGE_BYTES for each range a dash run marks', () => {
  // Lines 2 long, each but the first starting inside a curve, cut by dashes 3 long and gaps 1 long: each run passes one such vertex.
  const lines = (smooth: boolean): ReadonlyArray<StrokeLine> =>
    Array.from({ length: 2 * COUNT }, (_, i) => segment(p(2 * i, 0), p(2 * i + 2, 0), smooth && i > 0));
  const plainLines = lines(false);
  const markedLines = lines(true);
  new DashPattern([3, 1], 0).runs(markedLines, false);
  const plain = bytesOf(() => new DashPattern([3, 1], 0).runs(plainLines, false));
  const marked = bytesOf(() => new DashPattern([3, 1], 0).runs(markedLines, false));
  const ranges = marked.value.reduce((total, { smooth }) => total + (smooth?.length ?? 0) / 2, 0);
  expect({ ranges, runs: marked.value.length, plain: plain.value.length }).toStrictEqual({ ranges: COUNT, runs: COUNT, plain: COUNT });
  expect((marked.bytes - plain.bytes) / ranges).toBeLessThan(SMOOTH_RANGE_BYTES);
});

const LINES = 10_000;

// The bytes the lines of a subpath of LINES lines hold, forward and reversed, while its outline is made: measured when the outline's contour is taken, before the lines are dropped, less what stays once they are.
const lineBytes = (subpath: FlatSubpath): number => {
  let during: number | undefined;
  const held: HeldRecords = {
    reserve: bytes => {
      if (bytes === FLAT_SUBPATH_BYTES && during === undefined) {
        during = heldBytes();
      }
    },
    release: () => undefined,
  };
  const outline = strokePath({ fillRule: 'nonzero', subpaths: [subpath] }, { width: 1, join: 'miter' }, { segments: 0, dashSteps: 0, held });
  const after = heldBytes();
  if (during === undefined || outline.subpaths.length !== 1) {
    throw new Error('the stroke did not take one contour');
  }
  return (during - after) / LINES;
};

it('holds no more than STROKE_LINE_BYTES for each line of a subpath, forward and reversed, and SMOOTH_LINE_BYTES more for each vertex inside a curve', () => {
  // A zigzag whose vertices turn slightly, each kept as one line.
  const points = Array.from({ length: LINES }, (_, i) => p(2 * (i + 1), i % 2 === 0 ? 0.01 : 0));
  const start = p(0, 0);
  lineBytes({ start, points, closed: false });
  const plain = lineBytes({ start, points, closed: false });
  const marked = lineBytes({ start, points, closed: false, smooth: [0, LINES - 1] });
  expect([plain < STROKE_LINE_BYTES, marked < STROKE_LINE_BYTES + SMOOTH_LINE_BYTES]).toStrictEqual([true, true]);
});
