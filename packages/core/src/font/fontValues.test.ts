import { describe, expect, it } from 'vitest';

import { mm } from '../length/length.ts';
import { pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';

import { latin1, numberOf, withoutSubsetTag } from './fontValues.ts';

// `length` bytes counting up from 0 and wrapping after 250, so that a byte out of place changes the text.
const cycledBytes = (length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => index % 251);
const cycledText = (length: number): string => Array.from({ length }, (_, index) => String.fromCharCode(index % 251)).join('');

describe('font values', () => {
  it.each([
    ['ABCDEF+Name', 'Name'],
    ['ABCDEf+Name', 'ABCDEf+Name'],
    ['ABCDE+Name', 'ABCDE+Name'],
    ['ABCDEFG+Name', 'ABCDEFG+Name'],
    ['ABCDEF-Name', 'ABCDEF-Name'],
    ['xABCDEF+Name', 'xABCDEF+Name'],
  ])('reads the font name %s without its subset tag as %s', (name, expected) => {
    // ISO 32000-1:2008, 9.6.4: "The tag shall consist of exactly six uppercase letters", followed by a plus sign.
    expect(withoutSubsetTag(name)).toBe(expected);
  });

  it('reads integers and reals as numbers, dividing out the exact rational a created document holds', () => {
    expect([numberOf(pdfInteger(3)), numberOf(pdfReal(0.5)), numberOf(pdfReal(mm(1))), numberOf(pdfName('A')), numberOf(undefined)]).toStrictEqual([
      3,
      0.5,
      360 / 127,
      undefined,
      undefined,
    ]);
  });

  it('reads every byte of a text longer than one chunk as its character, in order', () => {
    expect([0, 1, 4095, 4096, 4097, 8193].map(length => latin1(cycledBytes(length)) === cycledText(length))).toStrictEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});
