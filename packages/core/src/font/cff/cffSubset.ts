import type { SubroutinePlan } from './cffSubroutines.ts';
import type { CffIndex, CffLayout, CffOperator, CffPrivateDict } from './cffTable.ts';

import { planSubroutines } from './cffSubroutines.ts';
import { fdIndexOf } from './cffTable.ts';

// Adobe Technical Note #5176: the keys of two-byte operators are 1200 plus their second byte, as cffTable.ts keys them.
const escaped = (operator: number): number => 1200 + operator;

// Adobe Technical Note #5176, Table 9: the Top DICT and Font DICT operators a subset keeps, those that take numbers which describe the outlines or the font rather than strings, offsets or identifiers of the whole font: isFixedPitch, ItalicAngle, UnderlinePosition, UnderlineThickness, PaintType, FontMatrix, StrokeWidth and FontBBox. CharstringType is left at its default of 2, the only one the checker accepts. A Font DICT's FontMatrix applies to its glyphs, so every FD keeps its own, and a Top DICT FontMatrix is kept only where the source has one.
const FONT_OPERATORS = new Set([escaped(1), escaped(2), escaped(3), escaped(4), escaped(5), escaped(7), escaped(8), 5]);

// Adobe Technical Note #5176, Table 23: every Private DICT operator but Subrs, whose offset the subset rewrites: BlueValues, OtherBlues, FamilyBlues, FamilyOtherBlues, BlueScale, BlueShift, BlueFuzz, StdHW, StdVW, StemSnapH, StemSnapV, ForceBold, LanguageGroup, ExpansionFactor, initialRandomSeed, defaultWidthX and nominalWidthX.
const PRIVATE_OPERATORS = new Set([
  6,
  7,
  8,
  9,
  escaped(9),
  escaped(10),
  escaped(11),
  10,
  11,
  escaped(12),
  escaped(13),
  escaped(14),
  escaped(17),
  escaped(18),
  escaped(19),
  20,
  21,
]);

const FONT_MATRIX = escaped(7);

// Adobe Technical Note #5176, Table 9: FontMatrix is [0.001 0 0 0.001 0 0] by default.
const DEFAULT_FONT_MATRIX = [0.001, 0, 0, 0.001, 0, 0] as const;

// How far a FontMatrix may stray from the scale `head` unitsPerEm gives, as a fraction of that scale: a thousandth, which moves an outline by at most one glyph-space unit across the em and covers a scale written with few significant digits, such as 0.000488 for 1 / 2,048, which FreeType, Ghostscript, MuPDF and Poppler all draw at the intended size, while still refusing a scale off by a factor.
const SCALE_TOLERANCE = 1e-3;

type FontMatrix = readonly [number, number, number, number, number, number];

const matrixOf = (operators: ReadonlyMap<number, CffOperator>): FontMatrix | undefined => {
  const operands = operators.get(FONT_MATRIX)?.operands;
  return operands === undefined ? undefined : [operands[0] ?? 0, operands[1] ?? 0, operands[2] ?? 0, operands[3] ?? 0, operands[4] ?? 0, operands[5] ?? 0];
};

// The linear part of the matrix that applies `first`, then `second`, as PostScript's concat composes them; translations are refused before, so none is carried.
const concat = (first: FontMatrix, second: FontMatrix): FontMatrix => [
  first[0] * second[0] + first[1] * second[2],
  first[0] * second[1] + first[1] * second[3],
  first[2] * second[0] + first[3] * second[2],
  first[2] * second[1] + first[3] * second[3],
  0,
  0,
];

const untranslated = (matrix: FontMatrix | undefined): boolean => matrix === undefined || (matrix[4] === 0 && matrix[5] === 0);

/**
 * Whether every glyph's outline is drawn at the scale `head` unitsPerEm gives, which the widths written from `hmtx` assume: each Font DICT's FontMatrix after the Top DICT's, a Font DICT's alone where the Top DICT has none, as FreeType, Ghostscript and MuPDF combine the linear parts, and the Top DICT's or the default where a Font DICT has none, must be [1/unitsPerEm 0 0 1/unitsPerEm 0 0] within SCALE_TOLERANCE.
 * No FontMatrix, the Top DICT's or a Font DICT's, may translate: Ghostscript adds the Top DICT's translation after a Font DICT's, as PostScript does, and FreeType leaves it out, so a font whose translations cancel in one reader is drawn an em away in the other.
 * The installed Unifont faces have 64 units to the em, no Top DICT FontMatrix and 1/64 in each Font DICT, and pass.
 */
