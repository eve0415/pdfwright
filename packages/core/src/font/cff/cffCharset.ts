import type { CffLayout } from './cffTable.ts';

import { ParseError } from '../../error/parseError.ts';
import { latin1 } from '../../object/objectValues.ts';
import { STANDARD_ENCODING } from '../encoding/simpleEncodings.ts';

import { CFF_STANDARD_STRINGS } from './cffStandardStrings.ts';
import { objectAt } from './cffTable.ts';

// The charset and Encoding of a CFF font (Adobe Technical Note #5176, 12 and 13), read from a table whose structure checkCffTable has checked; each offset and count is checked again here, and every offset a ParseError reports is in the table.

const CHARSET = 15;
const ENCODING = 16;

const byteAt = (table: Uint8Array, offset: number): number => table[offset] ?? 0;

const card16 = (table: Uint8Array, offset: number): number => byteAt(table, offset) * 256 + byteAt(table, offset + 1);

const truncated = (what: string, offset: number): ParseError => new ParseError(`${what} runs past the end of the CFF table`, offset, 'font-truncated');

/** Why a charset or Encoding is not read: the font names one of the predefined Expert or ExpertSubset charsets, or the predefined Expert encoding, whose tables pdfwright does not hold. */
export interface CffPredefinedExpert {
  readonly kind: 'predefined-expert';
  readonly detail: string;
}

/** A CFF font's charset: the identifier of each glyph, a SID in a name-keyed font and a CID in a CID-keyed one, and the glyph an identifier or, in a name-keyed font, a glyph name selects. */
export interface CffCharset {
  readonly kind: 'charset';
  readonly glyphCount: number;
  /** The glyph's SID or CID: 0 for glyph 0, .notdef, and undefined past the glyph count. */
  readonly identifier: (glyph: number) => number | undefined;
  /** The first glyph whose SID or CID is `identifier`, or undefined when no glyph has it. */
  readonly glyphOf: (identifier: number) => number | undefined;
  /** In a name-keyed font, the first glyph whose SID names `name`; undefined for a name no glyph has and in a CID-keyed font. */
  readonly glyphNamed: (name: string) => number | undefined;
}

const STANDARD_SIDS: ReadonlyMap<string, number> = new Map(CFF_STANDARD_STRINGS.map((name, sid) => [name, sid] as const));

/**
 * Reads the charset of a font whose table `checkCffTable` laid out (Adobe Technical Note #5176, 13): offset 0 is the predefined ISOAdobe charset, whose glyph i has SID i; offsets 1 and 2, the predefined Expert and ExpertSubset charsets, are not read in a name-keyed font; in a CID-keyed font, whose CIDs a predefined charset does not give, any of the three gives glyph i the CID i; any other offset holds format 0, a Card16 identifier for each glyph after .notdef, or format 1 or 2, ranges of a Card16 first identifier and a Card8 or Card16 count of the identifiers that follow it, read until every glyph is covered, a last range that runs past the last glyph being cut there.
 * A glyph name is the standard string of a SID below 391, else String INDEX object SID − 391, and a glyph whose SID is past the last string has none.
 * The work is one read of each identifier or range and, for a name-keyed font, of each string a glyph names; it keeps an identifier for each glyph and a map back from each identifier and each name. A charset that runs past the table or a range past identifier 65,535 throws ParseError with reason `font-truncated` or `font-invalid`.
 */
