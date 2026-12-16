import type { NameTable } from './fontMetrics.ts';

import { allocateBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { sfntReader } from '../trueType/sfnt.ts';

import { readName } from './fontMetrics.ts';

/** The limits a font file is read under. */
export interface FontFileLimits {
  readonly maxFontBytes: number;
  readonly maxFontTables: number;
  readonly maxFontFaces: number;
  readonly maxFontNameRecords: number;
  readonly copyInput: boolean;
}

/** The options that set `FontFileLimits`, each a positive integer when present. */
export interface FontFileLimitOptions {
  readonly maxFontBytes?: number | undefined;
  readonly maxFontTables?: number | undefined;
  readonly maxFontFaces?: number | undefined;
  readonly maxFontNameRecords?: number | undefined;
  readonly copyInput?: boolean | undefined;
}

const DEFAULT_MAX_FONT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FONT_TABLES = 256;
const DEFAULT_MAX_FONT_FACES = 256;
const DEFAULT_MAX_FONT_NAME_RECORDS = 1024 * 1024;

const positiveInteger = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new InvalidArgumentError(`${name} must be a positive integer`);
  }
  return value;
};

/** The limits the options set, with the defaults for those they leave out; a limit that is not a positive integer throws InvalidArgumentError. */
export const fontFileLimits = (options: FontFileLimitOptions): FontFileLimits => ({
  maxFontBytes: positiveInteger(options.maxFontBytes ?? DEFAULT_MAX_FONT_BYTES, 'maxFontBytes'),
  maxFontTables: positiveInteger(options.maxFontTables ?? DEFAULT_MAX_FONT_TABLES, 'maxFontTables'),
  maxFontFaces: positiveInteger(options.maxFontFaces ?? DEFAULT_MAX_FONT_FACES, 'maxFontFaces'),
  maxFontNameRecords: positiveInteger(options.maxFontNameRecords ?? DEFAULT_MAX_FONT_NAME_RECORDS, 'maxFontNameRecords'),
  copyInput: options.copyInput ?? true,
});

/** The outline format of a face: TrueType `glyf` outlines, a `CFF ` table, or a `CFF2` table. */
export type FontOutlines = 'truetype' | 'cff' | 'cff2';

/** The tables of one font by tag, the container they came from, and the outline format its sfnt version and tables declare. */
export interface FontTables {
  readonly format: 'sfnt' | 'woff' | 'collection';
  readonly outlines: FontOutlines;
  readonly tables: ReadonlyMap<string, Uint8Array>;
}

/** A face of a font file selected by its index from 0, or by its PostScript name (`name` ID 6). */
export type FontFaceSelector = number | string;

// The OpenType specification's font file chapter: sfntVersion 0x00010000 for TrueType outlines, 'OTTO' for CFF data, and 'ttcf' for a font collection header; Apple's TrueType Reference Manual also uses 'true'.
const TRUETYPE = 0x00_01_00_00;
const APPLE_TRUETYPE = 0x74_72_75_65;
const OTTO = 0x4f_54_54_4f;
const TTCF = 0x74_74_63_66;
// W3C WOFF File Format 1.0, 4: signature 'wOFF'; WOFF File Format 2.0, 5.1: signature 'wOF2'.
const WOFF = 0x77_4f_46_46;
const WOFF2 = 0x77_4f_46_32;

const WOFF_HEADER_BYTES = 44;
const WOFF_ENTRY_BYTES = 20;
const SFNT_HEADER_BYTES = 12;
const SFNT_RECORD_BYTES = 16;
const TTC_HEADER_BYTES = 12;
// The font file chapter, TTC Header: version 2.0 adds ulDsigTag, ulDsigLength and ulDsigOffset after the offset array.
const TTC_DSIG_BYTES = 12;

const padded = (length: number): number => length + ((4 - (length % 4)) % 4);

const tagAt = (data: Uint8Array, offset: number): string =>
  String.fromCodePoint(data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0);

