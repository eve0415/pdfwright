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
