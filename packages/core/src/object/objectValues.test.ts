import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { mm } from '../length/length.ts';

import { finiteNumbersOf, latin1, latin1Bytes, leadingNumbersOf, nameEquals, nameOf, numberOf, referenceKey, referenceLabel } from './objectValues.ts';
import { pdfArray, pdfInteger, pdfName, pdfNameFromBytes, pdfReal, pdfReference, pdfString } from './pdfObject.ts';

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

  it('writes the text of any bytes back as those bytes', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => 255 - index);
    expect([latin1Bytes(latin1(bytes)), latin1Bytes('')]).toStrictEqual([bytes, new Uint8Array()]);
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
    expect([referenceKey(pdfReference(12, 0)), referenceKey(pdfReference(1, 20)), referenceLabel(pdfReference(1, 20))]).toStrictEqual([
      '12 0',
      '1 20',
      '1 20 R',
    ]);
  });
});

// Resolves a reference to object 1 to the integer 7, counting what it resolves.
const counting = () => {
  const read: Array<PdfDirectObject | undefined> = [];
  const source = {
    objects: {
      deref: (value: PdfDirectObject | undefined): PdfObject | undefined => {
        read.push(value);
        return value?.kind === 'reference' ? pdfInteger(7) : value;
      },
    },
  };
  return { source, read };
};

describe('arrays of finite numbers', () => {
  const array = pdfArray([pdfInteger(1), pdfReference(1, 0), pdfReal(0.5), pdfName('x')]);

  it('reads the leading items alone, references resolved, and nothing after them', () => {
    const { source, read } = counting();
    expect(leadingNumbersOf(source, array, 3)).toStrictEqual([1, 7, 0.5]);
    expect(read).toHaveLength(4);
    expect(leadingNumbersOf(source, array, 4)).toBeUndefined();
    expect([leadingNumbersOf(source, pdfArray([pdfInteger(2)]), 3), leadingNumbersOf(source, pdfInteger(2), 1)]).toStrictEqual([[2], undefined]);
    // A real the reader could not hold as a finite number.
    expect(leadingNumbersOf(source, pdfArray([pdfReal(Number.MAX_VALUE), { kind: 'real', value: Number.POSITIVE_INFINITY }]), 2)).toBeUndefined();
  });

  it('reads an array of exactly the count, and none of the items of one of another length', () => {
    const { source, read } = counting();
    expect([finiteNumbersOf(source, array, 3), finiteNumbersOf(source, array, 5)]).toStrictEqual([undefined, undefined]);
    expect(read).toHaveLength(2);
    expect(finiteNumbersOf(source, pdfArray([pdfInteger(1), pdfInteger(2)]), 2)).toStrictEqual([1, 2]);
  });
});
