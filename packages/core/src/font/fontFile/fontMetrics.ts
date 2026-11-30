import type { ParseReason } from '../../error/parseError.ts';

import { ParseError } from '../../error/parseError.ts';
import { MAX_UNITS_PER_EM, MIN_UNITS_PER_EM } from '../trueType/glyphBounds.ts';
import { sfntReader } from '../trueType/sfnt.ts';

// The readers below take one table's bytes each and report a problem inside a table with the byte offset in that table, after inflating for a WOFF file.

const signed = (value: number): number => (value >= 32_768 ? value - 65_536 : value);

/** A table a TrueType font needs for glyph mapping, metrics and outlines; its absence throws ParseError with the reason `font-missing-` and its tag. */
export type RequiredTable = 'cmap' | 'glyf' | 'head' | 'hhea' | 'hmtx' | 'loca' | 'maxp';

const REQUIRED = {
  cmap: 'font-missing-cmap',
  glyf: 'font-missing-glyf',
  head: 'font-missing-head',
  hhea: 'font-missing-hhea',
  hmtx: 'font-missing-hmtx',
  loca: 'font-missing-loca',
  maxp: 'font-missing-maxp',
} as const satisfies Record<RequiredTable, ParseReason>;

export const requiredTable = (tables: ReadonlyMap<string, Uint8Array>, tag: RequiredTable): Uint8Array => {
  const table = tables.get(tag);
  if (table === undefined) {
    throw new ParseError(`the font has no ${tag} table`, 0, REQUIRED[tag]);
  }
  return table;
};

const need = (tag: string, table: Uint8Array, length: number): void => {
  if (table.length < length) {
    throw new ParseError(`the ${tag} table has ${String(table.length)} bytes, fewer than the ${String(length)} it needs`, table.length, 'font-truncated');
  }
};

const invalid = (message: string, offset: number): ParseError => new ParseError(message, offset, 'font-invalid');

export interface HeadTable {
  readonly unitsPerEm: number;
  readonly bbox: readonly [number, number, number, number];
  readonly longOffsets: boolean;
}

// OpenType 1.9.1, head: magicNumber at 12, unitsPerEm at 18 ("16 to 16384"), xMin, yMin, xMax and yMax at 36 to 42, and indexToLocFormat at 50 (0 for Offset16, 1 for Offset32); the table is 54 bytes.
export const readHead = (table: Uint8Array): HeadTable => {
  need('head', table, 54);
  const read = sfntReader(table);
  if (read.u32(12) !== 0x5f_0f_3c_f5) {
    throw invalid('the head table magicNumber is not 0x5F0F3CF5', 12);
  }
  const unitsPerEm = read.u16(18);
  if (unitsPerEm < MIN_UNITS_PER_EM || unitsPerEm > MAX_UNITS_PER_EM) {
    throw invalid(`unitsPerEm ${String(unitsPerEm)} is not from 16 to 16384`, 18);
  }
  const format = read.u16(50);
  if (format !== 0 && format !== 1) {
    throw invalid(`indexToLocFormat ${String(format)} is neither 0 nor 1`, 50);
  }
  return { unitsPerEm, bbox: [signed(read.u16(36)), signed(read.u16(38)), signed(read.u16(40)), signed(read.u16(42))], longOffsets: format === 1 };
};

// OpenType 1.9.1, maxp: numGlyphs at 4, in both version 0.5 and version 1.0. Glyph 0 is .notdef, so a font has at least one glyph.
export const readGlyphCount = (table: Uint8Array): number => {
  need('maxp', table, 6);
  const count = sfntReader(table).u16(4);
  if (count === 0) {
    throw invalid('maxp numGlyphs is 0', 4);
  }
  return count;
};

export interface HheaTable {
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly longMetrics: number;
}

// OpenType 1.9.1, hhea: ascender, descender and lineGap at 4, 6 and 8, and numberOfHMetrics at 34; the table is 36 bytes.
export const readHhea = (table: Uint8Array, glyphCount: number): HheaTable => {
  need('hhea', table, 36);
  const read = sfntReader(table);
  const longMetrics = read.u16(34);
  if (longMetrics === 0 || longMetrics > glyphCount) {
    throw invalid(`numberOfHMetrics ${String(longMetrics)} is not from 1 to numGlyphs (${String(glyphCount)})`, 34);
  }
  return { ascender: signed(read.u16(4)), descender: signed(read.u16(6)), lineGap: signed(read.u16(8)), longMetrics };
};

/**
 * The advance widths of the hmtx table, decoded once: OpenType 1.9.1, hmtx holds numberOfHMetrics longHorMetric records of advanceWidth and lsb, then a leftSideBearings entry for each remaining glyph.
 * The advance width of the last record applies to every glyph ID at or past numberOfHMetrics.
 */
export const readAdvances = (table: Uint8Array, hhea: HheaTable, glyphCount: number): Uint16Array => {
  need('hmtx', table, 4 * hhea.longMetrics + 2 * (glyphCount - hhea.longMetrics));
  const read = sfntReader(table);
  const advances = new Uint16Array(hhea.longMetrics);
  for (let glyph = 0; glyph < hhea.longMetrics; glyph++) {
    advances[glyph] = read.u16(4 * glyph);
  }
  return advances;
};

