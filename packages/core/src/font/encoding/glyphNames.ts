import { MAX_TO_UNICODE_UNITS } from '../cmap/parseCMap.ts';

import { ADOBE_GLYPH_LIST, ZAPF_DINGBATS_GLYPH_LIST } from './adobeGlyphList.ts';
import { LATIN_PDF_DOC_CODES, pdfDocEncodingUnicode } from './simpleEncodings.ts';

const UPPER_HEX = /^[0-9A-F]+$/u;

const isScalar = (value: number): boolean => (value >= 0 && value <= 0xd7_ff) || (value >= 0xe0_00 && value <= 0x10_ff_ff);

// Adobe Glyph List Specification, section 2: "if the component is of the form ‘uni’ … followed by a sequence of uppercase hexadecimal digits …, if the length of that sequence is a multiple of four, and if each group of four digits represents a value in the ranges 0000 through D7FF or E000 through FFFF, then interpret each as a Unicode scalar value".
// Every group is checked, but the text stops at MAX_TO_UNICODE_UNITS characters, each one code unit.
const uniText = (digits: string): string | undefined => {
  if (digits.length === 0 || digits.length % 4 !== 0 || !UPPER_HEX.test(digits)) {
    return undefined;
  }
  let text = '';
  for (let index = 0; index < digits.length; index += 4) {
    const value = Number.parseInt(digits.slice(index, index + 4), 16);
    if (!isScalar(value)) {
      return undefined;
    }
    if (text.length < MAX_TO_UNICODE_UNITS) {
      text += String.fromCodePoint(value);
    }
  }
  return text;
};

// "if the component is of the form ‘u’ … followed by a sequence of four to six uppercase hexadecimal digits …, and those digits represents a value in the ranges 0000 through D7FF or E000 through 10FFFF, then interpret it as a Unicode scalar value".
const uText = (digits: string): string | undefined => {
  if (digits.length < 4 || digits.length > 6 || !UPPER_HEX.test(digits)) {
    return undefined;
  }
  const value = Number.parseInt(digits, 16);
  return isScalar(value) ? String.fromCodePoint(value) : undefined;
};

// ISO 32000-1:2008, Annex D: every Latin character name of D.2 has a PDFDocEncoding code, and D.3 gives each code's Unicode value.
// It gives what the Adobe Glyph List gives, so a font that names only these does not have that list parsed.
const latinText = (name: string): string | undefined => {
  const code = LATIN_PDF_DOC_CODES.get(name);
  const unicode = code === undefined ? undefined : pdfDocEncodingUnicode(code);
  return unicode === undefined ? undefined : String.fromCodePoint(unicode);
};

const parseList = (list: string): Map<string, string> =>
  new Map(
    list.split('\n').map(line => {
      const [name = '', values = ''] = line.split(';');
      return [name, String.fromCodePoint(...values.split(' ').map(value => Number.parseInt(value, 16)))];
    }),
  );

// Each list is parsed on its first lookup, so a document without simple fonts does not pay for it.
const lazyList = (list: string): ((component: string) => string | undefined) => {
  let parsed: Map<string, string> | null = null;
  return component => {
    parsed ??= parseList(list);
    return parsed.get(component);
  };
};

const aglText = lazyList(ADOBE_GLYPH_LIST);
const dingbatsText = lazyList(ZAPF_DINGBATS_GLYPH_LIST);

// Section 2: "If the font is Zapf Dingbats (PostScript FontName: ZapfDingbats), and the component is in the ITC Zapf Dingbats Glyph List, then map it to the corresponding character in that list. Otherwise, if the component is in AGL, then map it to the corresponding character in that list."
const componentText = (component: string, zapfDingbats: boolean): string =>
  (zapfDingbats ? dingbatsText(component) : undefined) ??
  latinText(component) ??
  aglText(component) ??
  (component.startsWith('uni') ? uniText(component.slice(3)) : undefined) ??
  (component.startsWith('u') ? uText(component.slice(1)) : undefined) ??
  // "Otherwise, map the component to an empty string."
  '';

/**
 * The text a glyph name stands for, or undefined when it maps to nothing, by the Adobe Glyph List Specification, section 2: "Drop all the characters from the glyph name starting with the first occurrence of a period", "Split the remaining string into a sequence of components, using underscore … as the delimiter", and map each component.
 * A component is mapped by the ITC Zapf Dingbats Glyph List when `fontName` is ZapfDingbats, then by the Latin character set of ISO 32000-1:2008, Annex D, which agrees with the Adobe Glyph List on every name it has, then by the Adobe Glyph List, then by the `uni` and `u` forms.
 * `fontName` is the font's PostScript name without a subset tag.
 * The text is cut to MAX_TO_UNICODE_UNITS code units, one fewer where a surrogate pair straddles the cut, as a ToUnicode destination is, since every code shown under the name carries it (CWE-770).
 */
export const glyphNameText = (name: string, fontName?: string): string | undefined => {
  const zapfDingbats = fontName === 'ZapfDingbats';
  const period = name.indexOf('.');
  const base = period === -1 ? name : name.slice(0, period);
  let text = '';
  for (const component of base.split('_')) {
    text += componentText(component, zapfDingbats);
    if (text.length >= MAX_TO_UNICODE_UNITS) {
      const straddles = (text.codePointAt(MAX_TO_UNICODE_UNITS - 1) ?? 0) > 0xff_ff;
      return text.slice(0, straddles ? MAX_TO_UNICODE_UNITS - 1 : MAX_TO_UNICODE_UNITS);
    }
  }
  return text === '' ? undefined : text;
};
