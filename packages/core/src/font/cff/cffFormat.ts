import { ParseError } from '../../error/parseError.ts';

import { CFF_STANDARD_STRINGS } from './cffStandardStrings.ts';

// How a CFF table writes its numbers and operators (Adobe Technical Note #5176, The Compact Font Format Specification), which the modules that check, read and write one share. Every offset an error reports is in the table.

/** The first byte of a two-byte operator (Adobe Technical Note #5176, 4). */
export const ESCAPE = 12;

/** The key of the two-byte operator whose second byte is `operator`: 1200 plus that byte. */
export const escaped = (operator: number): number => 1200 + operator;

/** The bytes of the operator with this key. */
export const operatorBytes = (key: number): Array<number> => (key >= 1200 ? [ESCAPE, key - 1200] : [key]);

// Adobe Technical Note #5176, Tables 9, 10 and 23: the DICT operators the modules name.
export const CHARSET = 15;
export const ENCODING = 16;
export const CHAR_STRINGS = 17;
export const PRIVATE = 18;
export const SUBRS = 19;
export const DEFAULT_WIDTH_X = 20;
export const NOMINAL_WIDTH_X = 21;
export const CHARSTRING_TYPE: number = escaped(6);
export const FONT_MATRIX: number = escaped(7);
export const SYNTHETIC_BASE: number = escaped(20);
export const ROS: number = escaped(30);
export const CID_COUNT: number = escaped(34);
export const FD_ARRAY: number = escaped(36);
export const FD_SELECT: number = escaped(37);

/** The count of the standard strings, which SIDs 0 to 390 name, so that SID 391 is the first string of the String INDEX (Adobe Technical Note #5176, 10). */
export const STANDARD_STRINGS: number = CFF_STANDARD_STRINGS.length;

export const truncated = (what: string, offset: number): ParseError => new ParseError(`${what} runs past the end of the CFF table`, offset, 'font-truncated');

export const invalid = (message: string, offset: number): ParseError => new ParseError(message, offset, 'font-invalid');

export const byteAt = (table: Uint8Array, offset: number): number => table[offset] ?? 0;

export const card16 = (table: Uint8Array, offset: number): number => byteAt(table, offset) * 256 + byteAt(table, offset + 1);

/** The big-endian number of `size` bytes at `offset`. */
export const offsetAt = (table: Uint8Array, offset: number, size: number): number => {
  let value = 0;
  for (let index = 0; index < size; index++) {
    value = value * 256 + byteAt(table, offset + index);
  }
  return value;
};

/** An integer from −32,768 to 32,767 in the shortest of the forms 32 to 246, 247 to 254 with a second byte, and 28 with two more, which a DICT operand (Adobe Technical Note #5176, 4, Table 3) and a Type 2 charstring number (Adobe Technical Note #5177, 3.2) share. */
export const shortInteger = (value: number): Array<number> => {
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  if (value >= 108 && value <= 1131) {
    return [247 + ((value - 108) >> 8), (value - 108) & 0xff];
  }
  if (value >= -1131 && value <= -108) {
    return [251 + ((-value - 108) >> 8), (-value - 108) & 0xff];
  }
  return [28, (value >> 8) & 0xff, value & 0xff];
};

/**
 * Walks the charset of format 0, 1 or 2 at `offset` (Adobe Technical Note #5176, 13), calling `visit` with each run of consecutive identifiers it gives the glyphs from glyph 1 on: the first identifier, the glyphs of the run and the offset of the run's entry. Format 0 holds an identifier for each glyph, a run of one, and formats 1 and 2 ranges of a first identifier and a Card8 or Card16 count of those that follow, read "until all glyphs in the font are covered", so that a last range is cut at the last glyph.
 * The work is one read of each identifier or range. A charset that runs past the table throws ParseError with reason `font-truncated`, and another format or a run past identifier 65,535 with reason `font-invalid`.
 */
export const forEachCharsetRange = (
  table: Uint8Array,
  offset: number,
  glyphCount: number,
  visit: (first: number, count: number, field: number) => void,
): void => {
  const format = byteAt(table, offset);
  const glyphs = glyphCount - 1;
  if (format === 0) {
    if (offset + 1 + 2 * glyphs > table.length) {
      throw truncated('the charset', offset);
    }
    for (let glyph = 0; glyph < glyphs; glyph++) {
      visit(card16(table, offset + 1 + 2 * glyph), 1, offset + 1 + 2 * glyph);
    }
    return;
  }
  if (format !== 1 && format !== 2) {
    throw invalid(`charset format ${String(format)} is not 0, 1 or 2`, offset);
  }
  const width = format === 1 ? 1 : 2;
  let covered = 0;
  let field = offset + 1;
  while (covered < glyphs) {
    if (field + 2 + width > table.length) {
      throw truncated('the charset', field);
    }
    const first = card16(table, field);
    // A last range may run past the last glyph; only the identifiers of glyphs the font has count.
    const used = Math.min(offsetAt(table, field + 2, width), glyphs - covered - 1);
    if (first + used > 0xff_ff) {
      throw invalid(`a charset range from ${String(first)} runs past identifier 65535`, field);
    }
    visit(first, used + 1, field);
    covered += used + 1;
    field += 2 + width;
  }
};