const truncated = (what: string, offset: number): ParseError => new ParseError(`${what} runs past the end of the font file`, offset, 'font-truncated');

const invalid = (what: string, offset: number): ParseError => new ParseError(what, offset, 'font-invalid');

// A copy that owns its memory, where slice on a subclass such as Node.js Buffer returns a view.
const copyOf = (bytes: Uint8Array): Uint8Array => {
  const copy = allocateBytes(bytes.length, 'a copy of a font table');
  copy.set(bytes);
  return copy;
};

const checkTableCount = (count: number, limits: FontFileLimits): void => {
  if (count > limits.maxFontTables) {
    throw new ResourceLimitError('max-font-tables', `the font has ${String(count)} tables, more than maxFontTables (${String(limits.maxFontTables)})`);
  }
};

const checkFileSize = (data: Uint8Array, limits: FontFileLimits): void => {
  if (data.length > limits.maxFontBytes) {
    throw new ResourceLimitError('max-font-bytes', `the font has ${String(data.length)} bytes, more than maxFontBytes (${String(limits.maxFontBytes)})`);
  }
};

// The font file chapter: an sfntVersion of 'OTTO' marks CFF data, which the CFF2 chapter stores in a 'CFF2' table instead of a 'CFF ' table.
const outlinesOf = (flavor: number, tables: ReadonlyMap<string, Uint8Array>): FontOutlines => {
  if (flavor !== OTTO) {
    return 'truetype';
  }
  return tables.has('CFF2') && !tables.has('CFF ') ? 'cff2' : 'cff';
};

/** Whether every table must begin on a four-byte boundary, as the font file chapter requires, or may begin anywhere, as tables of collections in circulation do. */
type TableAlignment = 'required' | 'any';

/**
 * The table directory at `at` in the file: sfntVersion, numTables and three search fields, then a TableRecord of tag, checksum, offset and length for each table (the OpenType specification's font file chapter, Table Directory).
 * Table offsets count from the start of the file, in a single font and in a collection alike. The tables are views of `data`, and every offset reported is in the file.
 */
const readDirectory = (data: Uint8Array, at: number, limits: FontFileLimits, alignment: TableAlignment): ReadonlyMap<string, Uint8Array> => {
  if (at + SFNT_HEADER_BYTES > data.length) {
    throw truncated('the table directory', data.length);
  }
  const read = sfntReader(data);
  const count = read.u16(at + 4);
  checkTableCount(count, limits);
  if (at + SFNT_HEADER_BYTES + SFNT_RECORD_BYTES * count > data.length) {
    throw truncated('the table directory', data.length);
  }
  const tables = new Map<string, Uint8Array>();
  const ranges: Array<{ readonly record: number; readonly offset: number; readonly end: number }> = [];
  for (let index = 0; index < count; index++) {
    const record = at + SFNT_HEADER_BYTES + SFNT_RECORD_BYTES * index;
    const tag = tagAt(data, record);
    const offset = read.u32(record + 8);
    const length = read.u32(record + 12);
    if (offset + length > data.length) {
      throw truncated(`the ${tag} table`, record + 8);
    }
    if (tables.has(tag)) {
      throw invalid(`the ${tag} table is listed twice`, record);
    }
    // The font file chapter, Table Directory: every table begins on a four-byte boundary. An empty table occupies no bytes and is not checked.
    if (alignment === 'required' && length > 0 && offset % 4 !== 0) {
      throw invalid(`the ${tag} table does not begin on a 4-byte boundary`, record + 8);
    }
    if (length > 0) {
      ranges.push({ record, offset, end: offset + length });
    }
    tables.set(tag, data.subarray(offset, offset + length));
  }
  // No two tables of one font share a byte; ties keep directory order, so the later record is the one reported. Faces of a collection may share tables with each other.
  let previousEnd = 0;
  for (const range of ranges.toSorted((left, right) => left.offset - right.offset)) {
    if (range.offset < previousEnd) {
      throw invalid('a table overlaps the table before it', range.record + 8);
    }
    previousEnd = range.end;
  }
  return tables;
};

