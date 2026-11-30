import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { sfntReader } from '../trueType/sfnt.ts';

/** The limits a font file is read under. */
export interface FontFileLimits {
  readonly maxFontBytes: number;
  readonly maxFontTables: number;
  readonly copyInput: boolean;
}

/** The tables of a font file by tag, and the container they came from. */
export interface FontTables {
  readonly format: 'sfnt' | 'woff';
  readonly tables: ReadonlyMap<string, Uint8Array>;
}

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

const padded = (length: number): number => length + ((4 - (length % 4)) % 4);

const tagAt = (data: Uint8Array, offset: number): string =>
  String.fromCodePoint(data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0);

const truncated = (what: string, offset: number): ParseError => new ParseError(`${what} runs past the end of the font file`, offset, 'font-truncated');

const invalid = (what: string, offset: number): ParseError => new ParseError(what, offset, 'font-invalid');

// A copy that owns its memory: new Uint8Array copies the elements, where slice on a subclass such as Node.js Buffer returns a view.
const copyOf = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes);

const checkFlavor = (flavor: number): void => {
  if (flavor === OTTO) {
    throw new UnsupportedFeatureError('the font has CFF outlines, and only TrueType outlines are read', 'font-cff');
  }
  if (flavor === TTCF) {
    throw new UnsupportedFeatureError('the file is a font collection, and only single fonts are read', 'font-collection');
  }
};

const checkTableCount = (count: number, limits: FontFileLimits): void => {
  if (count > limits.maxFontTables) {
    throw new ResourceLimitError('max-font-tables', `the font has ${String(count)} tables, more than maxFontTables (${String(limits.maxFontTables)})`);
  }
};

// The OpenType specification's font file chapter, Table Directory: sfntVersion, numTables and three search fields, then a TableRecord of tag, checksum, offset and length for each table.
const readSfnt = (data: Uint8Array, limits: FontFileLimits): FontTables => {
  if (data.length > limits.maxFontBytes) {
    throw new ResourceLimitError('max-font-bytes', `the font has ${String(data.length)} bytes, more than maxFontBytes (${String(limits.maxFontBytes)})`);
  }
  if (data.length < SFNT_HEADER_BYTES) {
    throw truncated('the table directory', data.length);
  }
  const read = sfntReader(data);
  const count = read.u16(4);
  checkTableCount(count, limits);
  if (SFNT_HEADER_BYTES + SFNT_RECORD_BYTES * count > data.length) {
    throw truncated('the table directory', data.length);
  }
  const source = limits.copyInput ? copyOf(data) : data;
  const tables = new Map<string, Uint8Array>();
  const ranges: Array<{ readonly record: number; readonly offset: number; readonly end: number }> = [];
  for (let index = 0; index < count; index++) {
    const record = SFNT_HEADER_BYTES + SFNT_RECORD_BYTES * index;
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
    if (length > 0 && offset % 4 !== 0) {
      throw invalid(`the ${tag} table does not begin on a 4-byte boundary`, record + 8);
    }
    if (length > 0) {
      ranges.push({ record, offset, end: offset + length });
    }
    tables.set(tag, source.subarray(offset, offset + length));
  }
  // No two tables share a byte; ties keep directory order, so the later record is the one reported.
  let previousEnd = 0;
  for (const range of ranges.toSorted((left, right) => left.offset - right.offset)) {
    if (range.offset < previousEnd) {
      throw invalid('a table overlaps the table before it', range.record + 8);
    }
    previousEnd = range.end;
  }
  return { format: 'sfnt', tables };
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
  checkFlavor(flavor);
  if (flavor !== TRUETYPE && flavor !== APPLE_TRUETYPE) {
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
  return { format: 'woff', tables };
};

/**
 * The tables of a TrueType font file, either an sfnt or a WOFF 1.0 file.
 * WOFF2 files, collections and fonts with CFF outlines throw UnsupportedFeatureError; a malformed container throws ParseError with a `font-*` reason and the byte offset in the file.
 */
export const readFontTables = (data: Uint8Array, limits: FontFileLimits): FontTables => {
  if (data.length < 4) {
    throw truncated('the font file signature', data.length);
  }
  const signature = sfntReader(data).u32(0);
  if (signature === WOFF) {
    return readWoff(data, limits);
  }
  if (signature === WOFF2) {
    throw new UnsupportedFeatureError('the font is a WOFF2 file, and only WOFF 1.0 is read', 'font-woff2');
  }
  checkFlavor(signature);
  if (signature !== TRUETYPE && signature !== APPLE_TRUETYPE) {
    throw invalid('the file is not a TrueType font or a WOFF file', 0);
  }
  return readSfnt(data, limits);
};