export const hasUnitsPerEmScale = (layout: CffLayout, unitsPerEm: number): boolean => {
  const scale = 1 / unitsPerEm;
  const near = (value: number, expected: number): boolean => Math.abs(value - expected) <= SCALE_TOLERANCE * scale;
  const top = matrixOf(layout.topDict);
  if (!untranslated(top)) {
    return false;
  }
  return layout.fontDicts.every(dict => {
    const own = layout.keying === 'cid' ? matrixOf(dict.operators) : undefined;
    if (!untranslated(own)) {
      return false;
    }
    const matrix = own === undefined ? (top ?? DEFAULT_FONT_MATRIX) : top === undefined ? own : concat(own, top);
    return near(matrix[0], scale) && near(matrix[1], 0) && near(matrix[2], 0) && near(matrix[3], scale);
  });
};

/** The most glyphs a subset holds: a CharStrings INDEX counts its objects in a Card16 (Adobe Technical Note #5176, 5), and glyph 0 is .notdef, so CIDs 1 to 65,534 are left. */
export const MAX_CFF_SUBSET_CODES = 65_534;

/** A CFF subset, the source Font DICTs it holds, in the order it writes them, and whether its subroutines were renumbered. */
export interface CffSubset {
  readonly bytes: Uint8Array;
  readonly fontDicts: ReadonlyArray<number>;
  readonly renumbered: boolean;
}

// Adobe Technical Note #5176, 4, Table 3: an integer operand in the shortest of the encodings 32 to 254 and 28, else 29.
const dictInteger = (value: number): Array<number> => {
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  if (value >= 108 && value <= 1131) {
    return [247 + ((value - 108) >> 8), (value - 108) & 0xff];
  }
  if (value >= -1131 && value <= -108) {
    return [251 + ((-value - 108) >> 8), (-value - 108) & 0xff];
  }
  if (value >= -32_768 && value <= 32_767) {
    return [28, (value >> 8) & 0xff, value & 0xff];
  }
  return dictOffset(value);
};

// An offset written in the five-byte form whatever its value, so that a DICT's length does not depend on where its targets end up.
const dictOffset = (value: number): Array<number> => [29, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];

/** Writes into one buffer, from parts that are copies of the source table or bytes of their own. */
class ProgramWriter {
  readonly bytes: Uint8Array;
  private readonly table: Uint8Array;
  private at = 0;

  constructor(table: Uint8Array, length: number) {
    this.table = table;
    this.bytes = new Uint8Array(length);
  }

  write(bytes: ArrayLike<number>): void {
    this.bytes.set(bytes, this.at);
    this.at += bytes.length;
  }

  copy(start: number, end: number): void {
    this.bytes.set(this.table.subarray(start, end), this.at);
    this.at += end - start;
  }

  card(value: number, size: number): void {
    for (let shift = 8 * (size - 1); shift >= 0; shift -= 8) {
      this.bytes[this.at++] = Math.floor(value / 2 ** shift) & 0xff;
    }
  }
}

// Adobe Technical Note #5176, 5: the OffSize of an INDEX whose data, plus 1, the offsets reach.
const offSizeOf = (dataLength: number): number => (dataLength + 1 <= 0xff ? 1 : dataLength + 1 <= 0xff_ff ? 2 : dataLength + 1 <= 0xff_ff_ff ? 3 : 4);

const indexLength = (lengths: ReadonlyArray<number>): number => {
  if (lengths.length === 0) {
    return 2;
  }
  const data = lengths.reduce((sum, length) => sum + length, 0);
  return 3 + (lengths.length + 1) * offSizeOf(data) + data;
};

// Adobe Technical Note #5176, 5: Card16 count, OffSize and count + 1 offsets from 1, then the objects, which `writeObject` writes in order.
const writeIndex = (writer: ProgramWriter, lengths: ReadonlyArray<number>, writeObject: (object: number) => void): void => {
  writer.card(lengths.length, 2);
  if (lengths.length === 0) {
    return;
  }
  const data = lengths.reduce((sum, length) => sum + length, 0);
  const offSize = offSizeOf(data);
  writer.card(offSize, 1);
  let offset = 1;
  writer.card(offset, offSize);
  for (const length of lengths) {
    offset += length;
    writer.card(offset, offSize);
  }
  for (const object of lengths.keys()) {
    writeObject(object);
  }
};

const kept = (operators: ReadonlyMap<number, CffOperator>, keep: ReadonlySet<number>): Array<CffOperator> =>
  [...operators].flatMap(([key, operator]) => (keep.has(key) ? [operator] : []));

