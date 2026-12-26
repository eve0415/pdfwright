import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';

// The structure of a CFF table as Adobe Technical Note #5176 (The Compact Font Format Specification) lays it out. Every offset an error reports is in the table.

/** The most operands one DICT operator may take (Adobe Technical Note #5176, 4). */
export const MAX_DICT_OPERANDS = 48;

/** The most Font DICTs an FDArray may hold, since FDSelect stores each FD index in a Card8 (Adobe Technical Note #5176, 19). */
export const MAX_FONT_DICTS = 256;

// Adobe Technical Note #5176, Appendix C: the predefined charsets ISOAdobe (0), Expert (1) and ExpertSubset (2) name 229, 166 and 87 glyphs, .notdef included.
const PREDEFINED_CHARSET_GLYPHS = [229, 166, 87] as const;

// Adobe Technical Note #5176, 10: SIDs 0 to 390 name the standard strings, and SID 391 is the first string of the String INDEX.
const STANDARD_STRINGS = 391;

const ESCAPE = 12;

// The keys of two-byte operators are 1200 plus their second byte.
const escaped = (operator: number): number => 1200 + operator;

const CHARSET = 15;
const ENCODING = 16;
const CHAR_STRINGS = 17;
const PRIVATE = 18;
const SUBRS = 19;
const CHARSTRING_TYPE = escaped(6);
const SYNTHETIC_BASE = escaped(20);
const ROS = escaped(30);
const FD_ARRAY = escaped(36);
const FD_SELECT = escaped(37);

// The operand counts of the Top DICT, Font DICT and Private DICT operators that take a fixed number of operands (Adobe Technical Note #5176, Tables 9, 10 and 23); arrays of any length (XUID, BaseFontBlend, BlueValues, OtherBlues, FamilyBlues, FamilyOtherBlues, StemSnapH, StemSnapV) and unknown operators are not counted.
// The two sets of one-byte and of escaped operators do not overlap, so one table serves every DICT.
const OPERAND_COUNTS = new Map<number, number>([
  ...[0, 1, 2, 3, 4, 10, 11, 13, 15, 16, 17, 19, 20, 21].map(operator => [operator, 1] as const),
  [5, 4],
  [PRIVATE, 2],
  ...[0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 14, 17, 18, 19, 20, 21, 22, 31, 32, 33, 34, 35, 36, 37, 38].map(operator => [escaped(operator), 1] as const),
  [escaped(7), 6],
  [ROS, 3],
]);

// Of those operators, the ones the renderer or the reading here takes operands from: charset, Encoding, CharStrings, Private, Subrs, defaultWidthX, nominalWidthX, CharstringType, FontMatrix, FDArray and FDSelect.
const READ_OPERATORS = new Set([CHARSET, ENCODING, CHAR_STRINGS, PRIVATE, SUBRS, 20, 21, CHARSTRING_TYPE, escaped(7), FD_ARRAY, FD_SELECT]);

/**
 * How checkCffTable treats faults in parts of a CFF table that no glyph's outline depends on: `strict` refuses them, for a font a caller embeds, and `lenient` passes over them, for a program that is only drawn, as FreeType, which MuPDF, Poppler and Ghostscript draw CFF fonts with, does.
 * - The offSize of the header, which no offset read here uses, may be any value.
 * - A DICT operator whose operands are not read, such as PaintType or FontBBox, may have any number of them, although FreeType refuses fewer than it reads itself, and ROS too, whose presence alone is read here; a reserved byte is passed over with the operands before it, as an unknown operator is, and so are operands at the end of a DICT with no operator after them.
 * - A charset may give a glyph a SID past the last string, which leaves the glyph without a name.
 * - A CID-keyed font may name a predefined charset, or none, which readCffCharset reads as giving each glyph the CID equal to its index.
 */
export type CffTableMode = 'strict' | 'lenient';

const truncated = (what: string, offset: number): ParseError => new ParseError(`${what} runs past the end of the CFF table`, offset, 'font-truncated');

