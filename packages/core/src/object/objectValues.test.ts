import { describe, expect, it } from 'vitest';

import { mm } from '../length/length.ts';

import { latin1, nameEquals, nameOf, numberOf, referenceKey } from './objectValues.ts';
import { pdfInteger, pdfName, pdfNameFromBytes, pdfReal, pdfReference, pdfString } from './pdfObject.ts';

// `length` bytes counting up from 0 and wrapping after 250, so that a byte out of place changes the text.
const cycledBytes = (length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => index % 251);
const cycledText = (length: number): string => Array.from({ length }, (_, index) => String.fromCharCode(index % 251)).join('');

describe('object values', () => {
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
    expect([0, 1, 12, 13, 4095, 4096, 4097, 8193].map(length => latin1(cycledBytes(length)) === cycledText(length))).toStrictEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('reads the bytes windows-1252 would map elsewhere as the code points of the same number', () => {
    // WHATWG Encoding Standard, index windows-1252: 0x80 is U+20AC and 0x9F is U+0178 there.
    expect([latin1(Uint8Array.of(0x41, 0x80, 0x9f, 0xff)), nameOf(pdfNameFromBytes(Uint8Array.of(0x82))), nameOf(pdfInteger(1))]).toStrictEqual([
      'A\u0080\u009F\u00FF',
      '\u0082',
      undefined,
    ]);
  });

  it('compares a value with a name by its kind and every byte', () => {
    expect([
      nameEquals(pdfName('Form'), 'Form'),
      nameEquals(pdfName('Font'), 'Form'),
      nameEquals(pdfName('Forms'), 'Form'),
      nameEquals(pdfName('For'), 'Form'),
      nameEquals(pdfString(Uint8Array.of(0x46, 0x6f, 0x72, 0x6d)), 'Form'),
      nameEquals(undefined, 'Form'),
    ]).toStrictEqual([true, false, false, false, false, false]);
  });

  it('gives references a key that keeps the object number and generation apart', () => {
    expect([referenceKey(pdfReference(12, 0)), referenceKey(pdfReference(1, 20))]).toStrictEqual(['12 0', '1 20']);
  });
});