const lengths = (objects: ReadonlyArray<Uint8Array>): Array<number> => objects.map(object => object.length);

const asciiBytes = (text: string): Array<number> => Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));

const operatorsLength = (operators: ReadonlyArray<CffOperator>): number => operators.reduce((sum, operator) => sum + operator.end - operator.start, 0);

/**
 * A CID-keyed CFF font (Adobe Technical Note #5176) whose glyph c draws CID c: glyph 0 is the source's .notdef and glyph c the source glyph `glyphs[c − 1]`, so a glyph two CIDs show is held twice.
 * The Name INDEX holds `name`; the Top DICT holds ROS Adobe-Identity-0 (18), CIDCount, the source Top DICT's numeric font operators, and an identity charset (13, format 2). FDSelect (19, format 3) maps each glyph to a Font DICT of its source FD, the FDs used written in source order, each with its numeric font operators, FontMatrix included, and its Private DICT copied but for Subrs.
 * A name-keyed source becomes CID-keyed this way, its Top DICT's Private DICT the one Font DICT's, with the Top DICT's font operators kept in the Top DICT only; its Encoding and glyph names are left out.
 * The subroutines and charstrings are those of `plan`, by default planSubroutines's, which keeps the subroutines the glyphs reach; each distinct Private DICT and kept local Subr INDEX is written once, and a Private DICT whose INDEX keeps no subroutine has no Subrs.
 */
