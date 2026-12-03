import { describe, expect, it } from 'vitest';

import { Bands } from './bands.ts';

describe('bands', () => {
  it('keeps the bands that hold exactly the entries allowed, and halves them once they hold one more', () => {
    // Two intervals of the whole range: 2 bands hold 4 entries, and 1 band is no index at all.
    const intervals = { lows: Float64Array.of(0, 0), highs: Float64Array.of(10, 10) };
    const kept = Bands.build(intervals, [0, 10], 4);
    // 2 steps for the intervals, 2 for each of the 4 entries and 1 for each of the 2 bands.
    expect([kept.steps, kept.bands?.itemsOf(0), kept.bands?.itemsOf(1)]).toStrictEqual([12, Int32Array.of(0, 1), Int32Array.of(0, 1)]);
    expect(Bands.build(intervals, [0, 10], 3)).toStrictEqual({ bands: undefined, steps: 2 });
  });
});