const invalid = (message: string, offset: number): ParseError => new ParseError(message, offset, 'font-invalid');

const byteAt = (table: Uint8Array, offset: number): number => table[offset] ?? 0;

const card16 = (table: Uint8Array, offset: number): number => byteAt(table, offset) * 256 + byteAt(table, offset + 1);

const offsetAt = (table: Uint8Array, offset: number, size: number): number => {
  let value = 0;
  for (let index = 0; index < size; index++) {
    value = value * 256 + byteAt(table, offset + index);
  }
  return value;
};

/** An INDEX: where it starts, its count, where its offset array starts, the width of each offset, the byte before its object data that the offsets count from, and the end of its data. */
export interface CffIndex {
  readonly start: number;
  readonly count: number;
  readonly offsets: number;
  readonly offSize: number;
  readonly base: number;
  readonly end: number;
}

/**
 * An INDEX (Adobe Technical Note #5176, 5): a Card16 count, then, unless the count is 0, an OffSize from 1 to 4 and count + 1 offsets counted from the byte before the object data. The first offset is 1, the offsets never decrease, and the last one ends the data.
 * The work is one read of each offset.
 */
const readIndex = (table: Uint8Array, at: number, what: string): CffIndex => {
  if (at + 2 > table.length) {
    throw truncated(`the ${what} INDEX`, at);
  }
  const count = card16(table, at);
  if (count === 0) {
    return { start: at, count, offsets: at + 2, offSize: 1, base: at + 1, end: at + 2 };
  }
  if (at + 3 > table.length) {
    throw truncated(`the ${what} INDEX`, at);
  }
  const offSize = byteAt(table, at + 2);
  if (offSize < 1 || offSize > 4) {
    throw invalid(`the ${what} INDEX offSize ${String(offSize)} is not from 1 to 4`, at + 2);
  }
  const offsets = at + 3;
  const base = offsets + (count + 1) * offSize - 1;
  if (base + 1 > table.length) {
    throw truncated(`the ${what} INDEX offset array`, offsets);
  }
  if (offsetAt(table, offsets, offSize) !== 1) {
    throw invalid(`the first offset of the ${what} INDEX is not 1`, offsets);
  }
  let previous = 1;
  for (let index = 1; index <= count; index++) {
    const field = offsets + index * offSize;
    const offset = offsetAt(table, field, offSize);
    if (offset < previous) {
      throw invalid(`offset ${String(index)} of the ${what} INDEX is below the one before it`, field);
    }
    previous = offset;
  }
  if (base + previous > table.length) {
    throw truncated(`the ${what} INDEX data`, offsets + count * offSize);
  }
  return { start: at, count, offsets, offSize, base, end: base + previous };
};

/** The bytes of object `index` of an INDEX, as start and end offsets in the table. */
export const objectAt = (table: Uint8Array, index: CffIndex, object: number): readonly [number, number] => [
  index.base + offsetAt(table, index.offsets + object * index.offSize, index.offSize),
  index.base + offsetAt(table, index.offsets + (object + 1) * index.offSize, index.offSize),
];

/** An operator of a DICT: its operands, the offset of the operator in the table, and the bytes of its operands and operator, from `start` to before `end`. */
export interface CffOperator {
  readonly operands: ReadonlyArray<number>;
  readonly at: number;
  readonly start: number;
  readonly end: number;
}

// Adobe Technical Note #5176, 4, Table 5: a real number is a sequence of nibbles, digits 0 to 9, a decimal point (a), E (b), E- (c), a minus sign (e) and the end of the number (f); d is reserved.
const REAL_NIBBLES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', 'E', 'E-', undefined, '-'] as const;