// Each table copied on its own, so that a face of a collection keeps only its own tables.
const owned = (tables: ReadonlyMap<string, Uint8Array>, limits: FontFileLimits): ReadonlyMap<string, Uint8Array> =>
  limits.copyInput ? new Map([...tables].map(([tag, bytes]) => [tag, copyOf(bytes)] as const)) : tables;

/**
 * The offsets of the table directories of a font collection (the font file chapter, TTC Header): the tag 'ttcf', majorVersion 1 or 2 with minorVersion 0, numFonts, then an Offset32 from the start of the file to each face's table directory; version 2.0 adds three DSIG fields, which are skipped.
 * numFonts is checked against maxFontFaces before the offset array is read.
 */
const readCollectionHeader = (data: Uint8Array, limits: FontFileLimits): ReadonlyArray<number> => {
  checkFileSize(data, limits);
  if (data.length < TTC_HEADER_BYTES) {
    throw truncated('the collection header', data.length);
  }
  const read = sfntReader(data);
  const major = read.u16(4);
  const minor = read.u16(6);
  if ((major !== 1 && major !== 2) || minor !== 0) {
    throw invalid(`the collection header version ${String(major)}.${String(minor)} is neither 1.0 nor 2.0`, 4);
  }
  const count = read.u32(8);
  if (count === 0) {
    throw invalid('the collection holds no fonts', 8);
  }
  if (count > limits.maxFontFaces) {
    throw new ResourceLimitError('max-font-faces', `the collection holds ${String(count)} fonts, more than maxFontFaces (${String(limits.maxFontFaces)})`);
  }
  const headerEnd = TTC_HEADER_BYTES + 4 * count + (major === 2 ? TTC_DSIG_BYTES : 0);
  if (headerEnd > data.length) {
    throw truncated('the collection header', data.length);
  }
  const offsets: Array<number> = [];
  for (let index = 0; index < count; index++) {
    const field = TTC_HEADER_BYTES + 4 * index;
    const offset = read.u32(field);
    if (offset < headerEnd) {
      throw invalid(`the table directory of font ${String(index)} begins inside the collection header`, field);
    }
    if (offset + SFNT_HEADER_BYTES > data.length) {
      throw truncated(`the table directory of font ${String(index)}`, field);
    }
    offsets.push(offset);
  }
  return offsets;
};

// A face's table directory inside a collection; its sfntVersion names TrueType or CFF outlines, never another collection.
const readCollectionFace = (data: Uint8Array, at: number, limits: FontFileLimits): FontTables => {
  const flavor = sfntReader(data).u32(at);
  if (flavor !== TRUETYPE && flavor !== APPLE_TRUETYPE && flavor !== OTTO) {
    throw invalid('a font of the collection is not a TrueType or OpenType font', at);
  }
  const tables = readDirectory(data, at, limits, 'any');
  return { format: 'collection', outlines: outlinesOf(flavor, tables), tables };
};

const readSfnt = (data: Uint8Array, limits: FontFileLimits): FontTables => {
  checkFileSize(data, limits);
  const tables = readDirectory(data, 0, limits, 'required');
  return { format: 'sfnt', outlines: outlinesOf(sfntReader(data).u32(0), tables), tables };
};

interface WoffEntry {
  readonly tag: string;
  /** The byte offset of the entry in the table directory. */
  readonly record: number;
  readonly offset: number;
  readonly compLength: number;
  readonly origLength: number;
}

