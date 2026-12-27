import { describe, expect, it } from 'vitest';

import { inkReach } from './inkReach.ts';

describe('how far the ink of a glyph reaches from the baseline', () => {
  it.each([
    ['H', { descends: false, height: 0.8 }],
    ['7', { descends: false, height: 0.8 }],
    ['j', { descends: true, height: 0.8 }],
    ['y', { descends: true, height: 0.7 * 0.8 }],
    ['e', { descends: false, height: 0.7 * 0.8 }],
    // A ligature reaches as far as any of its letters does.
    ['fi', { descends: true, height: 0.8 }],
    ['ss', { descends: false, height: 0.7 * 0.8 }],
    ['ffi', { descends: true, height: 0.8 }],
    ['ffil', undefined],
    ['e国', undefined],
    [' ', undefined],
    ['', undefined],
  ])('is told by the text %j', (text, reach) => {
    expect(inkReach(text, 800)).toStrictEqual(reach);
  });

  it('is measured by the CapHeight of the font, from 300 up, and else by 650', () => {
    expect([undefined, 0, 299, 300, 720].map(capHeight => inkReach('H', capHeight)?.height)).toStrictEqual([0.65, 0.65, 0.65, 0.3, 0.72]);
  });
});
