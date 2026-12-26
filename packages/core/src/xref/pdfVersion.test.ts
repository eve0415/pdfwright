import { expect, it } from 'vitest';

import { versionNumber } from './pdfVersion.ts';

it.each([
  { text: '1.7', number: 17 },
  { text: '2.0', number: 20 },
  { text: 'abc', number: 0 },
  { text: '1.', number: 0 },
  { text: '1.7.1', number: 0 },
])('reads version $text as $number', ({ text, number }) => {
  expect(versionNumber(text)).toBe(number);
});