// W3C WOFF File Format 1.0, 6: a compressed table is a zlib stream that inflates to exactly origLength bytes, and a table that fails to decompress makes the file invalid.
const inflateTable = (data: Uint8Array, entry: WoffEntry): Uint8Array => {
  const stream = data.subarray(entry.offset, entry.offset + entry.compLength);
  let inflated: ReturnType<typeof inflateZlib>;
  try {
    inflated = inflateZlib(stream, { maxOutputBytes: entry.origLength });
  } catch (error) {
    if (error instanceof ParseError) {
      throw invalid(`the ${entry.tag} table does not inflate: ${error.message}`, entry.offset + error.offset);
    }
    if (error instanceof ResourceLimitError) {
      throw invalid(`the ${entry.tag} table inflates past its origLength of ${String(entry.origLength)} bytes`, entry.offset);
    }
    if (error instanceof UnsupportedFeatureError) {
      throw invalid(`the ${entry.tag} table does not inflate: ${error.message}`, entry.offset);
    }
    throw error;
  }
  const [warning] = inflated.warnings;
  if (warning !== undefined) {
    throw invalid(`the ${entry.tag} table's zlib stream has a ${warning.code} finding`, entry.offset + warning.offset);
  }
  if (inflated.data.length !== entry.origLength) {
    throw invalid(`the ${entry.tag} table inflates to ${String(inflated.data.length)} bytes, not its origLength of ${String(entry.origLength)}`, entry.offset);
  }
  return inflated.data;
};

// W3C WOFF File Format 1.0, 5: tables are zero-padded to the next 4-byte boundary; 3 makes any other data between blocks invalid.
const checkPadding = (data: Uint8Array, from: number, to: number): void => {
  for (let at = from; at < to; at++) {
    if (data[at] !== 0) {
      throw invalid('a padding byte is not zero', at);
    }
  }
};

// The extended metadata and private data blocks after the font tables (W3C WOFF File Format 1.0, 4, 7 and 8): each offset is zero exactly when its block is absent, metadata follows the last table immediately, private data starts on the next 4-byte boundary after the block before it and ends the file, the last table keeps its padding when no block follows it, and nothing but up to three zero bytes of padding follows the last block (3).
const checkTrailingBlocks = (data: Uint8Array, tablesEnd: number): void => {
  const read = sfntReader(data);
  const length = data.length;
  const [metaOffset, metaLength, metaOrigLength, privOffset, privLength] = [24, 28, 32, 36, 40].map(field => read.u32(field));
  if (metaOffset === undefined || metaLength === undefined || metaOrigLength === undefined || privOffset === undefined || privLength === undefined) {
    throw truncated('the WOFF header', length);
  }
  let end = tablesEnd;
  if (metaOffset === 0) {
    if (metaLength !== 0 || metaOrigLength !== 0) {
      throw invalid('the WOFF header has a metadata length but no metadata offset', 28);
    }
  } else {
    if (metaOffset !== padded(end)) {
      throw invalid('the metadata block does not follow the last font table', 24);
    }
    if (metaOffset + metaLength > length) {
      throw truncated('the metadata block', 24);
    }
    checkPadding(data, end, metaOffset);
    end = metaOffset + metaLength;
  }
  if (privOffset === 0) {
    if (privLength !== 0) {
      throw invalid('the WOFF header has a private data length but no private data offset', 40);
    }
  } else {
    if (privOffset !== padded(end)) {
      throw invalid('the private data block does not start on the 4-byte boundary after the block before it', 36);
    }
    if (privOffset + privLength > length) {
      throw truncated('the private data block', 36);
    }
    checkPadding(data, end, privOffset);
    end = privOffset + privLength;
  }
  if (length > padded(end) || (privOffset !== 0 && length !== end)) {
    throw invalid('the WOFF file has data after its last block', end);
  }
  if (metaOffset === 0 && privOffset === 0 && length < padded(end)) {
    throw invalid('the last font table is not padded to a 4-byte boundary', length);
  }
  checkPadding(data, end, length);
};

