import { expect, it } from 'vitest';

import { SpanCursor } from './spanCursor.ts';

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