/** A real number's value and the offset after its last byte. */
const readReal = (table: Uint8Array, at: number, end: number, what: string): readonly [number, number] => {
  let text = '';
  for (let offset = at + 1; offset < end; offset++) {
    const byte = byteAt(table, offset);
    for (const nibble of [byte >> 4, byte & 0xf]) {
      if (nibble === 0xf) {
        const value = Number(text);
        if (text === '' || Number.isNaN(value)) {
          throw invalid(`a real number of the ${what} does not spell a number`, at);
        }
        // A value no double can hold, such as 1E999, reads as an infinity.
        if (!Number.isFinite(value)) {
          throw invalid(`a real number of the ${what} is past the range of a double`, at);
        }
        return [value, offset + 1];
      }
      const part = REAL_NIBBLES[nibble];
      if (part === undefined) {
        throw invalid(`a real number of the ${what} has the reserved nibble d`, offset);
      }
      text += part;
    }
  }
  throw invalid(`a real number of the ${what} does not end inside it`, at);
};

/**
 * The operators of the DICT from `start` to `end` (Adobe Technical Note #5176, 4, Tables 3 and 4), each with its operands; when an operator appears twice, the later one is kept.
 * Bytes 0 to 21 are operators, 12 escaping a second byte, and 28 to 30 and 32 to 254 begin operands; 22 to 27, 31 and 255 are reserved. An operator that takes a fixed number of operands must have exactly that many, no operator may have more than MAX_DICT_OPERANDS, and the DICT must end with an operator, except as `mode` lets them be (CffTableMode).
 */
const readDict = (table: Uint8Array, [start, end]: readonly [number, number], what: string, mode: CffTableMode): ReadonlyMap<number, CffOperator> => {
  const entries = new Map<number, CffOperator>();
  let operands: Array<number> = [];
  const operand = (value: number, at: number): void => {
    if (operands.length === MAX_DICT_OPERANDS) {
      throw invalid(`an operator of the ${what} has more than ${String(MAX_DICT_OPERANDS)} operands`, at);
    }
    operands.push(value);
  };
  const need = (at: number, length: number): void => {
    if (at + length > end) {
      throw invalid(`an operand of the ${what} does not end inside it`, at);
    }
  };
  let at = start;
  let first = start;
  while (at < end) {
    const byte = byteAt(table, at);
    if (byte <= 21) {
      let key = byte;
      if (byte === ESCAPE) {
        if (at + 2 > end) {
          throw invalid(`the ${what} ends with an escape byte and no second operator byte`, at);
        }
        key = escaped(byteAt(table, at + 1));
      }
      const count = OPERAND_COUNTS.get(key);
      if (count !== undefined && operands.length !== count && (mode === 'strict' || READ_OPERATORS.has(key))) {
        throw invalid(`an operator of the ${what} has ${String(operands.length)} operands, not ${String(count)}`, at);
      }
      const next = at + (byte === ESCAPE ? 2 : 1);
      // A later operator with the same key replaces the earlier one, and takes its place at the end of the map's order.
      entries.delete(key);
      entries.set(key, { operands, at, start: first, end: next });
      operands = [];
      at = next;
      first = next;
    } else if (byte === 28) {
      need(at, 3);
      const value = card16(table, at + 1);
      operand(value >= 0x80_00 ? value - 0x1_00_00 : value, at);
      at += 3;
    } else if (byte === 29) {
      need(at, 5);
      const value = offsetAt(table, at + 1, 4);
      operand(value >= 0x80_00_00_00 ? value - 0x1_00_00_00_00 : value, at);
      at += 5;
    } else if (byte === 30) {
      const [value, next] = readReal(table, at, end, what);
      operand(value, at);
      at = next;
    } else if (byte >= 32 && byte <= 246) {
      operand(byte - 139, at);
      at += 1;
    } else if (byte >= 247 && byte <= 254) {
      need(at, 2);
      const magnitude = (byte - (byte <= 250 ? 247 : 251)) * 256 + byteAt(table, at + 1) + 108;
      operand(byte <= 250 ? magnitude : -magnitude, at);
      at += 2;
    } else if (mode === 'strict') {
      throw invalid(`the ${what} has the reserved byte ${String(byte)}`, at);
    } else {
      operands = [];
      at += 1;
      first = at;
    }
  }
  if (operands.length > 0 && mode === 'strict') {
    throw invalid(`the ${what} ends with operands and no operator`, end);
  }
  return entries;
};

