import type { Rectangle } from '../fontModel.ts';

import { ParseError } from '../../error/parseError.ts';

import { findTable, sfntReader } from './sfnt.ts';

// A glyph box wider or taller than this many ems is taken as damage rather than an outline.
const MAX_GLYPH_EMS = 16;

// The OpenType specification's head chapter: unitsPerEm is "Set to a value from 16 to 16384".
export const MIN_UNITS_PER_EM = 16;
export const MAX_UNITS_PER_EM = 16_384;

/** The bounding boxes of the glyphs of an embedded TrueType program, from the headers of its `glyf` entries. */
export interface TrueTypeGlyphBounds {
  readonly unitsPerEm: number;
  /**
   * The glyph's bounding box [xMin yMin xMax yMax] in ems (font units divided by unitsPerEm), as its `glyf` header gives it; `empty` for a glyph without outline data, whose `loca` entry has no length.
   * Undefined for an index past numGlyphs, an entry the `loca` or `glyf` table does not hold, a box whose minimum exceeds its maximum, and a box wider or taller than 16 ems.
   */
  readonly bounds: (glyph: number) => Rectangle | 'empty' | undefined;
}

export type GlyphBoundsReading =
  | { readonly kind: 'bounds'; readonly bounds: TrueTypeGlyphBounds }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string };

const signed = (value: number): number => (value >= 32_768 ? value - 65_536 : value);

/** A `glyf` entry's offset in `glyf`, its numberOfContours, negative for a composite glyph, and its box [xMin yMin xMax yMax] in font units as its header stores it, even with a minimum above its maximum (OpenType 1.9.1, glyf, Glyph Headers), or `empty` for a glyph whose `loca` entry has no length. */
export type TrueTypeGlyphHeader = { readonly offset: number; readonly contours: number; readonly box: Rectangle } | 'empty';

/**
 * Where the `loca` table puts the entry of a glyph in a `glyf` table of `glyfLength` bytes: its start and its end, which is the next glyph's start (OpenType 1.9.1, loca), or the end of the `glyf` table when `loca` ends before it.
 * A glyph whose own start `loca` does not hold throws ParseError with reason `font-truncated` and the offset in `loca`; whether the entry lies inside `glyf` is left to the caller.
 */
export const glyphLocations = (loca: Uint8Array, long: boolean, glyfLength: number): ((glyph: number) => readonly [start: number, end: number]) => {
  const read = sfntReader(loca);
  const width = long ? 4 : 2;
  const offset = (index: number): number => (long ? read.u32(4 * index) : 2 * read.u16(2 * index));
  return glyph => {
    if (width * (glyph + 1) > loca.length) {
      throw new ParseError(`the loca table holds no offset of glyph ${String(glyph)}`, width * glyph, 'font-truncated');
    }
    return [offset(glyph), width * (glyph + 2) > loca.length ? glyfLength : offset(glyph + 1)];
  };
};

/**
 * Reads the headers of `glyf` entries through the `loca` offsets, for a glyph index the caller has checked against numGlyphs.
 * Throws ParseError with reason `font-invalid` for offsets past the `glyf` table or decreasing, and `font-truncated` for a nonempty entry shorter than its 10-byte header; the offset is in `glyf`, or in `loca` for a `loca` table too short to hold the entry's start.
 */
export const glyphHeaders = (loca: Uint8Array, glyf: Uint8Array, long: boolean): ((glyph: number) => TrueTypeGlyphHeader) => {
  const locations = glyphLocations(loca, long, glyf.length);
  const outlines = sfntReader(glyf);
  return glyph => {
    const [start, end] = locations(glyph);
    if (start > glyf.length || end > glyf.length) {
      throw new ParseError(`the loca entry of glyph ${String(glyph)} lies past the end of the glyf table`, Math.min(start, end), 'font-invalid');
    }
    if (end === start) {
      return 'empty';
    }
    if (end < start) {
      throw new ParseError(`the loca entry of glyph ${String(glyph)} ends before it starts`, end, 'font-invalid');
    }
    if (start + 10 > end) {
      throw new ParseError('the glyph ends before the end of its header', end, 'font-truncated');
    }
    const field = (at: number): number => signed(outlines.u16(start + at));
    return { offset: start, contours: field(0), box: [field(2), field(4), field(6), field(8)] };
  };
};

/** Looks up glyph bounds in ems using the font's outline and location tables. */
export const glyphBoxes = (loca: Uint8Array, glyf: Uint8Array, long: boolean, count: number, unitsPerEm: number): TrueTypeGlyphBounds['bounds'] => {
  const header = glyphHeaders(loca, glyf, long);
  return (glyph): Rectangle | 'empty' | undefined => {
    if (!Number.isInteger(glyph) || glyph < 0 || glyph >= count) {
      return undefined;
    }
    try {
      const read = header(glyph);
      if (read === 'empty') {
        return 'empty';
      }
      const [xMin, yMin, xMax, yMax] = read.box.map(edge => edge / unitsPerEm);
      if (xMin === undefined || yMin === undefined || xMax === undefined || yMax === undefined) {
        return undefined;
      }
      if (xMin > xMax || yMin > yMax || xMax - xMin > MAX_GLYPH_EMS || yMax - yMin > MAX_GLYPH_EMS) {
        return undefined;
      }
      return [xMin, yMin, xMax, yMax];
    } catch (error) {
      if (error instanceof ParseError) {
        return undefined;
      }
      throw error;
    }
  };
};

/**
 * Reads the glyph bounding boxes of a TrueType program: `absent` when it has no `glyf` outlines (the OpenType specification's `head`, `maxp`, `loca` and `glyf` chapters), `unreadable` with a reason when those tables are damaged.
 * Only the fixed fields and the requested entries are read, each checked against the bytes present, so a lookup costs constant work and a damaged entry gives no box instead of an exception.
 */
export const readTrueTypeGlyphBounds = (program: Uint8Array): GlyphBoundsReading => {
  try {
    const [head, maxp, loca, glyf] = ['head', 'maxp', 'loca', 'glyf'].map(tag => findTable(program, tag));
    if (loca === undefined || glyf === undefined) {
      return { kind: 'absent' };
    }
    if (head === undefined || maxp === undefined) {
      return { kind: 'unreadable', reason: 'the program has glyf outlines but no head or maxp table' };
    }
    const unitsPerEm = sfntReader(head).u16(18);
    const locaFormat = sfntReader(head).u16(50);
    if (locaFormat !== 0 && locaFormat !== 1) {
      return { kind: 'unreadable', reason: 'the indexToLocFormat is neither short nor long' };
    }
    const long = locaFormat === 1;
    const count = sfntReader(maxp).u16(4);
    if (unitsPerEm < MIN_UNITS_PER_EM || unitsPerEm > MAX_UNITS_PER_EM) {
      return { kind: 'unreadable', reason: `unitsPerEm ${String(unitsPerEm)} is out of range` };
    }
    const bounds = glyphBoxes(loca, glyf, long, count, unitsPerEm);
    return { kind: 'bounds', bounds: { unitsPerEm, bounds } };
  } catch (error) {
    if (error instanceof ParseError) {
      return { kind: 'unreadable', reason: error.message };
    }
    throw error;
  }
};