// W3C WOFF File Format 1.0, 4 (header), 5 (table directory) and 6 (font data tables).
const readWoff = (data: Uint8Array, limits: FontFileLimits): FontTables => {
  if (data.length < WOFF_HEADER_BYTES) {
    throw truncated('the WOFF header', data.length);
  }
  const read = sfntReader(data);
  const flavor = read.u32(4);
  // WOFF 1.0, 4: flavor is the sfnt version of the one font the file wraps.
  if (flavor === TTCF) {
    throw new UnsupportedFeatureError('the WOFF flavor is a font collection, and a WOFF 1.0 file wraps one font', 'font-collection');
  }
  if (flavor !== TRUETYPE && flavor !== APPLE_TRUETYPE && flavor !== OTTO) {
    throw new UnsupportedFeatureError(`the WOFF flavor ${flavor.toString(16)} is not an sfnt version this reader knows`, 'font-flavor');
  }
  const length = read.u32(8);
  if (length > data.length) {
    throw truncated('the WOFF length field', data.length);
  }
  if (length < data.length) {
    throw invalid(`the WOFF file has ${String(data.length - length)} bytes past its length field`, length);
  }
  if (read.u16(14) !== 0) {
    throw invalid('the WOFF reserved field is not zero', 14);
  }
  const count = read.u16(12);
  checkTableCount(count, limits);
  const directoryEnd = WOFF_HEADER_BYTES + WOFF_ENTRY_BYTES * count;
  if (directoryEnd > length) {
    throw truncated('the WOFF table directory', length);
  }
  const entries: Array<WoffEntry> = [];
  // WOFF 1.0, 4 gives the computation of totalSfntSize: the sfnt header, a 16-byte record per table, and each table padded to a multiple of four bytes.
  let sfntSize = SFNT_HEADER_BYTES + SFNT_RECORD_BYTES * count;
  for (let index = 0; index < count; index++) {
    const record = WOFF_HEADER_BYTES + WOFF_ENTRY_BYTES * index;
    const entry = { tag: tagAt(data, record), record, offset: read.u32(record + 4), compLength: read.u32(record + 8), origLength: read.u32(record + 12) };
    entries.push(entry);
    sfntSize += padded(entry.origLength);
  }
  // Both sizes are checked before any table is inflated, so a file cannot make the reader inflate more than maxFontBytes.
  const totalSfntSize = read.u32(16);
  if (totalSfntSize > limits.maxFontBytes || sfntSize > limits.maxFontBytes) {
    throw new ResourceLimitError(
      'max-font-bytes',
      `the font unwraps to ${String(Math.max(totalSfntSize, sfntSize))} bytes, more than maxFontBytes (${String(limits.maxFontBytes)})`,
    );
  }
  if (totalSfntSize !== sfntSize) {
    throw invalid(`the WOFF totalSfntSize is ${String(totalSfntSize)}, not the ${String(sfntSize)} bytes its tables need`, 16);
  }
  const tags = new Set<string>();
  for (const entry of entries) {
    if (tags.has(entry.tag)) {
      throw invalid(`the ${entry.tag} table is listed twice`, entry.record);
    }
    tags.add(entry.tag);
    // WOFF 1.0, 5: a compLength greater than origLength makes the table invalid.
    if (entry.compLength > entry.origLength) {
      throw invalid(`the ${entry.tag} table's compLength exceeds its origLength`, entry.record + 8);
    }
    if (entry.offset + entry.compLength > length) {
      throw truncated(`the ${entry.tag} table`, entry.record + 4);
    }
    // WOFF 1.0, 5: tables begin on 4-byte boundaries; the layout check below covers every table that holds bytes.
    if (entry.compLength === 0 && entry.offset % 4 !== 0) {
      throw invalid(`the ${entry.tag} table does not begin on a 4-byte boundary`, entry.record + 4);
    }
  }
  // WOFF 1.0, 3, 5 and 6: the tables follow the table directory without gaps or overlaps, each beginning on a 4-byte boundary after at most three bytes of padding.
  // An empty table occupies no bytes, so it overlaps nothing and leaves no gap wherever its offset points.
  let tablesEnd = directoryEnd;
  for (const entry of entries.filter(item => item.compLength > 0).toSorted((left, right) => left.offset - right.offset)) {
    if (entry.offset !== padded(tablesEnd)) {
      throw invalid(
        `the ${entry.tag} table ${entry.offset < padded(tablesEnd) ? 'overlaps the data before it' : 'leaves a gap after the data before it'}`,
        entry.record + 4,
      );
    }
    checkPadding(data, tablesEnd, entry.offset);
    tablesEnd = entry.offset + entry.compLength;
  }
  checkTrailingBlocks(data, tablesEnd);
  const tables = new Map<string, Uint8Array>();
  for (const entry of entries) {
    // WOFF 1.0, 5: a table whose compLength equals its origLength is stored uncompressed.
    const stored = data.subarray(entry.offset, entry.offset + entry.compLength);
    tables.set(entry.tag, entry.compLength === entry.origLength ? (limits.copyInput ? copyOf(stored) : stored) : inflateTable(data, entry));
  }
  return { format: 'woff', outlines: outlinesOf(flavor, tables), tables };
};

