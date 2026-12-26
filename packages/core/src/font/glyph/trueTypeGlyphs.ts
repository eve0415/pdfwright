import { glyphNameText } from '../encoding/glyphNames.ts';
import { MAC_ROMAN_ENCODING, STANDARD_ENCODING } from '../encoding/simpleEncodings.ts';

// ISO 32000-1:2008, 9.6.6.4: the standard Roman encoding a (1, 0) subtable is read through is Mac OS Roman, which gives these codes to characters MacRomanEncoding (Annex D) leaves out.
const MAC_OS_ROMAN_ADDITIONS = [
  ['notequal', 0xad],
  ['infinity', 0xb0],
  ['lessequal', 0xb2],
  ['greaterequal', 0xb3],
  ['partialdiff', 0xb6],
  ['summation', 0xb7],
  ['product', 0xb8],
  ['pi', 0xb9],
  ['integral', 0xba],
  ['Omega', 0xbd],
  ['radical', 0xc3],
  ['approxequal', 0xc5],
  ['Delta', 0xc6],
  ['lozenge', 0xd7],
  ['Euro', 0xdb],
  ['apple', 0xf0],
] as const;

// A name MacRomanEncoding gives two codes, `space` at 0x20 and 0xCA, takes the first: Mac OS Roman puts the no-break space at 0xCA.
const MAC_OS_ROMAN_CODES: ReadonlyMap<string, number> = new Map(
  [...MAC_ROMAN_ENCODING.flatMap((name, code) => (name === undefined ? [] : [[name, code] as const])), ...MAC_OS_ROMAN_ADDITIONS].toReversed(),
);

// ISO 32000-1:2008, 9.6.6.4: the high bytes of the ranges a (3, 0) subtable's codes lie in, 0x0000 to 0x00FF, 0xF000 to 0xF0FF, 0xF100 to 0xF1FF and 0xF200 to 0xF2FF.
const SYMBOL_RANGES = [0x00_00, 0xf0_00, 0xf1_00, 0xf2_00] as const;

/** A cmap subtable lookup, or undefined when the program has no such subtable. */
export type CmapLookup = ((code: number) => number | undefined) | undefined;

/** What glyph selection in a simple TrueType font reads: the program's (3, 1), (1, 0) and (3, 0) subtables, its other Unicode subtable, (3, 10) or of platform 0, where it has no (3, 1) one, its post names, the descriptor's flags, the font's Encoding entry, and the code with the glyph name the encoding gives it. */
export interface SimpleTrueTypeInput {
  readonly windowsUnicode: CmapLookup;
  readonly otherUnicode: CmapLookup;
  readonly macRoman: CmapLookup;
  readonly windowsSymbol: CmapLookup;
  readonly postNames: () => ReadonlyMap<string, number> | undefined;
  readonly symbolic: boolean;
  readonly nonsymbolic: boolean;
  readonly encoding: 'mac-roman' | 'win-ansi' | 'other-name' | 'dictionary' | 'none';
  readonly code: number;
  readonly name: string | undefined;
}

// The name the font's encoding gives the code, StandardEncoding filling a code the encoding leaves undefined.
const nameOfCode = (input: SimpleTrueTypeInput): string | undefined => input.name ?? STANDARD_ENCODING[input.code];

// The glyph a Unicode subtable maps the value the Adobe Glyph List gives a name to. A name with a suffix after a period, such as `a.sc`, has no entry in the list.
const glyphByUnicodeName = (unicode: CmapLookup, name: string | undefined): number | undefined => {
  if (unicode === undefined || name === undefined || name.includes('.')) {
    return undefined;
  }
  const text = glyphNameText(name);
  const codePoint = text?.codePointAt(0);
  return codePoint !== undefined && text?.length === (codePoint > 0xff_ff ? 2 : 1) ? unicode(codePoint) : undefined;
};

// The glyph a glyph name selects (9.6.6.4): through the Adobe Glyph List and the (3, 1) subtable when the program has one, else through Mac OS Roman and the (1, 0) subtable, and then through the post names.
// A name with an underscore, such as `Q_alt`, has no entry in the list either, but the Adobe Glyph List Specification maps its components to text: the post names, which hold the exact name, go before the character that text gives.
const glyphByName = (input: SimpleTrueTypeInput): number | undefined => {
  const name = nameOfCode(input);
  if (name === undefined) {
    return undefined;
  }
  const posted = name.includes('_') ? input.postNames()?.get(name) : undefined;
  if (posted !== undefined) {
    return posted;
  }
  let glyph: number | undefined;
  if (input.windowsUnicode !== undefined) {
    glyph = glyphByUnicodeName(input.windowsUnicode, name);
  } else if (input.macRoman !== undefined) {
    const code = MAC_OS_ROMAN_CODES.get(name);
    glyph = code === undefined ? undefined : input.macRoman(code);
  }
  return glyph ?? input.postNames()?.get(name);
};

// The glyph a subtable maps the code to in the first of the four ranges that maps it.
const glyphInRanges = (subtable: CmapLookup, code: number): number | undefined => {
  if (subtable === undefined) {
    return undefined;
  }
  for (const high of SYMBOL_RANGES) {
    const glyph = subtable(high + code);
    if (glyph !== undefined) {
      return glyph;
    }
  }
  return undefined;
};

// The glyph the code itself selects (9.6.6.4): through the (3, 0) subtable, else through the (1, 0) subtable.
const glyphByCode = ({ windowsSymbol, macRoman, code }: SimpleTrueTypeInput): number | undefined =>
  windowsSymbol === undefined ? macRoman?.(code) : glyphInRanges(windowsSymbol, code);

/**
 * The glyph a code selects in a simple TrueType font, by ISO 32000-1:2008, 9.6.6.4, or 0, .notdef, when none does.
 * A font whose descriptor sets Symbolic, its Encoding then ignored, or that has neither an Encoding nor the Nonsymbolic flag, selects by the code; a font with the MacRomanEncoding or WinAnsiEncoding name, an encoding dictionary or the Nonsymbolic flag selects by the glyph name its encoding gives the code, StandardEncoding filling a code the encoding leaves undefined.
 * Where that finds no glyph, the clause lets a reader supply a mapping of its choosing: the other of the two ways is tried, then the program's other Unicode subtable with the value the Adobe Glyph List gives the name, then the (3, 1) subtable or that other one with the code as a Unicode value, or in the ranges of a (3, 0) subtable, where some symbolic fonts map their codes to private-use characters.
 */
export const simpleTrueTypeGlyph = (input: SimpleTrueTypeInput): number => {
  const byName = !input.symbolic && (input.encoding === 'mac-roman' || input.encoding === 'win-ansi' || input.encoding === 'dictionary' || input.nonsymbolic);
  const [first, second] = byName ? [glyphByName, glyphByCode] : [glyphByCode, glyphByName];
  const { windowsUnicode, otherUnicode } = input;
  return first(input) ?? second(input) ?? glyphByUnicodeName(otherUnicode, nameOfCode(input)) ?? glyphInRanges(windowsUnicode ?? otherUnicode, input.code) ?? 0;
};