/** The value of an operator that holds an offset into the table, checked to be an integer inside it, or undefined when the DICT does not have the operator. */
const offsetOperand = (entries: ReadonlyMap<number, CffOperator>, key: number, what: string, length: number): number | undefined => {
  const entry = entries.get(key);
  if (entry === undefined) {
    return undefined;
  }
  const value = entry.operands[0] ?? 0;
  if (!Number.isInteger(value) || value < 0 || value >= length) {
    throw invalid(`the ${what} offset ${String(value)} is not inside the CFF table`, entry.at);
  }
  return value;
};

/** A Private DICT named by a Private operator: its size and offset, and the offset of that operator. */
interface PrivateRange {
  readonly size: number;
  readonly offset: number;
  readonly at: number;
}

// Adobe Technical Note #5176, Table 9: Private takes the size and the offset of the Private DICT, which lies inside the table.
const privateRange = (entries: ReadonlyMap<number, CffOperator>, what: string, length: number, dict: number): PrivateRange => {
  const entry = entries.get(PRIVATE);
  if (entry === undefined) {
    throw invalid(`the ${what} has no Private operator`, dict);
  }
  const [size = 0, offset = 0] = entry.operands;
  if (!Number.isInteger(size) || !Number.isInteger(offset) || size < 0 || offset < 0 || offset > length) {
    throw invalid(
      `the ${what} Private operator holds a size of ${String(size)} and an offset of ${String(offset)}, which are not inside the CFF table`,
      entry.at,
    );
  }
  if (offset + size > length) {
    throw truncated('the Private DICT', entry.at);
  }
  return { size, offset, at: entry.at };
};

// Ranges that coincide are read once and ranges that overlap otherwise are refused, so that however many Font DICTs name them, the bytes they cover are read at most once.
const checkDisjoint = (ranges: ReadonlyArray<readonly [number, number, number]>, what: string): void => {
  let end = 0;
  let previous: readonly [number, number, number] | undefined;
  for (const range of ranges.toSorted((left, right) => left[0] - right[0] || left[1] - right[1])) {
    const [start, stop, at] = range;
    if (previous !== undefined && start === previous[0] && stop === previous[1]) {
      continue;
    }
    if (start < end) {
      throw invalid(`two ${what} overlap without coinciding`, at);
    }
    end = Math.max(end, stop);
    previous = range;
  }
};

/** A Private DICT: its bytes, from `start` to before `end`, its operators by key, and its local Subr INDEX, if it has one. */
export interface CffPrivateDict {
  readonly start: number;
  readonly end: number;
  readonly operators: ReadonlyMap<number, CffOperator>;
  readonly subrs: CffIndex | undefined;
}

/** A Top DICT or Font DICT as read, with the Private DICT it names. */
interface DictWithPrivate {
  readonly start: number;
  readonly end: number;
  readonly operators: ReadonlyMap<number, CffOperator>;
  readonly range: PrivateRange;
}

/** A Private DICT as read, before its local Subr INDEX is. */
interface PrivateRead {
  readonly start: number;
  readonly end: number;
  readonly operators: ReadonlyMap<number, CffOperator>;
  readonly subrs: number | undefined;
}

/**
 * Checks the Private DICTs the DICTs name and the local Subr INDEXes they point to (Adobe Technical Note #5176, 15 and 16), and returns each DICT with its Private DICT: each distinct Private DICT is read once, and its Subrs offset counts from the start of that Private DICT.
 * Distinct local Subr INDEXes may not overlap, offset arrays or data, so that the bytes of every INDEX are read once and together they hold at most the table.
 */
