import { describe, expect, it } from 'vitest';

import { fixedBytes } from './fixedBytes.ts';

// The browser project runs without cross-origin isolation, where SharedArrayBuffer does not exist, so this runs in the node project only.
describe('fixed bytes of shared memory', () => {
  it('copies an array whose memory is a SharedArrayBuffer into an ArrayBuffer', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(3));
    shared.set([7, 8, 9]);
    const copy = fixedBytes(shared);
    expect([[...copy], Object.prototype.toString.call(copy.buffer)]).toStrictEqual([[7, 8, 9], '[object ArrayBuffer]']);
  });
});
