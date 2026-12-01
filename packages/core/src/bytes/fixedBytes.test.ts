import { describe, expect, it } from 'vitest';

import { fixedBytes } from './fixedBytes.ts';

const resizable = (length: number): ArrayBuffer => new ArrayBuffer(length, { maxByteLength: length * 2 });

describe('fixed bytes', () => {
  it('keeps an array whose memory is a fixed-length ArrayBuffer, a view of part of one included', () => {
    const whole = Uint8Array.of(1, 2, 3, 4);
    const part = whole.subarray(1, 3);
    expect([fixedBytes(whole) === whole, fixedBytes(part) === part]).toStrictEqual([true, true]);
  });

  it('copies the current bytes of an array whose memory is resizable, a length-tracking one included, into a fixed-length buffer', () => {
    const tracking = new Uint8Array(resizable(4));
    tracking.set([1, 2, 3, 4]);
    const fixedView = new Uint8Array(resizable(4), 1, 2);
    fixedView.set([5, 6]);
    const copies = [fixedBytes(tracking), fixedBytes(fixedView)];
    expect(
      copies.map(copy => [[...copy], copy.buffer === tracking.buffer || copy.buffer === fixedView.buffer, 'resizable' in copy.buffer && copy.buffer.resizable]),
    ).toStrictEqual([
      [[1, 2, 3, 4], false, false],
      [[5, 6], false, false],
    ]);
  });
});