const checkPrivates = (table: Uint8Array, dicts: ReadonlyArray<DictWithPrivate>, mode: CffTableMode): Array<CffFontDict> => {
  checkDisjoint(
    dicts.flatMap(({ range }) => (range.size > 0 ? [[range.offset, range.offset + range.size, range.at] as const] : [])),
    'Private DICTs',
  );
  const subrs = new Map<number, number>();
  const read = new Map<string, PrivateRead>();
  const named = dicts.map(dict => {
    const { offset, size } = dict.range;
    const key = `${String(offset)}:${String(size)}`;
    let part = read.get(key);
    if (part === undefined) {
      const operators = readDict(table, [offset, offset + size], 'Private DICT', mode);
      const entry = operators.get(SUBRS);
      let at: number | undefined;
      if (entry !== undefined) {
        const relative = entry.operands[0] ?? 0;
        at = offset + relative;
        if (!Number.isInteger(relative) || relative < 0 || at >= table.length) {
          throw invalid(`the Subrs offset ${String(relative)} is not inside the CFF table`, entry.at);
        }
        subrs.set(at, entry.at);
      }
      part = { start: offset, end: offset + size, operators, subrs: at };
      read.set(key, part);
    }
    return [dict, part] as const;
  });
  // A Subr INDEX's work is its offset array, so the arrays of distinct INDEXes may not overlap before any is read.
  const arrays = [...subrs].map(([offset, at]) => {
    const count = offset + 2 <= table.length ? card16(table, offset) : 0;
    const width = count > 0 && offset + 3 <= table.length ? byteAt(table, offset + 2) : 0;
    return [offset, count === 0 ? offset + 2 : offset + 3 + (count + 1) * width, at] as const;
  });
  checkDisjoint(arrays, 'local Subr INDEXes');
  const indexes = new Map([...subrs.keys()].map(offset => [offset, readIndex(table, offset, 'local Subr')] as const));
  checkDisjoint(
    [...subrs].map(([offset, at]) => [offset, indexes.get(offset)?.end ?? offset, at] as const),
    'local Subr INDEXes',
  );
  const finished = new Map<PrivateRead, CffPrivateDict>();
  return named.map(([{ start, end, operators }, part]) => {
    let privateDict = finished.get(part);
    if (privateDict === undefined) {
      privateDict = { start: part.start, end: part.end, operators: part.operators, subrs: part.subrs === undefined ? undefined : indexes.get(part.subrs) };
      finished.set(part, privateDict);
    }
    return { start, end, operators, privateDict };
  });
};

/**
 * Checks a charset (Adobe Technical Note #5176, 13): offsets 0 to 2 name a predefined charset, which must name every glyph and which "CID fonts must not use"; otherwise format 0 lists an identifier for each glyph after .notdef, and formats 1 and 2 cover them with ranges of a first identifier and a Card8 or Card16 count of those that follow, read "until all glyphs in the font are covered", so that only the identifiers of glyphs the font has are checked.
 * A name-keyed font's identifiers are SIDs, which must name a standard string or one of the String INDEX, `sids` of them; a CID-keyed font's are CIDs, and it has no `sids`. `mode` lets both be otherwise (CffTableMode).
 */