const signatureOf = (data: Uint8Array): number => {
  if (data.length < 4) {
    throw truncated('the font file signature', data.length);
  }
  return sfntReader(data).u32(0);
};

// The one font of an sfnt or WOFF 1.0 file.
const readSingleFont = (data: Uint8Array, signature: number, limits: FontFileLimits): FontTables => {
  if (signature === WOFF) {
    return readWoff(data, limits);
  }
  if (signature === WOFF2) {
    throw new UnsupportedFeatureError('the font is a WOFF2 file, and only WOFF 1.0 is read', 'font-woff2');
  }
  if (signature !== TRUETYPE && signature !== APPLE_TRUETYPE && signature !== OTTO) {
    throw invalid('the file is not a TrueType or OpenType font, a font collection or a WOFF file', 0);
  }
  return readSfnt(data, limits);
};

/**
 * Every face of a font file: each font of a collection in the order of its header, or the one font of an sfnt or WOFF 1.0 file, with tables that are views of the file's bytes wherever they are stored uncompressed.
 * Fonts with CFF2 outlines are read too; WOFF2 files throw UnsupportedFeatureError, and a malformed container throws ParseError with a `font-*` reason and the byte offset in the file.
 */
export const readFontFaces = (data: Uint8Array, limits: FontFileLimits): ReadonlyArray<FontTables> => {
  const signature = signatureOf(data);
  if (signature === TTCF) {
    return readCollectionHeader(data, limits).map(at => readCollectionFace(data, at, limits));
  }
  return [readSingleFont(data, signature, limits)];
};

const nameKey = (table: Uint8Array): string => `${String(table.byteOffset)}:${String(table.length)}`;

// Faces of a collection may list one name table at exactly one offset and length, which is then read once. Name tables that overlap otherwise would let one file make every face read the same records again, so they are refused before any is read, and the records read stay within the file's bytes.
const checkNameRanges = (data: Uint8Array, tables: ReadonlyArray<Uint8Array>): void => {
  const distinct = new Map(tables.flatMap(table => (table.length > 0 ? [[nameKey(table), table] as const] : [])));
  let end = 0;
  for (const table of [...distinct.values()].toSorted((left, right) => left.byteOffset - right.byteOffset || left.length - right.length)) {
    if (table.byteOffset < end) {
      throw new ParseError('the name tables of two fonts overlap without coinciding', table.byteOffset - data.byteOffset, 'font-name-overlap');
    }
    end = Math.max(end, table.byteOffset + table.length);
  }
};

/**
 * The PostScript and family names of each face of `data`, from its `name` table; a table that several faces list at the same offset and length is read once.
 * Two faces' `name` tables that overlap without coinciding throw ParseError with reason `font-name-overlap` before any is read, and the records of the tables read count against maxFontNameRecords before each is read.
 */
