import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { EncodingTable } from './encoding/simpleEncodings.ts';
import type { Descriptor } from './fontDescriptor.ts';
import type { FontSubtype } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';

import { latin1, nameOf, numberOf, presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { STANDARD_ENCODING, SYMBOL_ENCODING, ZAPF_DINGBATS_ENCODING, namedEncoding } from './encoding/simpleEncodings.ts';
import { withoutSubsetTag } from './fontValues.ts';
import { STANDARD_14 } from './standard14.ts';

const ENCODING = pdfName('Encoding').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const FIRST_CHAR = pdfName('FirstChar').bytes;
const LAST_CHAR = pdfName('LastChar').bytes;
const WIDTHS = pdfName('Widths').bytes;
const BASE_FONT = pdfName('BaseFont').bytes;

/** What the encoding and widths of a simple font are read from. */
export interface SimpleFontInput {
  readonly source: FontSource;
  readonly font: PdfDictionaryEntries;
  readonly subtype: FontSubtype;
  readonly descriptor: Descriptor;
}

/**
 * What selecting a glyph of a font program reads of a simple font's Encoding entry (ISO 32000-1:2008, 9.6.6 and Table 114).
 */
export interface SimpleEncoding {
  /** `mac-roman` and `win-ansi` for those names, `other-name` for any other name, `dictionary` for a dictionary, and `none` without an Encoding or with one of another kind. */
  readonly kind: 'mac-roman' | 'win-ansi' | 'other-name' | 'dictionary' | 'none';
  /** Whether the Encoding is a predefined encoding, or a dictionary over one as its BaseEncoding, so that every code takes its glyph by name. */
  readonly predefined: boolean;
  /** For a dictionary without a predefined BaseEncoding, a bit for each code from 0 to 255 that its Differences array names, code c at bit c & 7 of byte c >> 3; undefined where it names none. */
  readonly named: Uint8Array | undefined;
}

const hasCode = (codes: Uint8Array | undefined, code: number): boolean => ((codes?.[code >> 3] ?? 0) & (1 << (code & 7))) !== 0;

/**
 * Whether a code from 0 to 255 takes its glyph in an embedded program by the name the font's encoding gives it, rather than through the program's built-in encoding.
 * ISO 32000-1:2008, 9.6.6.1 and Table 114: the built-in encoding applies when the font has no Encoding, an Encoding name that is not predefined, or an encoding dictionary without a predefined BaseEncoding, the last but for the codes its Differences array names.
 */
export const takesName = ({ predefined, named }: SimpleEncoding, code: number): boolean => predefined || hasCode(named, code);

/** A simple font's glyph names by code, what its Encoding gives a font program's glyph selection, what its Differences array gives, and the damage found reading its Encoding. */
export interface SimpleGlyphNames {
  readonly names: EncodingTable;
  readonly encoding: SimpleEncoding;
  /** The names the Differences array gives, counting those at codes outside 0 to 255, which name no code. */
  readonly differences: number;
  /** Whether the Differences array gives at least one name and every name it gives is `g` followed by uppercase hexadecimal digits, the names of glyph indices. */
  readonly glyphIndexNames: boolean;
  /** The names the Differences array gives that name a code in `names`, a string made for the font each, and their characters. */
  readonly kept: { readonly names: number; readonly characters: number };
  readonly problems: ReadonlyArray<string>;
}

/**
 * The encoding a font program has built in, as far as it is known without reading the program: the Symbol and ZapfDingbats encodings of Annex D.5 and D.6 for those fonts, StandardEncoding for a nonsymbolic Type 1 font and for the other standard 14 fonts, and nothing otherwise.
 * ISO 32000-1:2008, 9.6.6.2: "A Type 1 font’s built-in encoding shall be defined by an Encoding array that is part of the font program", which pdfwright does not parse.
 */
const builtInEncoding = (
  subtype: FontSubtype,
  baseFont: string | undefined,
  descriptor: Pick<Descriptor, 'dictionary' | 'nonsymbolic'>,
): EncodingTable | undefined => {
  if (subtype === 'Type3') {
    return undefined;
  }
  const name = baseFont === undefined ? undefined : withoutSubsetTag(baseFont);
  if (subtype !== 'TrueType' && name === 'Symbol') {
    return SYMBOL_ENCODING;
  }
  if (subtype !== 'TrueType' && name === 'ZapfDingbats') {
    return ZAPF_DINGBATS_ENCODING;
  }
  const standard14 = descriptor.dictionary === undefined && baseFont !== undefined && STANDARD_14.has(baseFont);
  return descriptor.nonsymbolic || standard14 ? STANDARD_ENCODING : undefined;
};

/**
 * Whether a font is a Type 1 font named as one of the standard 14 fonts (ISO 32000-1:2008, 9.6.2.2) whose built-in encoding `builtInEncoding` knows from Annex D, so that its glyph names (`simpleGlyphNames`) give that encoding wherever the font defers to its built-in encoding (9.6.6.1, Table 114): the Symbol encoding (D.5) for Symbol, the ZapfDingbats encoding (D.6) for ZapfDingbats and StandardEncoding for the others (9.6.6.2).
 * A font outside the standard 14 is not one, although `builtInEncoding` gives a nonsymbolic one StandardEncoding.
 */
export const knownStandardEncoding = (
  subtype: FontSubtype,
  baseFont: string | undefined,
  descriptor: Pick<Descriptor, 'dictionary' | 'nonsymbolic'>,
): boolean =>
  subtype === 'Type1' && baseFont !== undefined && STANDARD_14.has(withoutSubsetTag(baseFont)) && builtInEncoding(subtype, baseFont, descriptor) !== undefined;

// The codes of a simple font, single bytes (ISO 32000-1:2008, 9.6.1).
const CODES = 256;

const GLYPH_INDEX_NAME = /^g[0-9A-F]+$/u;

// ISO 32000-1:2008, 9.6.6.1: "Each code shall be the first index in a sequence of character codes to be changed. The first character name after the code becomes the name corresponding to that code. Subsequent names replace consecutive code indices until the next code appears in the array or the array ends."
interface AppliedDifferences {
  readonly listed: number;
  readonly glyphIndexNames: boolean;
  // A bit for each code from 0 to 255 the array names (SimpleEncoding `named`).
  readonly named: Uint8Array | undefined;
  readonly problem: string | undefined;
}

// Reading the array charges the operation 1 for each entry and 1 for each byte of the names it gives, and keeps a count of names and of damaged entries, not the entries themselves.
const applyDifferences = (source: FontSource, value: PdfDictionaryEntries, names: Array<string | undefined>): AppliedDifferences => {
  const differences = presentValue(source.objects.deref(value.get(DIFFERENCES)));
  if (differences === undefined) {
    return { listed: 0, glyphIndexNames: false, named: undefined, problem: undefined };
  }
  if (differences.kind !== 'array') {
    return { listed: 0, glyphIndexNames: false, named: undefined, problem: 'the Differences entry is not an array' };
  }
  const meter = currentMeter();
  meter.charge(differences.items.length);
  let listed = 0;
  let glyphIndexNames = true;
  let damaged = 0;
  let named: Uint8Array | undefined;
  let code: number | undefined;
  for (const item of differences.items) {
    const resolved = source.objects.deref(item);
    if (resolved?.kind === 'integer') {
      code = resolved.value;
    } else if (resolved?.kind === 'name' && code !== undefined) {
      meter.charge(resolved.bytes.length);
      const name = latin1(resolved.bytes);
      listed++;
      glyphIndexNames &&= GLYPH_INDEX_NAME.test(name);
      if (code >= 0 && code <= 255) {
        names[code] = name;
        named ??= new Uint8Array(CODES / 8);
        named[code >> 3] = (named[code >> 3] ?? 0) | (1 << (code & 7));
      }
      code++;
    } else {
      damaged++;
    }
  }
  const problem =
    damaged === 0
      ? undefined
      : `the Differences array holds ${String(damaged)} ${damaged === 1 ? 'value that is' : 'values that are'} not a code or a name after a code`;
  return { listed, glyphIndexNames: glyphIndexNames && listed > 0, named, problem };
};

/**
 * A simple font's glyph name for each code, by ISO 32000-1:2008, 9.6.6: an Encoding name selects a predefined encoding; an encoding dictionary applies Differences to its BaseEncoding, or to the implicit base Table 114 describes; without an Encoding the font's built-in encoding applies.
 * A Type 3 font's names come from its Encoding alone (9.6.6.3). A nonsymbolic TrueType font's undefined entries are filled from StandardEncoding (9.6.6.4).
 */
export const simpleGlyphNames = ({ source, font, subtype, descriptor }: SimpleFontInput): SimpleGlyphNames => {
  const problems: Array<string> = [];
  const baseFont = nameOf(source.objects.deref(font.get(BASE_FONT)));
  const builtIn = builtInEncoding(subtype, baseFont, descriptor);
  const encoding = presentValue(source.objects.deref(font.get(ENCODING)));
  let base: EncodingTable | undefined = builtIn;
  let differences = 0;
  let glyphIndexNames = false;
  const kept = { names: 0, characters: 0 };
  const names: Array<string | undefined> = Array.from<string | undefined>({ length: 256 });
  let selected: SimpleEncoding = { kind: 'none', predefined: false, named: undefined };
  if (encoding?.kind === 'name') {
    const name = latin1(encoding.bytes);
    const predefined = namedEncoding(name);
    base = predefined ?? builtIn;
    if (predefined === undefined) {
      problems.push(`the Encoding name ${name} is not a predefined encoding`);
    }
    const kind = name === 'MacRomanEncoding' ? 'mac-roman' : name === 'WinAnsiEncoding' ? 'win-ansi' : 'other-name';
    selected = { kind, predefined: predefined !== undefined, named: undefined };
  } else if (encoding?.kind === 'dictionary') {
    const baseName = nameOf(source.objects.deref(encoding.entries.get(BASE_ENCODING)));
    const named = baseName === undefined ? undefined : namedEncoding(baseName);
    if (baseName !== undefined && named === undefined) {
      problems.push(`the BaseEncoding name ${baseName} is not a predefined encoding`);
    }
    base = named ?? builtIn;
    for (const [code, name] of (base ?? []).entries()) {
      names[code] = name;
    }
    const applied = applyDifferences(source, encoding.entries, names);
    differences = applied.listed;
    glyphIndexNames = applied.glyphIndexNames;
    for (let code = 0; code < CODES; code++) {
      if (hasCode(applied.named, code)) {
        kept.names++;
        kept.characters += names[code]?.length ?? 0;
      }
    }
    selected = { kind: 'dictionary', predefined: named !== undefined, named: named === undefined ? applied.named : undefined };
    if (applied.problem !== undefined) {
      problems.push(applied.problem);
    }
    base = undefined;
  } else if (encoding !== undefined) {
    problems.push('the Encoding entry is not a name or a dictionary');
  }
  if (base !== undefined) {
    for (const [code, name] of base.entries()) {
      names[code] = name;
    }
  }
  // 9.6.6.4: "Finally, any undefined entries in the table shall be filled using StandardEncoding."
  if (subtype === 'TrueType' && descriptor.nonsymbolic) {
    for (const [code, name] of STANDARD_ENCODING.entries()) {
      names[code] ??= name;
    }
  }
  return { names, encoding: selected, differences, glyphIndexNames, kept, problems };
};

/** A simple font's width for each code in glyph space, undefined for a code whose width is unknown, the number of Widths entries it keeps, the largest of them without its sign, 0 for none, and the damage found reading them; the whole is undefined when the font gives no widths. */
export type SimpleWidths =
  | { readonly width: (code: number) => number | undefined; readonly entries: number; readonly widest: number; readonly problems: ReadonlyArray<string> }
  | undefined;

/**
 * Widths from FirstChar, LastChar and Widths (Table 111): "For character codes outside the range FirstChar to LastChar, the value of MissingWidth from the FontDescriptor entry for this font shall be used"; for a Type 3 font "the width shall be 0" there (Table 112).
 * Only the widths of codes 0 to 255, the "single-byte character codes" that select a simple font's glyphs (9.6.1), are read and kept, none when FirstChar is not an integer.
 * An item that is not a number gives its code no width, so that the code takes what a code outside the range takes, and a FirstChar that is absent or not a number is taken as 0, as other readers take it; each is a problem. A font none of whose codes has a width that is a number gives no widths.
 * `standard`, the widths of a standard 14 font's own metrics by code, takes the place of those guesses: such a font gives no widths when FirstChar is absent or not a number or Widths holds no item for a code, so that its metrics are used whole, and a code whose item is not a number takes its width from them, without a problem, before MissingWidth.
 */
export const simpleWidths = ({ source, font, subtype, descriptor }: SimpleFontInput, standard?: (code: number) => number | undefined): SimpleWidths => {
  const array = source.objects.deref(font.get(WIDTHS));
  if (array?.kind !== 'array') {
    return undefined;
  }
  const firstChar = numberOf(source.objects.deref(font.get(FIRST_CHAR)));
  const first = firstChar ?? 0;
  const lastChar = numberOf(source.objects.deref(font.get(LAST_CHAR))) ?? Number.POSITIVE_INFINITY;
  const last = Math.min(lastChar, first + array.items.length - 1);
  const outside = subtype === 'Type3' ? 0 : descriptor.missingWidth;
  const start = Math.max(0, -first);
  const kept = Number.isInteger(first) ? array.items.slice(start, Math.max(start, CODES - first)).map(item => numberOf(source.objects.deref(item))) : [];
  const useless = kept.every(width => width === undefined);
  if (standard === undefined ? kept.length > 0 && useless : firstChar === undefined || useless) {
    return undefined;
  }
  const problems = firstChar === undefined ? ['the font has Widths but no FirstChar, which is taken as 0'] : [];
  const damaged = kept.filter((width, index) => {
    const code = first + start + index;
    return width === undefined && code <= last && standard?.(code) === undefined;
  }).length;
  if (damaged > 0) {
    problems.push(
      `the Widths array holds ${String(damaged)} ${damaged === 1 ? 'item that is not a number' : 'items that are not numbers'} for codes the font has`,
    );
  }
  return {
    width: code => (code >= first && code <= last ? (kept[code - first - start] ?? standard?.(code) ?? outside) : outside),
    entries: kept.length,
    widest: kept.reduce<number>((most, width) => Math.max(most, Math.abs(width ?? 0)), 0),
    problems,
  };
};
