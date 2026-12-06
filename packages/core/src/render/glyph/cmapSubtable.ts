import { ParseError } from '../../error/parseError.ts';
import { format12, format4 } from '../../font/trueType/cmapTable.ts';
import { sfntReader } from '../../font/trueType/sfnt.ts';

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

/**
 * The glyph index lookup of the subtable of a `cmap` table, given as its own bytes, that has the platform and encoding identifiers, read in format 0, 4, 6 or 12 (OpenType 1.9.1, cmap); undefined when the table has no such subtable or has it in another format. A lookup gives undefined for a code the subtable maps to nothing or to glyph 0.
 * The work is a read of the encoding records and of the subtable's header and ranges; damaged bytes throw ParseError, whose offset is relative to the subtable.
 */
export const readCmapSubtable = (table: Uint8Array, platform: number, encoding: number): ((code: number) => number | undefined) | undefined => {
  const read = sfntReader(table);
  const count = read.u16(2);
  for (let index = 0; index < count; index++) {
    const record = 4 + 8 * index;
    if (read.u16(record) !== platform || read.u16(record + 2) !== encoding) {
      continue;
    }
    const offset = read.u32(record + 4);
    const body = table.subarray(offset);
    const format = offset < table.length ? read.u16(offset) : -1;
    if (format === 0) {
      return format0(body);
    }
    if (format === 4) {
      return format4(body).glyph;
    }
    if (format === 6) {
      return format6(body);
    }
    if (format === 12) {
      return format12(body).glyph;
    }
    if (format === -1) {
      throw new ParseError('a cmap subtable offset lies past the end of the table', record + 4, 'font-truncated');
    }
    return undefined;
  }
  return undefined;
};
