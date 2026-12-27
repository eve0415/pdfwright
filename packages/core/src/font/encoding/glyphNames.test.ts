import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ADOBE_GLYPH_LIST } from './adobeGlyphList.ts';
import { glyphNameText } from './glyphNames.ts';
import { LATIN_PDF_DOC_CODES, MAC_EXPERT_ENCODING, SYMBOL_ENCODING, ZAPF_DINGBATS_ENCODING } from './simpleEncodings.ts';

// The names in a list that map to no text.
const unmapped = (names: ReadonlyArray<string | undefined>, font?: string): Array<string | undefined> =>
  names.filter(name => name !== undefined && glyphNameText(name, font) === undefined);

describe('glyph names', () => {
  it('maps the Latin names of D.2 through their PDFDocEncoding codes and D.3', () => {
    const names = ['A', 'space', 'quotesingle', 'Euro', 'fi', 'minus', 'Lslash', 'ydieresis'];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(['A', ' ', "'", '€', 'ﬁ', '−', 'Ł', 'ÿ']);
  });

  it('gives every Latin name of D.2 the text the Adobe Glyph List gives it', () => {
    const list = new Map(
      ADOBE_GLYPH_LIST.split('\n').map(line => {
        const [name = '', values = ''] = line.split(';');
        return [name, String.fromCodePoint(...values.split(' ').map(value => Number.parseInt(value, 16)))];
      }),
    );
    const names = [...LATIN_PDF_DOC_CODES.keys()];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(names.map(name => list.get(name)));
  });

  it('follows the uni and u examples of the Adobe Glyph List specification, section 3', () => {
    const names = ['uni20AC0308', 'u1040C', 'uniD801DC0C', 'uni20ac', 'foo', '.notdef'];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(['€̈', '\u{1040C}', undefined, undefined, undefined, undefined]);
  });

  it('maps names by the Adobe Glyph List, including multi-character entries and the Lcommaaccent example of section 3', () => {
    const names = ['Lcommaaccent', 'alpha', 'arrowvertex', 'dalethatafpatah', 'Lcommaaccent_uni20AC0308_u1040C.alternate'];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(['\u013B', '\u03B1', '\uF8E6', '\u05D3\u05B2', '\u013B\u20AC\u0308\u{1040C}']);
  });

  it('maps ZapfDingbats names by the ITC Zapf Dingbats Glyph List only in the ZapfDingbats font', () => {
    expect([
      glyphNameText('a1'),
      glyphNameText('a1', 'ZapfDingbats'),
      glyphNameText('a120', 'ZapfDingbats'),
      glyphNameText('space', 'ZapfDingbats'),
    ]).toStrictEqual([undefined, '\u2701', '\u2460', ' ']);
  });

  it('maps every name of the Symbol, ZapfDingbats and expert encodings of Annex D', () => {
    expect([
      unmapped(SYMBOL_ENCODING),
      unmapped(ZAPF_DINGBATS_ENCODING, 'ZapfDingbats'),
      unmapped(MAC_EXPERT_ENCODING),
      unmapped([...LATIN_PDF_DOC_CODES.keys()]),
    ]).toStrictEqual([[], [], [], []]);
  });

  it("keeps at most 512 UTF-16 code units of a name's text, cutting before a pair that straddles the limit", () => {
    const at = 'A'.repeat(511);
    const letters = '_A'.repeat(511).slice(1);
    const names = [
      `uni${'0041'.repeat(511)}0042`,
      `uni${'0041'.repeat(511)}00420043`,
      `${letters}_B`,
      `${letters}_B_C`,
      `${letters}_u1F600`,
      `${letters}_uni00420043`,
      `${letters.slice(2)}_u1F600`,
      `${letters.slice(2)}_u1F600_B`,
    ];
    expect(names.map(name => glyphNameText(name))).toStrictEqual([
      `${at}B`,
      `${at}B`,
      `${at}B`,
      `${at}B`,
      at,
      `${at}B`,
      `${at.slice(1)}\u{1F600}`,
      `${at.slice(1)}\u{1F600}`,
    ]);
  });

  it('maps a uni name with a surrogate past the 512th group to nothing', () => {
    expect(glyphNameText(`uni${'0041'.repeat(600)}D800`)).toBeUndefined();
  });

  it('drops the suffix after the first period and joins the components between underscores', () => {
    const names = ['a.sc', 'f_f_i', 'f_f_i.liga', 'A_foo', 'uni0041.alt.2'];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(['a', 'ffi', 'ffi', 'A', 'A']);
  });

  it('reads u with four to six uppercase digits up to U+10FFFF, outside the surrogates', () => {
    const names = ['u0041', 'u1F600', 'u10FFFF', 'u110000', 'uD800', 'u041', 'u1000000', 'uniE000'];
    expect(names.map(name => glyphNameText(name))).toStrictEqual(['A', '\u{1F600}', '\u{10FFFF}', undefined, undefined, undefined, undefined, '\uE000']);
  });

  it.each([
    ['uniD7FF', '\uD7FF'],
    ['uniDFFF', undefined],
    ['uni004', undefined],
    ['uni', undefined],
    ['u1f600', undefined],
  ])('reads the glyph name %s at the edges of the uni and u forms', (name, text) => {
    // Adobe Glyph List Specification, section 2: each group of four digits must lie in "0000 through D7FF or E000 through FFFF", and the digits are uppercase.
    expect(glyphNameText(name)).toBe(text);
  });

  it('maps a name the ITC Zapf Dingbats Glyph List lacks by the Adobe Glyph List in the ZapfDingbats font', () => {
    expect(glyphNameText('alpha', 'ZapfDingbats')).toBe('\u03B1');
  });
});

const hexDigits = (value: number, width: number): string => value.toString(16).toUpperCase().padStart(width, '0');

describe('properties', () => {
  const scalar = fc.oneof(fc.integer({ min: 0, max: 0xd7_ff }), fc.integer({ min: 0xe0_00, max: 0x10_ff_ff }));
  const bmpScalar = fc.oneof(fc.integer({ min: 0, max: 0xd7_ff }), fc.integer({ min: 0xe0_00, max: 0xff_ff }));

  it('reads uni followed by four digits as the scalar value they give, for every value in the Basic Multilingual Plane', async () => {
    await fc.assert(
      fc.property(bmpScalar, value => {
        expect(glyphNameText(`uni${hexDigits(value, 4)}`)).toBe(String.fromCodePoint(value));
      }),
    );
  });

  it('reads u followed by four to six digits as the scalar value they give', async () => {
    await fc.assert(
      fc.property(scalar, fc.integer({ min: 4, max: 6 }), (value, width) => {
        expect(glyphNameText(`u${hexDigits(value, width)}`)).toBe(String.fromCodePoint(value));
      }),
    );
  });
});