export const cffSubset = (
  table: Uint8Array,
  layout: CffLayout,
  name: string,
  glyphs: Uint16Array,
  plan: SubroutinePlan = planSubroutines(table, layout, [...glyphs]),
): CffSubset => {
  const count = glyphs.length + 1;
  const glyphOf = (gid: number): number => (gid === 0 ? 0 : (glyphs[gid - 1] ?? 0));
  const sourceFds = Array.from({ length: count }, (_, gid) => fdIndexOf(table, layout, glyphOf(gid)));
  const used = [...new Set(sourceFds)].toSorted((left, right) => left - right);
  const fdNumbers = new Map(used.map((fd, index) => [fd, index] as const));
  const fontDicts = used.flatMap(fd => {
    const dict = layout.fontDicts[fd];
    return dict === undefined ? [] : [dict];
  });
  const privates = [...new Set(fontDicts.map(dict => dict.privateDict))];
  const privateNumbers = new Map(privates.map((privateDict, index) => [privateDict, index] as const));
  // A count-0 Subr INDEX, or one the plan keeps nothing of, holds nothing to call, and is left out with its Subrs operator.
  const subrsOf = (privateDict: CffPrivateDict): CffIndex | undefined =>
    privateDict.subrs !== undefined && (plan.locals.get(privateDict.subrs)?.length ?? 0) > 0 ? privateDict.subrs : undefined;
  const subrIndexes = [...new Set(privates.flatMap(privateDict => subrsOf(privateDict) ?? []))];
  const localObjects = new Map(
    subrIndexes.map(subrs => [subrs, (plan.locals.get(subrs) ?? []).map(index => plan.charstring({ kind: 'local', subrs, index }))] as const),
  );
  const globalObjects = plan.globals.map(index => plan.charstring({ kind: 'global', index }));
  const charstrings = Array.from({ length: count }, (_, gid) => plan.charstring({ kind: 'glyph', index: glyphOf(gid) }));

  const nameBytes = asciiBytes(name);
  const strings = [asciiBytes('Adobe'), asciiBytes('Identity')];
  const topOperators = kept(layout.topDict, FONT_OPERATORS);
  // ROS (12 30), CIDCount (12 34), then charset (15), CharStrings (17), FDArray (12 36) and FDSelect (12 37), each a five-byte offset.
  const rosBytes = [...dictInteger(391), ...dictInteger(392), ...dictInteger(0), 12, 30, ...dictInteger(count), 12, 34];
  const topLength = rosBytes.length + operatorsLength(topOperators) + 6 + 6 + 7 + 7;
  const ranges: Array<readonly [number, number]> = [];
  for (const [gid, fd] of sourceFds.entries()) {
    const number = fdNumbers.get(fd) ?? 0;
    if (ranges.at(-1)?.[1] !== number) {
      ranges.push([gid, number]);
    }
  }
  // A name-keyed font's one Font DICT is its Top DICT, whose font operators the Top DICT already holds.
  const fontOperators = fontDicts.map(dict => (layout.keying === 'cid' ? kept(dict.operators, FONT_OPERATORS) : []));
  // Private (18) takes the size and offset as two five-byte operands.
  const fontLengths = fontOperators.map(operators => operatorsLength(operators) + 11);
  const privateOperators = privates.map(privateDict => kept(privateDict.operators, PRIVATE_OPERATORS));
  // Subrs (19) takes a five-byte offset.
  const privateLengths = privates.map((privateDict, index) => operatorsLength(privateOperators[index] ?? []) + (subrsOf(privateDict) === undefined ? 0 : 6));

  const header = 4;
  const nameAt = header;
  const topAt = nameAt + indexLength([nameBytes.length]);
  const stringsAt = topAt + indexLength([topLength]);
  const globalsAt = stringsAt + indexLength(strings.map(string => string.length));
  const charsetAt = globalsAt + indexLength(lengths(globalObjects));
  // Adobe Technical Note #5176, 13: format 2 covers glyphs 1 to count − 1 with one range from CID 1, whose nLeft counts the glyphs after the first.
  const charset = count > 1 ? [2, 0, 1, ((count - 2) >> 8) & 0xff, (count - 2) & 0xff] : [0];
  const fdSelectAt = charsetAt + charset.length;
  const charStringsAt = fdSelectAt + 5 + 3 * ranges.length;
  const fdArrayAt = charStringsAt + indexLength(lengths(charstrings));
  const privatesAt = fdArrayAt + indexLength(fontLengths);
  const privateOffsets: Array<number> = [];
  let at = privatesAt;
  for (const length of privateLengths) {
    privateOffsets.push(at);
    at += length;
  }
  const subrOffsets = new Map<CffIndex, number>();
  for (const subrs of subrIndexes) {
    subrOffsets.set(subrs, at);
    at += indexLength(lengths(localObjects.get(subrs) ?? []));
  }

  const writer = new ProgramWriter(table, at);
  const writeObjects = (objects: ReadonlyArray<Uint8Array>): void => {
    writeIndex(writer, lengths(objects), index => {
      writer.write(objects[index] ?? []);
    });
  };
  // Adobe Technical Note #5176, 6: major 1, minor 0, hdrSize 4 and the OffSize of absolute offsets, 4.
  writer.write([1, 0, 4, 4]);
  writeIndex(writer, [nameBytes.length], () => {
    writer.write(nameBytes);
  });
  writeIndex(writer, [topLength], () => {
    // Adobe Technical Note #5176, 18: ROS is the first operator of a CIDFont's Top DICT.
    writer.write(rosBytes);
    for (const operator of topOperators) {
      writer.copy(operator.start, operator.end);
    }
    writer.write([...dictOffset(charsetAt), 15, ...dictOffset(charStringsAt), 17, ...dictOffset(fdArrayAt), 12, 36, ...dictOffset(fdSelectAt), 12, 37]);
  });
  writeIndex(
    writer,
    strings.map(string => string.length),
    index => {
      writer.write(strings[index] ?? []);
    },
  );
  writeObjects(globalObjects);
  writer.write(charset);
  // Adobe Technical Note #5176, 19: format 3, the number of ranges, each range's first glyph and FD, and a sentinel of the glyph count.
  writer.write([3]);
  writer.card(ranges.length, 2);
  for (const [first, fd] of ranges) {
    writer.card(first, 2);
    writer.card(fd, 1);
  }
  writer.card(count, 2);
  writeObjects(charstrings);
  writeIndex(writer, fontLengths, index => {
    for (const operator of fontOperators[index] ?? []) {
      writer.copy(operator.start, operator.end);
    }
    const privateDict = fontDicts[index]?.privateDict;
    const privateIndex = privateDict === undefined ? 0 : (privateNumbers.get(privateDict) ?? 0);
    writer.write([...dictOffset(privateLengths[privateIndex] ?? 0), ...dictOffset(privateOffsets[privateIndex] ?? 0), 18]);
  });
  for (const [index, privateDict] of privates.entries()) {
    for (const operator of privateOperators[index] ?? []) {
      writer.copy(operator.start, operator.end);
    }
    const subrs = subrsOf(privateDict);
    // Adobe Technical Note #5176, 16: the Subrs offset counts from the start of the Private DICT.
    if (subrs !== undefined) {
      writer.write([...dictOffset((subrOffsets.get(subrs) ?? 0) - (privateOffsets[index] ?? 0)), 19]);
    }
  }
  for (const subrs of subrIndexes) {
    writeObjects(localObjects.get(subrs) ?? []);
  }
  return { bytes: writer.bytes, fontDicts: used, renumbered: plan.renumbered };
};
