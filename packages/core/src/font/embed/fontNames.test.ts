import { describe, expect, it } from 'vitest';

import { md5 } from '../../hash/md5.ts';

import { baseFontName, nextTag, subsetTag } from './fontNames.ts';

describe('baseFontName', () => {
  it('keeps printable ASCII other than the delimiters, and cuts the name to 63 bytes', () => {
    expect(baseFontName('Noto Sans[wght]/(Bold)<x>{y}%z#é', undefined)).toBe('NotoSanswghtBoldxyz#');
    expect(baseFontName(`${'A'.repeat(62)}BC`, undefined)).toBe(`${'A'.repeat(62)}B`);
    expect(baseFontName('!~', undefined)).toBe('!~');
  });

  it('falls back to the family name, and to Font when neither name leaves a character', () => {
    expect(baseFontName(undefined, 'Pdfwright Sans')).toBe('PdfwrightSans');
    expect(baseFontName('  ', 'Pdfwright Sans')).toBe('PdfwrightSans');
    expect(baseFontName('ゴシック', '明朝')).toBe('Font');
    expect(baseFontName(undefined, undefined)).toBe('Font');
  });
});

describe('subsetTag', () => {
  it("takes six letters from the first six bytes of the MD5 of the program and the name, each byte's remainder by 26 after A", () => {
    const program = Uint8Array.of(0, 1, 0, 0, 7, 9);
    const digest = md5(Uint8Array.of(0, 1, 0, 0, 7, 9, ...new TextEncoder().encode('Test')));
    const expected = String.fromCodePoint(...[...digest.subarray(0, 6)].map(byte => 0x41 + (byte % 26)));
    expect(subsetTag(program, 'Test', new Set())).toBe(expected);
    expect(subsetTag(program, 'Test2', new Set())).not.toBe(expected);
    expect(subsetTag(Uint8Array.of(0, 1, 0, 0, 7, 8), 'Test', new Set())).not.toBe(expected);
  });

  it('moves a tag another font holds to the next tags in base-26 order, carrying past Z and wrapping after ZZZZZZ', () => {
    const tag = subsetTag(Uint8Array.of(1), 'Test', new Set());
    expect(subsetTag(Uint8Array.of(1), 'Test', new Set([tag]))).toBe(nextTag(tag));
    expect(subsetTag(Uint8Array.of(1), 'Test', new Set([tag, nextTag(tag)]))).toBe(nextTag(nextTag(tag)));
    expect(nextTag('ABCDEF')).toBe('ABCDEG');
    expect(nextTag('ABCDEZ')).toBe('ABCDFA');
    expect(nextTag('AZZZZZ')).toBe('BAAAAA');
    expect(nextTag('ZZZZZZ')).toBe('AAAAAA');
  });
});
