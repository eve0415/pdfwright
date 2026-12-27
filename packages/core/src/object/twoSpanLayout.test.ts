import { describe, expect, it } from 'vitest';

import { twoSpanLayout } from './twoSpanLayout.ts';

describe('a layout of spans read on demand', () => {
  it('keeps the two spans read last and reads any other again', () => {
    const reads: Array<number> = [];
    const layout = twoSpanLayout(
      12,
      position => Math.floor(position / 4),
      index => {
        reads.push(index);
        return { bytes: Uint8Array.of(index), start: 4 * index };
      },
    );
    // Back and forth between spans 0 and 1, on to 2, back to 1, which is still kept, and then to 0, which was dropped.
    const found = [0, 4, 3, 7, 8, 5, 1].map(position => layout.locateSpan(position).start);
    expect([layout.byteLength, found, reads]).toStrictEqual([12, [0, 4, 0, 4, 8, 4, 0], [0, 1, 2, 0]]);
  });
});
