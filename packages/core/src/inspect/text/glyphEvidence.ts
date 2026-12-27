import { foldText } from './folds.ts';

/** The Unicode `cmap` subtable of a font's embedded TrueType program: the glyph index it maps a code point to, whether it maps some code point to a glyph index, and for a variation sequence its format 14 entry (the OpenType specification's `cmap` chapter). */
export interface EmbeddedCmap {
  /** The glyph index the subtable maps a Unicode code point to, or undefined when it maps it to nothing or to glyph 0. */
  readonly glyph: (codePoint: number) => number | undefined;
  /** Whether the subtable maps some code point to a glyph index, false for glyph 0. The first call builds the set of the glyph indexes mapped, 8,192 bytes, which the cmap keeps. */
  readonly mapsGlyph: (glyphIndex: number) => boolean;
  /** For a variation sequence of format 14: `default` when the base character's own glyph is used, the glyph index of a non-default variant, or undefined when the sequence is not listed. */
  readonly variant: (codePoint: number, selector: number) => number | 'default' | undefined;
}

/** What an embedded cmap says about a drawn glyph: it maps the glyph's text to that glyph, it maps it to another glyph, or it says nothing. */
export type CmapEvidence = { readonly kind: 'confirmed' } | { readonly kind: 'silent' } | { readonly kind: 'disagrees'; readonly expected: number };

/** Whether a code point is a variation selector, U+FE00–U+FE0F or U+E0100–U+E01EF. */
export const isSelector = (codePoint: number): boolean => (codePoint >= 0xfe_00 && codePoint <= 0xfe_0f) || (codePoint >= 0xe_01_00 && codePoint <= 0xe_01_ef);

// The glyph a cmap gives a base character with a variation selector: the variant's own glyph, or the base character's glyph when the sequence uses the default one.
const variantGlyph = (cmap: EmbeddedCmap, base: number, selector: number): number | undefined => {
  const variant = cmap.variant(base, selector);
  return variant === 'default' ? cmap.glyph(base) : variant;
};

/**
 * Checks a drawn glyph against the cmap of its font's program, for text that is one character, optionally followed by one variation selector: the cmap must map it to the glyph drawn.
 * Text of several characters (a ligature's letters) and characters the cmap does not map give no evidence, since a subset's cmap lists only the characters mapped back from its glyphs.
 */
export const cmapEvidence = (cmap: EmbeddedCmap, drawn: number, text: string): CmapEvidence => {
  const codePoints = Array.from(text, character => character.codePointAt(0) ?? 0);
  const [base, selector, ...rest] = codePoints;
  if (base === undefined || rest.length > 0 || (selector !== undefined && !isSelector(selector))) {
    return { kind: 'silent' };
  }
  const expected = selector === undefined ? cmap.glyph(base) : variantGlyph(cmap, base, selector);
  if (expected === undefined) {
    return { kind: 'silent' };
  }
  return expected === drawn ? { kind: 'confirmed' } : { kind: 'disagrees', expected };
};

/** Whether the cmap's format 14 subtable maps a base character with a variation selector to the glyph drawn. */
export const variantConfirmed = (cmap: EmbeddedCmap, drawn: number, [base, selector]: readonly [number, number]): boolean =>
  variantGlyph(cmap, base, selector) === drawn;

// The glyph names the Adobe Glyph List has given two characters: the character its current version gives each name, by the other one. A font may name either character's glyph so, and its ToUnicode may give either.
const SECOND_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ['\u0394', '\u2206'], // Delta
  ['\u03A9', '\u2126'], // Omega
  ['\u021A', '\u0162'], // Tcommaaccent
  ['\u2215', '\u2044'], // fraction
  ['\u00AD', '-'], // hyphen
  ['\u02C9', '\u00AF'], // macron
  ['\u03BC', '\u00B5'], // mu
  ['\u2219', '\u00B7'], // periodcentered
  ['\u00A0', ' '], // space
  ['\u021B', '\u0163'], // tcommaaccent
]);

// A text with each ligature as its letters, each character as the Adobe Glyph List names it and ignored white space left out.
const named = (text: string, whitespace: 'ignore' | 'exact'): string => {
  const characters = Array.from(foldText(text, ['ligatures']).text, character => SECOND_CHARACTERS.get(character) ?? character).join('');
  return whitespace === 'ignore' ? characters.replaceAll(/\p{White_Space}/gu, '') : characters;
};

/**
 * Whether a glyph's ToUnicode text can be the text its glyph name stands for: the same, but for a ligature written as its letters, the two characters one name of the Adobe Glyph List stands for, as WinAnsiEncoding names the codes of a no-break space `space` and of a soft hyphen `hyphen` (ISO 32000-1:2008, D.2, footnotes 5 and 6), and white space where it is ignored.
 */
export const namesText = (toUnicode: string, encodingText: string, whitespace: 'ignore' | 'exact'): boolean =>
  toUnicode === encodingText || named(toUnicode, whitespace) === named(encodingText, whitespace);