const checkCharset = (
  table: Uint8Array,
  { offset, at }: { readonly offset: number; readonly at: number },
  glyphCount: number,
  sids: number | undefined,
  mode: CffTableMode,
): void => {
  const predefined = PREDEFINED_CHARSET_GLYPHS[offset];
  if (predefined !== undefined && sids === undefined) {
    if (mode === 'lenient') {
      return;
    }
    throw invalid(`a CID-keyed font names the predefined charset ${String(offset)}`, at);
  }
  if (predefined !== undefined) {
    if (glyphCount > predefined) {
      throw invalid(`the predefined charset ${String(offset)} names ${String(predefined)} glyphs, fewer than the font's ${String(glyphCount)}`, at);
    }
    return;
  }
  const checkId = (id: number, field: number): void => {
    if (sids !== undefined && id >= sids && mode === 'strict') {
      throw invalid(`the charset names SID ${String(id)}, which is past the last string`, field);
    }
  };
  const format = byteAt(table, offset);
  const glyphs = glyphCount - 1;
  if (format === 0) {
    if (offset + 1 + 2 * glyphs > table.length) {
      throw truncated('the charset', offset);
    }
    for (let glyph = 0; glyph < glyphs; glyph++) {
      checkId(card16(table, offset + 1 + 2 * glyph), offset + 1 + 2 * glyph);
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
    checkId(first + used, field);
    covered += used + 1;
    field += 2 + width;
  }
};

/**
 * Checks an FDSelect (Adobe Technical Note #5176, 19): format 0 holds one FD index per glyph, and format 3 holds ranges whose first glyphs start at 0 and increase, each with an FD index, and a sentinel equal to the glyph count. Every FD index must name a Font DICT.
 */
const checkFdSelect = (table: Uint8Array, offset: number, glyphCount: number, fonts: number): void => {
  const checkFd = (field: number): void => {
    if (byteAt(table, field) >= fonts) {
      throw invalid(`the FDSelect names FD ${String(byteAt(table, field))} of an FDArray of ${String(fonts)}`, field);
    }
  };
  const format = byteAt(table, offset);
  if (format === 0) {
    if (offset + 1 + glyphCount > table.length) {
      throw truncated('the FDSelect', offset);
    }
    for (let glyph = 0; glyph < glyphCount; glyph++) {
      checkFd(offset + 1 + glyph);
    }
    return;
  }
  if (format !== 3) {
    throw invalid(`FDSelect format ${String(format)} is neither 0 nor 3`, offset);
  }
  if (offset + 3 > table.length) {
    throw truncated('the FDSelect', offset);
  }
  const ranges = card16(table, offset + 1);
  const sentinel = offset + 3 + 3 * ranges;
  if (sentinel + 2 > table.length) {
    throw truncated('the FDSelect', offset);
  }
  if (ranges === 0) {
    throw invalid('the FDSelect has no ranges', offset + 1);
  }
  let previous = -1;
  for (let range = 0; range < ranges; range++) {
    const field = offset + 3 + 3 * range;
    const first = card16(table, field);
    if (range === 0 ? first !== 0 : first <= previous) {
      throw invalid(
        range === 0 ? 'the first FDSelect range does not start at glyph 0' : `FDSelect range ${String(range)} does not start after the one before it`,
        field,
      );
    }
    checkFd(field + 2);
    previous = first;
  }
  if (card16(table, sentinel) !== glyphCount) {
    throw invalid(`the FDSelect sentinel is ${String(card16(table, sentinel))}, not the glyph count ${String(glyphCount)}`, sentinel);
  }
  if (previous >= glyphCount) {
    throw invalid('the last FDSelect range does not start before the sentinel', sentinel - 3);
  }
};

/** A Font DICT of a CID-keyed font, or the Top DICT of a name-keyed one: its bytes, from `start` to before `end`, its operators by key, and the Private DICT it names. */
export interface CffFontDict {
  readonly start: number;
  readonly end: number;
  readonly operators: ReadonlyMap<number, CffOperator>;
  readonly privateDict: CffPrivateDict;
}

/**
 * What `checkCffTable` found where, every offset in the table: the keying, the Top DICT's operators, the String INDEX, the CharStrings and Global Subr INDEXes, the FDSelect of a CID-keyed font, and its Font DICTs in FDArray order; a name-keyed font has no FDSelect and its Top DICT as its one Font DICT, which every glyph selects.
 * Font DICTs that name one Private DICT share one CffPrivateDict.
 */
export interface CffLayout {
  readonly keying: 'name' | 'cid';
  readonly topDict: ReadonlyMap<number, CffOperator>;
  /** The String INDEX, whose object `sid - 391` is the string a SID of 391 or more names (Adobe Technical Note #5176, 10). */
  readonly strings: CffIndex;
  readonly charStrings: CffIndex;
  readonly globalSubrs: CffIndex;
  readonly fdSelect: number | undefined;
  readonly fontDicts: ReadonlyArray<CffFontDict>;
}

/** The index of the Font DICT a glyph selects (Adobe Technical Note #5176, 19): 0 in a name-keyed font; in a CID-keyed font, the FDSelect's entry for the glyph in format 0, or that of the last range starting at or before it in format 3. */
export const fdIndexOf = (table: Uint8Array, layout: CffLayout, glyph: number): number => {
  const { fdSelect } = layout;
  if (fdSelect === undefined) {
    return 0;
  }
  if (byteAt(table, fdSelect) === 0) {
    return byteAt(table, fdSelect + 1 + glyph);
  }
  let low = 0;
  let high = card16(table, fdSelect + 1) - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (card16(table, fdSelect + 3 + 3 * middle) <= glyph) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return byteAt(table, fdSelect + 3 + 3 * low + 2);
};

/**
 * Checks the CFF table of an OpenType font with CFF outlines and `glyphCount` glyphs, or of a bare CFF font program whose glyphs the CharStrings INDEX counts when `glyphCount` is undefined, reading no charstring, and returns where its structures are: the header (major version 1, hdrSize of at least 4, an offSize from 1 to 4), a Name INDEX and a Top DICT INDEX of one entry each as the OpenType CFF chapter requires, the String and Global Subr INDEXes, the Top DICT, a CharStrings INDEX of one charstring per glyph, the charset, and either the Private DICT of a name-keyed font or the FDArray, FDSelect and each Font DICT's Private DICT of a CID-keyed one, with every local Subr INDEX.
 * The work is linear in the table, since Private DICTs and local Subr INDEXes named more than once are read once and ones that overlap without coinciding are refused.
 * `mode` is `strict` by default; `lenient` passes over the faults CffTableMode names, and keeps every check that bounds the work and what the outlines are read from.
 * A malformed table throws ParseError with reason `font-invalid` or `font-truncated` and the offset in the table; a CFF2 header throws UnsupportedFeatureError with reason `font-cff2`, and a synthetic font (SyntheticBase) with reason `font-cff-synthetic`.
 */
export const checkCffTable = (table: Uint8Array, maxpGlyphs: number | undefined, mode: CffTableMode = 'strict'): CffLayout => {
  if (table.length < 4) {
    throw truncated('the CFF header', table.length);
  }
  // Adobe Technical Note #5176, 6: major, minor, hdrSize and offSize; the OpenType CFF2 chapter gives CFF2 data major version 2.
  const major = byteAt(table, 0);
  if (major === 2) {
    throw new UnsupportedFeatureError('the CFF table holds CFF2 data, which is not read', 'font-cff2');
  }
  if (major !== 1) {
    throw invalid(`the CFF major version ${String(major)} is not 1`, 0);
  }
  const headerSize = byteAt(table, 2);
  if (headerSize < 4) {
    throw invalid(`the CFF hdrSize ${String(headerSize)} is less than 4`, 2);
  }
  if (headerSize > table.length) {
    throw truncated('the CFF header', table.length);
  }
  const offSize = byteAt(table, 3);
  if (mode === 'strict' && (offSize < 1 || offSize > 4)) {
    throw invalid(`the CFF header offSize ${String(offSize)} is not from 1 to 4`, 3);
  }
  // Adobe Technical Note #5176, 2 and 7 to 10: the Name, Top DICT, String and Global Subr INDEXes follow the header in that order. The OpenType CFF chapter requires one font in a CFF table.
  const names = readIndex(table, headerSize, 'Name');
  if (names.count !== 1) {
    throw invalid(`the Name INDEX holds ${String(names.count)} names, not 1`, headerSize);
  }
  const tops = readIndex(table, names.end, 'Top DICT');
  if (tops.count !== 1) {
    throw invalid(`the Top DICT INDEX holds ${String(tops.count)} DICTs, not 1`, names.end);
  }
  const strings = readIndex(table, tops.end, 'String');
  const globalSubrs = readIndex(table, strings.end, 'Global Subr');
  const [topStart, topEnd] = objectAt(table, tops, 0);
  const top = readDict(table, [topStart, topEnd], 'Top DICT', mode);
  // Adobe Technical Note #5176, Table 9 and 20: SyntheticBase makes a synthetic font of another font in the set.
  if (top.has(SYNTHETIC_BASE)) {
    throw new UnsupportedFeatureError('the CFF font is a synthetic font', 'font-cff-synthetic');
  }
  // The OpenType CFF chapter: CharstringType, 2 by default, must be 2.
  const charstringType = top.get(CHARSTRING_TYPE);
  if (charstringType !== undefined && charstringType.operands[0] !== 2) {
    throw invalid(`the CharstringType ${String(charstringType.operands[0])} is not 2`, charstringType.at);
  }
  const charStringsAt = offsetOperand(top, CHAR_STRINGS, 'CharStrings', table.length);
  if (charStringsAt === undefined) {
    throw invalid('the Top DICT has no CharStrings offset', topStart);
  }
  const charStrings = readIndex(table, charStringsAt, 'CharStrings');
  if (maxpGlyphs !== undefined && charStrings.count !== maxpGlyphs) {
    throw invalid(`the CharStrings INDEX holds ${String(charStrings.count)} charstrings, not maxp numGlyphs (${String(maxpGlyphs)})`, charStringsAt);
  }
  // Adobe Technical Note #5176, 14: a font has at least the .notdef glyph, whose charstring is the first; a bare program is held to that, while an OpenType font's count is checked against maxp alone, as before.
  const glyphCount = charStrings.count;
  if (maxpGlyphs === undefined && glyphCount === 0) {
    throw invalid('the CharStrings INDEX holds no charstrings', charStringsAt);
  }
  // Adobe Technical Note #5176, 18: ROS, the first operator of a CIDFont's Top DICT, makes the font CID-keyed, with an FDArray and an FDSelect in place of the Top DICT's Private DICT.
  const cidKeyed = top.has(ROS);
  const charset = top.get(CHARSET);
  checkCharset(
    table,
    { offset: offsetOperand(top, CHARSET, 'charset', table.length) ?? 0, at: charset?.at ?? topStart },
    glyphCount,
    cidKeyed ? undefined : STANDARD_STRINGS + strings.count,
    mode,
  );
  if (!cidKeyed) {
    // Adobe Technical Note #5176, 12: Encoding offsets 0 and 1 name the predefined Standard and Expert encodings, and any other lies inside the table.
    offsetOperand(top, ENCODING, 'Encoding', table.length);
    const fontDicts = checkPrivates(
      table,
      [{ start: topStart, end: topEnd, operators: top, range: privateRange(top, 'Top DICT', table.length, topStart) }],
      mode,
    );
    return { keying: 'name', topDict: top, strings, charStrings, globalSubrs, fdSelect: undefined, fontDicts };
  }
  const fdArrayAt = offsetOperand(top, FD_ARRAY, 'FDArray', table.length);
  const fdSelectAt = offsetOperand(top, FD_SELECT, 'FDSelect', table.length);
  if (fdArrayAt === undefined || fdSelectAt === undefined) {
    throw invalid('the Top DICT of a CID-keyed font has no FDArray or no FDSelect', topStart);
  }
  const fonts = readIndex(table, fdArrayAt, 'FDArray');
  if (fonts.count === 0 || fonts.count > MAX_FONT_DICTS) {
    throw invalid(`the FDArray holds ${String(fonts.count)} Font DICTs, not from 1 to ${String(MAX_FONT_DICTS)}`, fdArrayAt);
  }
  const dicts = Array.from({ length: fonts.count }, (_, index) => {
    const [start, end] = objectAt(table, fonts, index);
    const operators = readDict(table, [start, end], 'Font DICT', mode);
    return { start, end, operators, range: privateRange(operators, 'Font DICT', table.length, start) };
  });
  checkFdSelect(table, fdSelectAt, glyphCount, fonts.count);
  const fontDicts = checkPrivates(table, dicts, mode);
  return { keying: 'cid', topDict: top, strings, charStrings, globalSubrs, fdSelect: fdSelectAt, fontDicts };
};
