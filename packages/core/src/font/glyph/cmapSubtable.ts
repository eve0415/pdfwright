import { ParseError } from '../../error/parseError.ts';
import { format12, format4 } from '../trueType/cmapTable.ts';
import { sfntReader } from '../trueType/sfnt.ts';

// OpenType 1.9.1, cmap, Format 0: Byte encoding table, a glyph index byte for each of the codes 0 to 255 after the format, length and language fields.
const format0 = (table: Uint8Array): ((code: number) => number | undefined) => {
  if (6 + 256 > table.length) {
    throw new ParseError('the format 0 subtable runs past the end of the cmap table', 0, 'font-truncated');
  }
  return code => {
    const glyph = Number.isInteger(code) && code >= 0 && code <= 255 ? (table[6 + code] ?? 0) : 0;
    return glyph === 0 ? undefined : glyph;
  };
};

// OpenType 1.9.1, cmap, Format 6: Trimmed table mapping, firstCode and entryCount after the format, length and language fields, then a glyph index for each code from firstCode.
const format6 = (table: Uint8Array): ((code: number) => number | undefined) => {
  const read = sfntReader(table);
  const first = read.u16(6);
  const count = read.u16(8);
  if (10 + 2 * count > table.length) {
    throw new ParseError('the format 6 entry count does not fit the cmap table', 8, 'font-truncated');
  }
  return code => {
    const index = code - first;
    const glyph = Number.isInteger(index) && index >= 0 && index < count ? read.u16(10 + 2 * index) : 0;
    return glyph === 0 ? undefined : glyph;
  };
};

// The ranges the lookup of the subtable at `offset` keeps, as its header counts them (OpenType 1.9.1, cmap): format 4's segments and format 12's groups, no more than fit the table, and none for another format or a header that cannot be read.
const rangesAt = (table: Uint8Array, offset: number): number => {
  const read = sfntReader(table);
  try {
    const format = read.u16(offset);
    const room = table.length - offset - 16;
    if (format === 4) {
      return Math.max(0, Math.min(Math.floor(read.u16(offset + 6) / 2), Math.floor(room / 8)));
    }
    return format === 12 ? Math.max(0, Math.min(read.u32(offset + 12), Math.floor(room / 12))) : 0;
  } catch (error) {
    if (error instanceof ParseError) {
      return 0;
    }
    throw error;
  }
};

/** A subtable of a `cmap` table, found but not yet read. */
export interface CmapSubtable {
  /** The ranges the lookup `read` gives keeps, as the subtable's header counts them: format 4's segments and format 12's groups, no more than fit the table, and 0 for another format or a header that cannot be read. */
  readonly ranges: number;
  /** Reads the subtable's glyph index lookup in format 0, 4, 6 or 12 (OpenType 1.9.1, cmap), undefined in another format. A lookup gives undefined for a code the subtable maps to nothing or to glyph 0. Damaged bytes throw ParseError, whose offset is relative to the subtable, or to the table for an offset past its end. */
  readonly read: () => ((code: number) => number | undefined) | undefined;
}

/**
 * The subtable of a `cmap` table, given as its own bytes, that the first encoding record with these platform and encoding identifiers names; undefined when the table has no such record.
 * The work is a read of the encoding records and of the subtable's header; damaged records throw ParseError.
 */
export const findCmapSubtable = (table: Uint8Array, platform: number, encoding: number): CmapSubtable | undefined => {
  const read = sfntReader(table);
  const count = read.u16(2);
  for (let index = 0; index < count; index++) {
    const record = 4 + 8 * index;
    if (read.u16(record) !== platform || read.u16(record + 2) !== encoding) {
      continue;
    }
    const offset = read.u32(record + 4);
    return {
      ranges: rangesAt(table, offset),
      read: () => {
        if (offset >= table.length) {
          throw new ParseError('a cmap subtable offset lies past the end of the table', record + 4, 'font-truncated');
        }
        const body = table.subarray(offset);
        const format = read.u16(offset);
        if (format === 0) {
          return format0(body);
        }
        if (format === 4) {
          return format4(body).glyph;
        }
        if (format === 6) {
          return format6(body);
        }
        return format === 12 ? format12(body).glyph : undefined;
      },
    };
  }
  return undefined;
};

/** The glyph index lookup of the subtable findCmapSubtable finds, as its `read` gives it; undefined when the table has no such subtable. */
export const readCmapSubtable = (table: Uint8Array, platform: number, encoding: number): ((code: number) => number | undefined) | undefined =>
  findCmapSubtable(table, platform, encoding)?.read();