// OpenType 1.9.1, loca: numGlyphs + 1 offsets into glyf, as Offset16 values holding half the offset or Offset32 values; they never decrease, and the last one is the length of the glyph data.
export const checkGlyphLocations = (loca: Uint8Array, glyf: Uint8Array, head: HeadTable, glyphCount: number): void => {
  const width = head.longOffsets ? 4 : 2;
  need('loca', loca, width * (glyphCount + 1));
  const read = sfntReader(loca);
  let previous = 0;
  for (let index = 0; index <= glyphCount; index++) {
    const offset = head.longOffsets ? read.u32(4 * index) : 2 * read.u16(2 * index);
    if (offset < previous) {
      throw invalid(`the loca offset of glyph ${String(index)} is below the one before it`, width * index);
    }
    previous = offset;
  }
  if (previous > glyf.length) {
    throw invalid(`the loca table ends at byte ${String(previous)} of a glyf table of ${String(glyf.length)} bytes`, width * glyphCount);
  }
};

export interface Os2Table {
  readonly version: number;
  readonly weightClass: number;
  readonly fsType: number;
  readonly useTypoMetrics: boolean;
  readonly typo: { readonly ascender: number; readonly descender: number; readonly lineGap: number } | undefined;
  readonly win: { readonly ascent: number; readonly descent: number } | undefined;
  readonly xHeight: number | undefined;
  readonly capHeight: number | undefined;
}

// OpenType 1.9.1, OS/2: version at 0, usWeightClass at 4, fsType at 8, fsSelection at 62, sTypoAscender, sTypoDescender and sTypoLineGap at 68 to 72, usWinAscent and usWinDescent at 74 and 76, and, from version 2, sxHeight and sCapHeight at 86 and 88.
// A legacy version 0 table can stop at usLastCharIndex (68 bytes), so each group of fields is read only when the table holds it.
// fsSelection bit 7 (USE_TYPO_METRICS) was defined in version 4, and applications are to ignore bits 7 to 15 in versions 0 to 3.
export const readOs2 = (table: Uint8Array): Os2Table => {
  need('OS/2', table, 68);
  const read = sfntReader(table);
  const version = read.u16(0);
  return {
    version,
    weightClass: read.u16(4),
    fsType: read.u16(8),
    useTypoMetrics: version >= 4 && (read.u16(62) & 0x80) !== 0,
    typo: table.length >= 78 ? { ascender: signed(read.u16(68)), descender: signed(read.u16(70)), lineGap: signed(read.u16(72)) } : undefined,
    win: table.length >= 78 ? { ascent: read.u16(74), descent: read.u16(76) } : undefined,
    xHeight: version >= 2 && table.length >= 90 ? signed(read.u16(86)) : undefined,
    capHeight: version >= 2 && table.length >= 90 ? signed(read.u16(88)) : undefined,
  };
};

export interface PostTable {
  readonly italicAngle: number;
  readonly isFixedPitch: boolean;
}

// OpenType 1.9.1, post: italicAngle as a 16.16 fixed-point number at 4 and isFixedPitch at 12, in every version of the header.
export const readPost = (table: Uint8Array): PostTable => {
  need('post', table, 16);
  const read = sfntReader(table);
  const fixed = read.u32(4);
  return { italicAngle: (fixed >= 0x80_00_00_00 ? fixed - 4_294_967_296 : fixed) / 65_536, isFixedPitch: read.u32(12) !== 0 };
};

export interface NameTable {
  readonly familyName: string | undefined;
  readonly postScriptName: string | undefined;
}

// Windows English (United States) first, then any Windows language, then the Unicode platform, then Macintosh Roman, which is read only when every byte is ASCII.
// Only the Windows encodings that store UTF-16BE are read: Symbol (0), Unicode BMP (1) and Unicode full repertoire (10), not the legacy CJK encodings 2 to 6.
const preference = (platform: number, encoding: number, language: number): number => {
  if (platform === 3 && (encoding === 0 || encoding === 1 || encoding === 10)) {
    return language === 0x4_09 ? 0 : 1;
  }
  if (platform === 0) {
    return 2;
  }
  return platform === 1 && encoding === 0 ? 3 : -1;
};

const decodeName = (bytes: Uint8Array, platform: number): string | undefined => {
  const units: Array<number> = [];
  if (platform === 1) {
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index] ?? 0;
      if (byte >= 0x80) {
        return undefined;
      }
      units.push(byte);
    }
    return String.fromCharCode(...units);
  }
  // The Windows and Unicode platforms store UTF-16BE.
  if (bytes.length % 2 !== 0) {
    return undefined;
  }
  for (let index = 0; index < bytes.length; index += 2) {
    units.push((bytes[index] ?? 0) * 256 + (bytes[index + 1] ?? 0));
  }
  return String.fromCharCode(...units);
};

// OpenType 1.9.1, name: version, count and storageOffset, then 12-byte NameRecords of platformID, encodingID, languageID, nameID, length and string offset from storageOffset; name ID 1 is the font family name and name ID 6 the PostScript name.
export const readName = (table: Uint8Array): NameTable => {
  need('name', table, 6);
  const read = sfntReader(table);
  const count = read.u16(2);
  const storage = read.u16(4);
  need('name', table, 6 + 12 * count);
  const best = new Map<number, { readonly rank: number; readonly value: string }>();
  for (let index = 0; index < count; index++) {
    const record = 6 + 12 * index;
    const id = read.u16(record + 6);
    const rank = preference(read.u16(record), read.u16(record + 2), read.u16(record + 4));
    if ((id !== 1 && id !== 6) || rank < 0 || (best.get(id)?.rank ?? Number.POSITIVE_INFINITY) <= rank) {
      continue;
    }
    const start = storage + read.u16(record + 10);
    const end = start + read.u16(record + 8);
    if (end > table.length) {
      throw new ParseError(`name record ${String(index)} runs past the end of the name table`, record + 10, 'font-truncated');
    }
    const value = decodeName(table.subarray(start, end), read.u16(record));
    if (value !== undefined) {
      best.set(id, { rank, value });
    }
  }
  return { familyName: best.get(1)?.value, postScriptName: best.get(6)?.value };
};
