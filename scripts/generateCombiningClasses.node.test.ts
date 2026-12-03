import { createHash } from 'node:crypto';

import { expect, it } from 'vitest';

import { hasMarkCodePoints } from '../packages/core/src/font/fontFile/textUnits.ts';

it('detects the mark membership of Unicode 18.0.0 across the entire code space', () => {
  const membership = new Uint8Array(0x11_00_00);
  for (let codePoint = 0; codePoint < membership.length; codePoint++) {
    membership[codePoint] = Number(hasMarkCodePoints(String.fromCodePoint(codePoint)));
  }
  // One byte per code point, set for General_Category Mn, Mc and Me in UnicodeData.txt.
  expect(createHash('sha256').update(membership).digest('hex')).toBe('1cd5644acd29c06836a09514d749cbd0efe9beafb6371414c163dcf6dcb93652');
});