export const readCffCharset = (table: Uint8Array, layout: CffLayout): CffCharset | CffPredefinedExpert => {
  const glyphCount = layout.charStrings.count;
  const offset = layout.topDict.get(CHARSET)?.operands[0] ?? 0;
  // Adobe Technical Note #5176, 13: "CID fonts must not use" the predefined charsets; one that does, or names none, which a lenient reading of the table lets through, gives no CID but the glyph's index.
  const identity = offset === 0 || (layout.keying === 'cid' && offset <= 2);
  if (!identity && offset <= 2) {
    return { kind: 'predefined-expert', detail: `the font names the predefined ${offset === 1 ? 'Expert' : 'ExpertSubset'} charset` };
  }
  const identifiers = new Uint16Array(glyphCount);
  if (identity) {
    for (let glyph = 1; glyph < glyphCount; glyph++) {
      identifiers[glyph] = glyph;
    }
  } else {
    const format = byteAt(table, offset);
    if (offset >= table.length) {
      throw truncated('the charset', offset);
    }
    if (format === 0) {
      if (offset + 1 + 2 * (glyphCount - 1) > table.length) {
        throw truncated('the charset', offset);
      }
      for (let glyph = 1; glyph < glyphCount; glyph++) {
        identifiers[glyph] = card16(table, offset + 1 + 2 * (glyph - 1));
      }
    } else if (format === 1 || format === 2) {
      const width = format === 1 ? 1 : 2;
      let glyph = 1;
      let field = offset + 1;
      while (glyph < glyphCount) {
        if (field + 2 + width > table.length) {
          throw truncated('the charset', field);
        }
        const first = card16(table, field);
        // A last range may run past the last glyph; only the identifiers of glyphs the font has count.
        const used = Math.min(width === 1 ? byteAt(table, field + 2) : card16(table, field + 2), glyphCount - glyph - 1);
        if (first + used > 0xff_ff) {
          throw new ParseError(`a charset range from ${String(first)} runs past identifier 65535`, field, 'font-invalid');
        }
        for (let step = 0; step <= used; step++) {
          identifiers[glyph++] = first + step;
        }
        field += 2 + width;
      }
    } else {
      throw new ParseError(`charset format ${String(format)} is not 0, 1 or 2`, offset, 'font-invalid');
    }
  }
  const glyphs = new Map<number, number>();
  for (let glyph = glyphCount - 1; glyph >= 0; glyph--) {
    glyphs.set(identifiers[glyph] ?? 0, glyph);
  }
  let names: ReadonlyMap<string, number> | undefined;
  // Built on the first lookup by name: each glyph's SID read as its name, the first glyph winning.
  const namesOf = (): ReadonlyMap<string, number> => {
    if (names !== undefined) {
      return names;
    }
    const built = new Map<string, number>();
    for (let glyph = 0; glyph < glyphCount; glyph++) {
      const sid = identifiers[glyph] ?? 0;
      // A charset can give any number of glyphs one SID, whose string is read for the first of them only, so that together the strings read are no longer than the String INDEX.
      if (glyphs.get(sid) !== glyph) {
        continue;
      }
      let name = CFF_STANDARD_STRINGS[sid];
      if (name === undefined && sid - CFF_STANDARD_STRINGS.length < layout.strings.count) {
        const [start, end] = objectAt(table, layout.strings, sid - CFF_STANDARD_STRINGS.length);
        name = latin1(table.subarray(start, end));
      }
      if (name !== undefined && !built.has(name)) {
        built.set(name, glyph);
      }
    }
    names = built;
    return built;
  };
  return {
    kind: 'charset',
    glyphCount,
    identifier: glyph => (Number.isInteger(glyph) && glyph >= 0 && glyph < glyphCount ? identifiers[glyph] : undefined),
    glyphOf: identifier => glyphs.get(identifier),
    glyphNamed: name => (layout.keying === 'name' ? namesOf().get(name) : undefined),
  };
};

/** A name-keyed CFF font's built-in encoding: the glyph each code from 0 to 255 selects, 0 for a code it does not encode. */
export interface CffEncoding {
  readonly kind: 'encoding';
  readonly glyphs: Uint16Array;
}

/**
 * Reads the built-in encoding of a name-keyed font (Adobe Technical Note #5176, 12): Encoding offset 0, the default, is the predefined Standard encoding, whose codes name the standard strings of StandardEncoding, found through the charset; offset 1, the predefined Expert encoding, is not read; any other offset holds a format byte whose high bit says supplements follow, then format 0, a Card8 count and a code for each glyph from glyph 1, or format 1, a Card8 count of ranges of a first code and a Card8 count of the codes that follow, given to glyphs from glyph 1 on. Supplements are a Card8 count of a code and the SID of the glyph it also selects. Codes given to glyphs past the last glyph are left out.
 * The work is one read of each code, range and supplement. An Encoding that runs past the table, or a format other than 0 or 1, throws ParseError.
 */
export const readCffEncoding = (table: Uint8Array, layout: CffLayout, charset: CffCharset): CffEncoding | CffPredefinedExpert => {
  const offset = layout.topDict.get(ENCODING)?.operands[0] ?? 0;
  const glyphs = new Uint16Array(256);
  if (offset === 1) {
    return { kind: 'predefined-expert', detail: 'the font names the predefined Expert encoding' };
  }
  if (offset === 0) {
    for (const [code, name] of STANDARD_ENCODING.entries()) {
      const sid = name === undefined ? undefined : STANDARD_SIDS.get(name);
      glyphs[code] = (sid === undefined ? undefined : charset.glyphOf(sid)) ?? 0;
    }
    return { kind: 'encoding', glyphs };
  }
  if (offset + 2 > table.length) {
    throw truncated('the Encoding', offset);
  }
  const head = byteAt(table, offset);
  const format = head & 0x7f;
  const count = byteAt(table, offset + 1);
  let field = offset + 2;
  if (format === 0) {
    if (field + count > table.length) {
      throw truncated('the Encoding', offset);
    }
    for (let index = 0; index < count && index + 1 < charset.glyphCount; index++) {
      glyphs[byteAt(table, field + index)] = index + 1;
    }
    field += count;
  } else if (format === 1) {
    if (field + 2 * count > table.length) {
      throw truncated('the Encoding', offset);
    }
    let glyph = 1;
    for (let range = 0; range < count; range++) {
      const first = byteAt(table, field + 2 * range);
      const left = byteAt(table, field + 2 * range + 1);
      for (let step = 0; step <= left && first + step <= 255 && glyph < charset.glyphCount; step++) {
        glyphs[first + step] = glyph++;
      }
    }
    field += 2 * count;
  } else {
    throw new ParseError(`Encoding format ${String(format)} is neither 0 nor 1`, offset, 'font-invalid');
  }
  if ((head & 0x80) !== 0) {
    const supplements = byteAt(table, field);
    if (field + 1 + 3 * supplements > table.length) {
      throw truncated('the Encoding supplements', field);
    }
    for (let index = 0; index < supplements; index++) {
      const at = field + 1 + 3 * index;
      glyphs[byteAt(table, at)] = charset.glyphOf(card16(table, at + 1)) ?? 0;
    }
  }
  return { kind: 'encoding', glyphs };
};
