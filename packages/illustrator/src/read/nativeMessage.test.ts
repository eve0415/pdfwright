import { expect, it } from 'vitest';

import { clippedMessage } from './nativeMessage.ts';

it.each([
  { case: 'of 240 characters whole', message: 'a'.repeat(240), expected: 'a'.repeat(240) },
  { case: 'of 241 characters cut to 239 and an ellipsis', message: 'a'.repeat(241), expected: `${'a'.repeat(239)}…` },
  { case: 'cut before a character of two code units that straddles the limit', message: `${'a'.repeat(238)}😀bcd`, expected: `${'a'.repeat(238)}…` },
  { case: 'cut after a character of two code units that ends at the limit', message: `${'a'.repeat(237)}😀bcd`, expected: `${'a'.repeat(237)}😀…` },
])('gives a message $case', ({ message, expected }) => {
  expect(clippedMessage(message)).toBe(expected);
});