export const faceNames = (data: Uint8Array, faces: ReadonlyArray<FontTables>, limits: FontFileLimits): ReadonlyArray<NameTable | undefined> => {
  const tables = faces.map(face => face.tables.get('name'));
  checkNameRanges(
    data,
    tables.filter(table => table !== undefined),
  );
  const read = new Map<string, NameTable>();
  let records = 0;
  return tables.map(table => {
    if (table === undefined) {
      return undefined;
    }
    const key = nameKey(table);
    const known = read.get(key);
    if (known !== undefined) {
      return known;
    }
    // OpenType 1.9.1, name: count at 2; a table too short to hold it is refused by readName.
    records += table.length >= 4 ? (table[2] ?? 0) * 256 + (table[3] ?? 0) : 0;
    if (records > limits.maxFontNameRecords) {
      throw new ResourceLimitError(
        'max-font-name-records',
        `the name tables read hold ${String(records)} records, more than maxFontNameRecords (${String(limits.maxFontNameRecords)})`,
      );
    }
    const names = readName(table);
    read.set(key, names);
    return names;
  });
};

const faceMissing = (face: FontFaceSelector, count: number): InvalidArgumentError =>
  new InvalidArgumentError(
    typeof face === 'number'
      ? `face ${String(face)} is not an index from 0 to ${String(count - 1)}`
      : `no face of the font file has the PostScript name "${face}"`,
    'font-face',
  );

const cff2Refused = (): UnsupportedFeatureError =>
  new UnsupportedFeatureError('the font has CFF2 outlines, and only TrueType and CFF outlines are read', 'font-cff2');

/** The tables of one font with TrueType or CFF outlines. */
export interface OutlineFontTables extends FontTables {
  readonly outlines: 'truetype' | 'cff';
}

/**
 * The tables of one font with TrueType or CFF outlines, from an sfnt, a WOFF 1.0 file or a font collection.
 * A collection needs `face`, an index from 0 or a PostScript name, and throws InvalidArgumentError with reason `font-face-required` without one; a single font is face 0. A face the file does not have throws InvalidArgumentError with reason `font-face`.
 * Selecting by name reads every face's table directory and `name` table, at most maxFontFaces × maxFontTables directory records and maxFontNameRecords name records, and takes the first face whose PostScript name equals `face`; selecting by index reads only that face's directory.
 * WOFF2 files and fonts with CFF2 outlines throw UnsupportedFeatureError with reason `font-woff2` or `font-cff2`; a malformed container throws ParseError with a `font-*` reason and the byte offset in the file.
 */
export const readFontTables = (data: Uint8Array, limits: FontFileLimits, face?: FontFaceSelector): OutlineFontTables => {
  if (typeof face === 'number' && (!Number.isSafeInteger(face) || face < 0)) {
    throw new InvalidArgumentError(`face ${String(face)} is neither an index from 0 nor a PostScript name`, 'font-face');
  }
  const signature = signatureOf(data);
  if (signature === TTCF) {
    const offsets = readCollectionHeader(data, limits);
    if (face === undefined) {
      throw new InvalidArgumentError(
        `the file is a collection of ${String(offsets.length)} fonts, and face selects one by index or PostScript name`,
        'font-face-required',
      );
    }
    let selected: FontTables | undefined;
    if (typeof face === 'number') {
      const at = offsets[face];
      selected = at === undefined ? undefined : readCollectionFace(data, at, limits);
    } else {
      const faces = offsets.map(at => readCollectionFace(data, at, limits));
      const names = faceNames(data, faces, limits);
      selected = faces.find((_, index) => names[index]?.postScriptName === face);
    }
    if (selected === undefined) {
      throw faceMissing(face, offsets.length);
    }
    const { outlines } = selected;
    if (outlines === 'cff2') {
      throw cff2Refused();
    }
    return { format: selected.format, outlines, tables: owned(selected.tables, limits) };
  }
  const single = readSingleFont(data, signature, limits);
  if (face !== undefined && face !== 0 && (typeof face === 'number' || faceNames(data, [single], limits)[0]?.postScriptName !== face)) {
    throw faceMissing(face, 1);
  }
  const { outlines } = single;
  if (outlines === 'cff2') {
    throw cff2Refused();
  }
  // readWoff copies or inflates every table it returns.
  return { format: single.format, outlines, tables: single.format === 'woff' ? single.tables : owned(single.tables, limits) };
};
