import { describe, expect, it } from 'vitest';

import { copiedText, cutDetail, truncatedDetail } from './warningText.ts';

describe('cutDetail', () => {
  // Details one code unit within and past the limit, and with an emoji, two code units, that ends at the cut or crosses it.
  it.each([
    { label: 'at the limit', detail: 'a'.repeat(512), kept: 'a'.repeat(512) },
    { label: 'one past it', detail: `${'b'.repeat(511)}cd`, kept: `${'b'.repeat(511)}…` },
    { label: 'with a character that ends at the cut', detail: `${'e'.repeat(509)}\u{1F600}fg`, kept: `${'e'.repeat(509)}\u{1F600}…` },
    { label: 'with a character across the cut', detail: `${'h'.repeat(510)}\u{1F600}i`, kept: `${'h'.repeat(510)}…` },
  ])('keeps at most 512 code units, cut at a character boundary and marked ($label)', ({ detail, kept }) => {
    expect(cutDetail(detail)).toBe(kept);
  });
});

describe('copiedText', () => {
  it('copies the code units of a range, a lone surrogate included, and nothing for an empty or reversed range', () => {
    const text = 'ab\u{1F600}cd';
    expect([copiedText(text, 1, 3), copiedText(text, 2, 6), copiedText(text, 3, 3), copiedText(text, 4, 2)]).toStrictEqual(['b\uD83D', '\u{1F600}cd', '', '']);
  });
});

describe('truncatedDetail', () => {
  it('counts the warnings not kept and names how many were', () => {
    expect([truncatedDetail(3, 1024), truncatedDetail(70, 256)]).toStrictEqual([
      '3 further warnings were not kept past the first 1024',
      '70 further warnings were not kept past the first 256',
    ]);
  });
});
