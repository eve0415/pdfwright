import { describe, expect, it } from 'vitest';

import { borrowBytes, fixedBytes } from './fixedBytes.ts';

// The browser project runs without cross-origin isolation, where SharedArrayBuffer does not exist, so this runs in the node project only.
describe('fixed bytes of shared memory', () => {
  it('copies an array whose memory is a SharedArrayBuffer into an ArrayBuffer', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(3));
    shared.set([7, 8, 9]);
    const copy = fixedBytes(shared);
    expect([[...copy], Object.prototype.toString.call(copy.buffer)]).toStrictEqual([[7, 8, 9], '[object ArrayBuffer]']);
  });
});

it('borrows shared input and snapshots it even with an ArrayBuffer tag', () => {
  const buffer = new SharedArrayBuffer(3);
  const bytes = new Uint8Array(buffer, 1, 2);
  bytes.set([13, 37]);
  Object.defineProperty(buffer, Symbol.toStringTag, { value: 'ArrayBuffer' });
  const view = borrowBytes(bytes);
  const copy = fixedBytes(bytes);
  bytes.set([41, 53]);
  expect([view.buffer === buffer, view.byteOffset, [...view], [...copy]]).toStrictEqual([true, 1, [41, 53], [13, 37]]);
});
