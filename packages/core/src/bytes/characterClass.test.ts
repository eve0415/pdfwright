import { describe, expect, it } from 'vitest';

import { isRegular, isWhitespace } from './characterClass.ts';

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set(Array.from('()<>[]{}/%', character => character.codePointAt(0)));

describe('pdf character classes', () => {
  it('classifies the six white-space bytes of Table 1', () => {
    for (let byte = 0; byte < 256; byte++) {
      expect([byte, isWhitespace(byte)]).toStrictEqual([byte, WHITESPACE.has(byte)]);
    }
  });

  it('treats every byte as regular but white space and the ten delimiters of Table 2, including bytes above 0x7F', () => {
    for (let byte = 0; byte < 256; byte++) {
      expect([byte, isRegular(byte)]).toStrictEqual([byte, !WHITESPACE.has(byte) && !DELIMITERS.has(byte)]);
    }
  });
});
