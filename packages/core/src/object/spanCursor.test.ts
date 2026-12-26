import { expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { SpanCursor } from './spanCursor.ts';

it.each(['detach', 'shrink'] as const)('rechecks the current span after %s without advancing the cursor', change => {
  const buffer = new ArrayBuffer(3, { maxByteLength: 4 });
  const first = new Uint8Array(buffer);
  first.set([19, 53, 97]);
  const cursor = new SpanCursor({ spans: [first, Uint8Array.of(131)], byteLength: 4 });
  cursor.skip(1);
  cursor.checkCurrentSpan();
  expect([cursor.position, cursor.remaining, cursor.peek(0)]).toStrictEqual([1, 3, 53]);
  if (change === 'detach') {
    buffer.transfer();
  } else {
    buffer.resize(2);
  }
  const check = () => {
    cursor.checkCurrentSpan();
  };
  expect(check).toThrow(InvalidArgumentError);
  expect(check).toThrow(expect.objectContaining({ reason: 'detached-input' }));
  expect([cursor.position, cursor.remaining]).toStrictEqual([1, 3]);
});

it('looks ahead through successive spans and takes only bytes from the current span', () => {
  const first = Uint8Array.of(19, 23);
  const second = Uint8Array.of(71);
  const third = Uint8Array.of(127, 251);
  const cursor = new SpanCursor({ spans: [first, second, third], byteLength: 5 });
  cursor.skip(1);
  expect([cursor.position, cursor.remaining, cursor.peek(0), cursor.peek(1), cursor.peek(2), cursor.peek(4)]).toStrictEqual([1, 4, 23, 71, 127, undefined]);
  const taken = cursor.take(3);
  expect(taken).toStrictEqual(Uint8Array.of(23));
  expect(taken.buffer).toBe(first.buffer);
  cursor.skip(2);
  expect([cursor.read(), cursor.read(), cursor.position, cursor.remaining, cursor.take(1)]).toStrictEqual([251, undefined, 5, 0, new Uint8Array()]);
});

it('skips empty spans before, between and after bytes', () => {
  const empty = new Uint8Array();
  const cursor = new SpanCursor({ spans: [empty, Uint8Array.of(11), empty, empty, Uint8Array.of(29, 173), empty, Uint8Array.of(91), empty], byteLength: 4 });
  expect([cursor.peek(0), cursor.peek(1), cursor.read(), cursor.position]).toStrictEqual([11, 29, 11, 1]);
  expect(cursor.take(1)).toStrictEqual(Uint8Array.of(29));
  cursor.skip(1);
  expect([cursor.position, cursor.remaining, cursor.read(), cursor.read(), cursor.peek(0), cursor.take(1)]).toStrictEqual([
    3,
    1,
    91,
    undefined,
    undefined,
    empty,
  ]);
  const allEmpty = new SpanCursor({ spans: [empty, empty], byteLength: 0 });
  allEmpty.skip(1);
  expect([allEmpty.position, allEmpty.remaining, allEmpty.peek(0), allEmpty.read(), allEmpty.take(1)]).toStrictEqual([0, 0, undefined, undefined, empty]);
});
