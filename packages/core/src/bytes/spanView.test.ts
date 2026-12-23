import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';

import { borrowBytes } from './fixedBytes.ts';
import { byteView, checkCurrentBytes, SpanView } from './spanView.ts';

const fixture = (spans: ReadonlyArray<Uint8Array>) => {
  const data = { byteLength: spans.reduce((total, span) => total + span.length, 0), spans };
  return { view: new SpanView(data), joined: contiguousStreamBytes(data) };
};

const threeSpans = () => fixture([Uint8Array.of(1, 5), Uint8Array.of(3, 5, 6), Uint8Array.of(5, 7)]);

it('returns undefined outside a located span without asking its layout', () => {
  const bytes = Uint8Array.of(17, 29, 43);
  const view = new SpanView({
    byteLength: bytes.length,
    locateSpan: position => {
      if (position < 0 || position >= bytes.length) {
        throw new RangeError('no span contains this position');
      }
      return { bytes, start: 0 };
    },
  });
  expect([-1, 3, 4, 0, 2, 1].map(position => view.at(position))).toStrictEqual([undefined, undefined, undefined, 17, 43, 29]);
});

it.each([
  ['all', 'detach'],
  ['all', 'shrink'],
  ['current', 'detach'],
  ['current', 'shrink'],
] as const)('rechecks %s spans after %s', (scope, change) => {
  const buffer = new ArrayBuffer(3, { maxByteLength: 4 });
  const retained = new Uint8Array(buffer, 0, 3);
  retained.set([17, 29, 43]);
  const view = new SpanView({ byteLength: 4, spans: [Uint8Array.of(5), retained] });
  expect(view.at(scope === 'all' ? 0 : 2)).toBe(scope === 'all' ? 5 : 29);
  const check = () => {
    if (scope === 'all') {
      view.checkSpans();
    } else {
      view.checkCurrentSpan();
    }
  };
  check();
  if (change === 'detach') {
    buffer.transfer();
  } else {
    buffer.resize(2);
  }
  expect(check).toThrow(InvalidArgumentError);
  expect(check).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

const checkRange = (view: SpanView, bytes: Uint8Array, start: number, end: number): void => {
  const expected = bytes.subarray(start, end);
  expect(contiguousStreamBytes(view.range(start, end))).toStrictEqual(expected);
  expect(view.slice(start, end)).toStrictEqual(expected);
  const target = new Uint8Array(expected.length + 2).fill(255);
  view.copyTo(target, 1, start, end);
  expect(target).toStrictEqual(Uint8Array.of(255, ...expected, 255));
  for (const byte of [5, 7, 255]) {
    const found = expected.indexOf(byte);
    expect(view.indexOf(byte, start, end)).toBe(found < 0 ? -1 : start + found);
  }
};

it('reads both sides of span boundaries and refuses to locate the end position', () => {
  const { view, joined } = threeSpans();
  expect(view.length).toBe(joined.length);
  expect([6, 0, 2, 1, 4, 5, 3, 7, -1].map(position => view.at(position))).toStrictEqual([
    joined[6],
    joined[0],
    joined[2],
    joined[1],
    joined[4],
    joined[5],
    joined[3],
    undefined,
    undefined,
  ]);
  for (const [position, start, end] of [
    [0, 0, 2],
    [1, 0, 2],
    [2, 2, 5],
    [4, 2, 5],
    [5, 5, 7],
    [6, 5, 7],
  ] as const) {
    expect(view.containing(position)).toStrictEqual({ bytes: joined.subarray(start, end), start });
  }
  for (const position of [-1, 0.5, 7, 8, Number.NaN]) {
    expect(() => view.containing(position)).toThrow(RangeError);
  }
});

it('finds the first byte of a span after forward and backward seeks', () => {
  const { view, joined } = threeSpans();
  const seeks = [
    [0, 0, 2],
    [5, 5, 7],
    [2, 2, 5],
    [0, 0, 2],
    [2, 2, 5],
    [5, 5, 7],
  ] as const;
  for (const [position, start, end] of seeks) {
    expect(view.containing(position)).toStrictEqual({ start, bytes: joined.subarray(start, end) });
  }
  expect(threeSpans().view.containing(5)).toStrictEqual({ start: 5, bytes: Uint8Array.of(5, 7) });
});

it('reads bounded ranges within and across spans, including empty ranges', () => {
  const { view, joined } = threeSpans();
  for (const [start, end] of [
    [0, 2],
    [2, 5],
    [5, 7],
    [1, 3],
    [1, 6],
    [6, 7],
    [0, 0],
    [2, 2],
    [7, 7],
  ] as const) {
    checkRange(view, joined, start, end);
  }
  expect(() => view.range(4, joined.length + 1)).toThrow(RangeError);
});

it('refuses invalid source and target ranges before writing to the destination', () => {
  const { view } = threeSpans();
  const target = Uint8Array.of(11, 12, 13);
  for (const [start, end] of [
    [-1, 2],
    [0, 1.5],
    [0.5, 2],
    [2, 1],
    [4, 8],
    [8, 8],
    [0, Number.NaN],
  ] as const) {
    expect(() => view.range(start, end)).toThrow(RangeError);
    expect(() => view.slice(start, end)).toThrow(RangeError);
    expect(() => view.indexOf(5, start, end)).toThrow(RangeError);
    expect(() => {
      view.copyTo(target, 0, start, end);
    }).toThrow(RangeError);
  }
  for (const offset of [-1, 0.5, 1, 4, Number.NaN]) {
    expect(() => {
      view.copyTo(target, offset, 1, 4);
    }).toThrow(RangeError);
  }
  expect(target).toStrictEqual(Uint8Array.of(11, 12, 13));
});

it('copies a range that exactly fills the destination from offset zero', () => {
  const { view } = threeSpans();
  const target = new Uint8Array(5);
  view.copyTo(target, 0, 1, 6);
  expect(target).toStrictEqual(Uint8Array.of(5, 3, 5, 6, 5));
  expect(() => {
    view.copyTo(target, 1, 1, 6);
  }).toThrow(RangeError);
  expect(target).toStrictEqual(Uint8Array.of(5, 3, 5, 6, 5));
});

describe('properties', () => {
  it('agrees with joined bytes across generated spans and refuses ranges outside them', async () => {
    const layouts = fc.array(fc.uint8Array({ minLength: 1, maxLength: 8 }), { minLength: 2, maxLength: 8 });
    await fc.assert(
      fc.property(layouts, fc.nat(), fc.nat(), (spans, left, right) => {
        const { view, joined } = fixture(spans);
        const a = left % (joined.length + 1);
        const b = right % (joined.length + 1);
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        checkRange(view, joined, start, end);
        let offset = 0;
        for (const span of spans) {
          const last = offset + span.length - 1;
          expect(view.containing(last)).toStrictEqual({ start: offset, bytes: span });
          expect(view.at(last)).toBe(joined[last]);
          offset += span.length;
        }
        expect(() => view.range(joined.length + 1, joined.length + 1)).toThrow(RangeError);
      }),
    );
  });
});

it('refuses a detached contiguous byte view', () => {
  const input = Uint8Array.of(2, 5, 19);
  const held = borrowBytes(input);
  input.buffer.transfer();
  const read = () => byteView(held);
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

it('rechecks a contiguous byte view after its buffer is detached', () => {
  const bytes = Uint8Array.of(17, 29, 43);
  const view = byteView(bytes);
  checkCurrentBytes(view);
  expect(view.slice(0, 3)).toStrictEqual(Uint8Array.of(17, 29, 43));
  bytes.buffer.transfer();
  const check = () => {
    checkCurrentBytes(view);
  };
  expect(check).toThrow(InvalidArgumentError);
  expect(check).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});
