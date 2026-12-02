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

it('copies into the requested part of an existing array across span boundaries', () => {
  const cursor = new SpanCursor({ spans: [Uint8Array.of(6), Uint8Array.of(9, 4), Uint8Array.of(7)], byteLength: 4 });
  const target = Uint8Array.of(1, 2, 3, 5, 8);
  cursor.copyInto(target, 1, 3);
  expect([target, cursor.position, cursor.peek(0)]).toStrictEqual([Uint8Array.of(1, 6, 9, 4, 8), 3, 7]);
});
