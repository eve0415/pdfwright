import type { ParseReason } from '../../error/parseError.ts';

import { ParseError } from '../../error/parseError.ts';
import { MAX_UNITS_PER_EM, MIN_UNITS_PER_EM } from '../trueType/glyphBounds.ts';
import { sfntReader } from '../trueType/sfnt.ts';

// The readers below take one table's bytes each and report a problem inside a table with the byte offset in that table, after inflating for a WOFF file.

const signed = (value: number): number => (value >= 32_768 ? value - 65_536 : value);

/** A table an OpenType font needs for glyph mapping, metrics and outlines; its absence throws ParseError with the reason `font-missing-` and its tag. */
export type RequiredTable = 'CFF ' | 'cmap' | 'glyf' | 'head' | 'hhea' | 'hmtx' | 'loca' | 'maxp';

const REQUIRED = {
  'CFF ': 'font-missing-cff',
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

// OpenType 1.9.1, maxp: a font with TrueType outlines has version 1.0, 32 bytes long, and "fonts with CFF data must use Version 0.5 of this table", 6 bytes long; numGlyphs is at 4 in both. Glyph 0 is .notdef, so a font has at least one glyph.
export const readGlyphCount = (table: Uint8Array, outlines: 'truetype' | 'cff'): number => {
  need('maxp', table, 6);
  const version = sfntReader(table).u32(0);
  if (outlines === 'cff' && version !== 0x00_00_50_00) {
    throw invalid('the maxp table is not version 0.5, which CFF outlines use', 0);
  }
  if (outlines === 'truetype' && version !== 0x00_01_00_00) {
    throw invalid('the maxp table is not version 1.0, which TrueType outlines use', 0);
  }
  need('maxp', table, outlines === 'cff' ? 6 : 32);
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

/** A glyph’s vertical advance, top side bearing and Y origin in font units. */
export interface OpenTypeVerticalMetrics {
  /** Unsigned `vmtx` advanceHeight, measured downward from the vertical origin. */
  readonly advanceHeight: number;
  /** Signed `vmtx` topSideBearing. */
  readonly topSideBearing: number;
  /** The Y coordinate of the vertical origin, measured upward from the horizontal baseline, or undefined when unavailable. */
  readonly originY: number | undefined;
}

const trueTypeYMax = (tables: ReadonlyMap<string, Uint8Array>, longOffsets: boolean): ((glyph: number) => number) => {
  const loca = sfntReader(requiredTable(tables, 'loca'));
  const glyf = sfntReader(requiredTable(tables, 'glyf'));
  // OpenType 1.9.1, loca, offsets: consecutive offsets delimit the glyph; equal offsets mean there is no glyph data.
  const offset = (glyph: number): number => (longOffsets ? loca.u32(4 * glyph) : 2 * loca.u16(2 * glyph));
  return glyph => {
    const start = offset(glyph);
    const end = offset(glyph + 1);
    if (start === end) {
      return 0;
    }
    // OpenType 1.9.1, glyf, Glyph Headers: the 10-byte header holds yMax at 8 for both simple and composite glyphs.
    if (end - start < 10) {
      throw new ParseError('the glyph ends before the end of its header', end, 'font-truncated');
    }
    return signed(glyf.u16(start + 8));
  };
};

const readVerticalOrigins = (table: Uint8Array, glyphCount: number): ((glyph: number) => number) => {
  need('VORG', table, 8);
  const read = sfntReader(table);
  // OpenType 1.9.1, VORG, Table format: read the version 1.0 fields for major version 1.
  // The OpenType Font File, Table Version Numbers, defines minor versions as compatible extensions.
  if (read.u16(0) !== 1) {
    throw invalid('the VORG majorVersion is not 1', 0);
  }
  const defaultOrigin = signed(read.u16(4));
  const count = read.u16(6);
  // OpenType 1.9.1, VORG, vertOriginYMetrics: one record per listed glyphIndex, in strictly increasing order, so numVertOriginYMetrics cannot exceed numGlyphs.
  if (count > glyphCount) {
    throw invalid('VORG numVertOriginYMetrics exceeds numGlyphs', 6);
  }
  need('VORG', table, 8 + 4 * count);
  const origins = new Map<number, number>();
  let previous = -1;
  for (let offset = 8; offset < 8 + 4 * count; offset += 4) {
    const glyph = read.u16(offset);
    if (glyph <= previous || glyph >= glyphCount) {
      throw invalid('VORG glyphIndex is out of order or beyond the last glyph', offset);
    }
    origins.set(glyph, signed(read.u16(offset + 2)));
    previous = glyph;
  }
  // OpenType 1.9.1, VORG, defaultVertOriginY applies when no vertOriginY is listed for that glyphIndex.
  return glyph => origins.get(glyph) ?? defaultOrigin;
};

/** Validates the vertical tables and returns a lookup for glyph IDs from 0 to glyphCount − 1. */
export const readVerticalMetrics = (
  tables: ReadonlyMap<string, Uint8Array>,
  glyphCount: number,
  outlines: 'truetype' | 'cff',
  longOffsets: boolean,
  typoAscender: number | undefined,
  cffYMax: ((glyph: number) => number | undefined) | undefined,
): ((glyph: number) => OpenTypeVerticalMetrics) | undefined => {
  const vhea = tables.get('vhea');
  const vmtx = tables.get('vmtx');
  if (vhea === undefined && vmtx === undefined) {
    return undefined;
  }
  // OpenType 1.9.1, vmtx, Table overview: vertical fonts require both vhea and vmtx.
  if (vhea === undefined || vmtx === undefined) {
    throw invalid('vertical metrics require both vhea and vmtx', 0);
  }
  // OpenType 1.9.1, vhea: version 1.0 and 1.1 each have 36 bytes, with numOfLongVerMetrics at 34.
  need('vhea', vhea, 36);
  const header = sfntReader(vhea);
  const version = header.u32(0);
  if (version !== 0x00_01_00_00 && version !== 0x00_01_10_00) {
    throw invalid('the vhea table is not version 1.0 or 1.1', 0);
  }
  const count = header.u16(34);
  if (count === 0 || count > glyphCount) {
    throw invalid('vhea numOfLongVerMetrics is not from 1 to numGlyphs', 34);
  }
  // OpenType 1.9.1, vmtx, vMetrics and topSideBearings: numOfLongVerMetrics pairs of advanceHeight and topSideBearing, then one bearing per remaining glyph.
  const bearings = 4 * count;
  need('vmtx', vmtx, bearings + 2 * (glyphCount - count));
  const metrics = sfntReader(vmtx);
  // OpenType 1.9.1, VORG, Overview: ignore VORG in fonts with TrueType outlines.
  const vorg = outlines === 'cff' ? tables.get('VORG') : undefined;
  const verticalOrigin = vorg === undefined ? undefined : readVerticalOrigins(vorg, glyphCount);
  const yMax = outlines === 'truetype' ? trueTypeYMax(tables, longOffsets) : cffYMax;
  return glyph => {
    // OpenType 1.9.1, vmtx, advanceHeight: the last long record supplies the advance for every remaining glyph.
    const advanceHeight = metrics.u16(4 * Math.min(glyph, count - 1));
    const topSideBearing = signed(metrics.u16(glyph < count ? 4 * glyph + 2 : bearings + 2 * (glyph - count)));
    // OpenType 1.9.1, vmtx, Vertical origin and advance height: without VORG, the origin is yMax plus topSideBearing.
    const fromVorg = verticalOrigin?.(glyph);
    const top = fromVorg === undefined ? yMax?.(glyph) : undefined;
    const originY = top === undefined ? (fromVorg ?? typoAscender) : top + topSideBearing;
    return Object.freeze({ advanceHeight, topSideBearing, originY });
  };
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
// The table is 78 bytes in version 0, 86 in version 1, 96 in versions 2 to 4 and 100 in version 5; the chapter notes that a legacy version 0 table can stop at usLastCharIndex (68 bytes), so only version 0 may be shorter than its fields, and then has no typographic or Windows metrics.
// fsSelection bit 7 (USE_TYPO_METRICS) was defined in version 4, and applications are to ignore bits 7 to 15 in versions 0 to 3.
const os2Length = (version: number): number => {
  if (version === 0) {
    return 68;
  }
  if (version === 1) {
    return 86;
  }
  return version >= 5 ? 100 : 96;
};

export const readOs2 = (table: Uint8Array): Os2Table => {
  need('OS/2', table, 2);
  const read = sfntReader(table);
  const version = read.u16(0);
  need('OS/2', table, os2Length(version));
  return {
    version,
    weightClass: read.u16(4),
    fsType: read.u16(8),
    useTypoMetrics: version >= 4 && (read.u16(62) & 0x80) !== 0,
    typo: table.length >= 78 ? { ascender: signed(read.u16(68)), descender: signed(read.u16(70)), lineGap: signed(read.u16(72)) } : undefined,
    win: table.length >= 78 ? { ascent: read.u16(74), descent: read.u16(76) } : undefined,
    xHeight: version >= 2 ? signed(read.u16(86)) : undefined,
    capHeight: version >= 2 ? signed(read.u16(88)) : undefined,
  };
};

export interface PostTable {
  readonly italicAngle: number;
  readonly isFixedPitch: boolean;
}

// OpenType 1.9.1, post: a 32-byte header in every version, with italicAngle as a 16.16 fixed-point number at 4 and isFixedPitch at 12.
export const readPost = (table: Uint8Array): PostTable => {
  need('post', table, 32);
  const read = sfntReader(table);
  const fixed = read.u32(4);
  return { italicAngle: (fixed >= 0x80_00_00_00 ? fixed - 4_294_967_296 : fixed) / 65_536, isFixedPitch: read.u32(12) !== 0 };
};

export interface NameTable {
  readonly familyName: string | undefined;
  readonly postScriptName: string | undefined;
}

// Windows English (United States) first, then any Windows language, then the Unicode platform, then Macintosh Roman, which is read only when every byte is ASCII.
// OpenType 1.9.1, name, Windows encoding IDs: records for encodings 3, 4 and 5 use code pages 936, 950 and 949, and all other Windows string data is UTF-16BE, so only those three are skipped.
const PREFERENCES = 4;

const preference = (platform: number, encoding: number, language: number): number => {
  if (platform === 3 && encoding !== 3 && encoding !== 4 && encoding !== 5) {
    return language === 0x4_09 ? 0 : 1;
  }
  if (platform === 0) {
    return 2;
  }
  return platform === 1 && encoding === 0 ? 3 : -1;
};

// The string is built one code unit at a time, since a record holds up to 65,535 bytes, too many to pass as arguments at once.
const decodeName = (bytes: Uint8Array, platform: number): string | undefined => {
  let text = '';
  if (platform === 1) {
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index] ?? 0;
      if (byte >= 0x80) {
        return undefined;
      }
      text += String.fromCharCode(byte);
    }
    return text;
  }
  // The Windows and Unicode platforms store UTF-16BE.
  if (bytes.length % 2 !== 0) {
    return undefined;
  }
  for (let index = 0; index < bytes.length; index += 2) {
    text += String.fromCharCode((bytes[index] ?? 0) * 256 + (bytes[index + 1] ?? 0));
  }
  return text;
};

// OpenType 1.9.1, name: version, count and storageOffset, then 12-byte NameRecords of platformID, encodingID, languageID, nameID, length and string offset from storageOffset; name ID 1 is the font family name and name ID 6 the PostScript name.
export const readName = (table: Uint8Array): NameTable => {
  need('name', table, 6);
  const read = sfntReader(table);
  const count = read.u16(2);
  const storage = read.u16(4);
  need('name', table, 6 + 12 * count);
  // The first record of each name ID and preference is the only one decoded, so the work is the records plus at most eight strings, however many records share or repeat a string.
  const first = new Map<number, number>();
  for (let index = 0; index < count; index++) {
    const record = 6 + 12 * index;
    const id = read.u16(record + 6);
    const rank = preference(read.u16(record), read.u16(record + 2), read.u16(record + 4));
    if ((id !== 1 && id !== 6) || rank < 0) {
      continue;
    }
    if (storage + read.u16(record + 10) + read.u16(record + 8) > table.length) {
      throw new ParseError(`name record ${String(index)} runs past the end of the name table`, record + 10, 'font-truncated');
    }
    const key = id * PREFERENCES + rank;
    if (!first.has(key)) {
      first.set(key, record);
    }
  }
  const value = (id: number): string | undefined => {
    for (let rank = 0; rank < PREFERENCES; rank++) {
      const record = first.get(id * PREFERENCES + rank);
      if (record !== undefined) {
        const start = storage + read.u16(record + 10);
        const decoded = decodeName(table.subarray(start, start + read.u16(record + 8)), read.u16(record));
        if (decoded !== undefined) {
          return decoded;
        }
      }
    }
    return undefined;
  };
  return { familyName: value(1), postScriptName: value(6) };
};
