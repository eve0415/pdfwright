import type { ParseReason } from '../../error/parseError.ts';
import type { FontFileLimits } from './fontTables.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticCollection } from '../../testing/syntheticCollection.ts';
import { syntheticFontTables, syntheticSfnt, syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { woffFile } from '../testing/woffFile.ts';
import { findTable } from '../trueType/sfnt.ts';

import { readFontTables } from './fontTables.ts';
import { listFontFaces } from './listFontFaces.ts';

const FONT = syntheticTrueType({
  name: 'PdfwrightTest',
  glyphs: [{ advance: 500, box: [50, 0, 450, 700] }, { advance: 600, box: [0, -200, 600, 800] }, { advance: 400, box: [100, 0, 300, 500] }, { advance: 250 }],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x20, 3],
  ],
});

const TAGS = ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'vhea', 'vmtx'];

const LIMITS: FontFileLimits = { maxFontBytes: 1024 * 1024, maxFontTables: 64, maxFontFaces: 16, maxFontNameRecords: 1024 * 1024, copyInput: true };

const read16 = (data: Uint8Array, offset: number): number => (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
const read32 = (data: Uint8Array, offset: number): number => read16(data, offset) * 65_536 + read16(data, offset + 2);

// A copy of the bytes with a big-endian field replaced.
const patched = (data: Uint8Array, offset: number, value: number, width: 2 | 4 = 4): Uint8Array => {
  const copy = data.slice();
  for (let index = 0; index < width; index++) {
    copy[offset + index] = Math.floor(value / 256 ** (width - 1 - index)) % 256;
  }
  return copy;
};

const withBytes = (data: Uint8Array, offset: number, bytes: ReadonlyArray<number>): Uint8Array => {
  const copy = data.slice();
  copy.set(bytes, offset);
  return copy;
};

// The bytes appended to a WOFF file, with its length field updated.
const extended = (woff: Uint8Array, extra: number): Uint8Array => {
  const copy = new Uint8Array(woff.length + extra);
  copy.set(woff);
  return patched(copy, 8, copy.length);
};

// Bytes whose slice returns a view of the same memory, as a Node.js Buffer's does.
class AliasingBytes extends Uint8Array {
  override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
    return this.subarray(start, end);
  }
}

// FONT with a table under this tag added as the last record of its directory and placed at the end of the file.
const withExtraTable = (tag: string, extra: Uint8Array = new Uint8Array()): Uint8Array => {
  const tables = [...TAGS.map(name => [name, findTable(FONT, name) ?? new Uint8Array()] as const), [tag, extra] as const];
  const bytes = [...FONT.subarray(0, 4), Math.floor(tables.length / 256), tables.length % 256, ...FONT.subarray(6, 12)];
  let offset = 12 + 16 * tables.length;
  for (const [name, data] of tables) {
    bytes.push(
      ...Array.from(name, character => character.codePointAt(0) ?? 0),
      0,
      0,
      0,
      0,
      ...[24, 16, 8, 0].map(shift => Math.floor(offset / 2 ** shift) % 256),
      ...[24, 16, 8, 0].map(shift => Math.floor(data.length / 2 ** shift) % 256),
    );
    offset += data.length + ((4 - (data.length % 4)) % 4);
  }
  for (const [, data] of tables) {
    bytes.push(...data, ...Array.from({ length: (4 - (data.length % 4)) % 4 }, () => 0));
  }
  return Uint8Array.from(bytes);
};

const tablesOf = (data: Uint8Array, limits: FontFileLimits = LIMITS): Record<string, Uint8Array> => Object.fromEntries(readFontTables(data, limits).tables);

const sfntTables = (): Record<string, Uint8Array> => Object.fromEntries(TAGS.map(tag => [tag, findTable(FONT, tag) ?? new Uint8Array()]));

// The directory entry of the table with this tag: its byte offset in the file and its fields.
const entry = (woff: Uint8Array, tag: string) => {
  for (let index = 0; index < read16(woff, 12); index++) {
    const record = 44 + 20 * index;
    if (String.fromCodePoint(...woff.subarray(record, record + 4)) === tag) {
      return { record, offset: read32(woff, record + 4), compLength: read32(woff, record + 8), origLength: read32(woff, record + 12) };
    }
  }
  throw new Error(`the WOFF file has no ${tag} table`);
};

// The entry whose data comes last in the file.
const lastEntry = (woff: Uint8Array): ReturnType<typeof entry> =>
  TAGS.map(tag => entry(woff, tag)).reduce((last, current) => (current.offset > last.offset ? current : last));

// The reason and offset of the ParseError a run throws; any other outcome fails the test.
const parseFailure = (run: () => void): readonly [ParseReason | undefined, number] => {
  try {
    run();
  } catch (error) {
    if (error instanceof ParseError) {
      return [error.reason, error.offset];
    }
    throw error;
  }
  throw new Error('the run did not throw');
};

describe('sfnt font files', () => {
  it('reads every table of the directory', () => {
    const { format, tables } = readFontTables(FONT, LIMITS);
    expect([format, Object.fromEntries(tables)]).toStrictEqual(['sfnt', sfntTables()]);
  });

  it('accepts the Apple TrueType version and refuses other signatures by kind', () => {
    expect(tablesOf(withBytes(FONT, 0, [0x74, 0x72, 0x75, 0x65]))).toStrictEqual(sfntTables());
    const otto = readFontTables(withBytes(FONT, 0, [0x4f, 0x54, 0x54, 0x4f]), LIMITS);
    expect([otto.outlines, Object.fromEntries(otto.tables)]).toStrictEqual(['cff', sfntTables()]);
    // A 'ttcf' signature is read as a collection header, whose version field here holds numTables and searchRange.
    expect(parseFailure(() => readFontTables(withBytes(FONT, 0, [0x74, 0x74, 0x63, 0x66]), LIMITS))).toStrictEqual(['font-invalid', 4]);
    expect(() => readFontTables(withBytes(FONT, 0, [0x77, 0x4f, 0x46, 0x32]), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-woff2' }),
    );
    expect(parseFailure(() => readFontTables(withBytes(FONT, 0, [0x00, 0x02, 0x00, 0x00]), LIMITS))).toStrictEqual(['font-invalid', 0]);
    expect(parseFailure(() => readFontTables(FONT.subarray(0, 3), LIMITS))).toStrictEqual(['font-truncated', 3]);
    expect(parseFailure(() => readFontTables(FONT.subarray(0, 11), LIMITS))).toStrictEqual(['font-truncated', 11]);
  });

  it('refuses a directory or table that runs past the end, and a tag listed twice', () => {
    expect(parseFailure(() => readFontTables(FONT.subarray(0, 12 + 16 * 12 - 1), LIMITS))).toStrictEqual(['font-truncated', 12 + 16 * 12 - 1]);
    // The last record, vmtx, is also the last table in the file; its length reaches exactly to the end of the file, then one byte past it.
    const record = 12 + 16 * 11;
    const offset = read32(FONT, record + 8);
    expect(tablesOf(patched(FONT, record + 12, FONT.length - offset))['vmtx']).toStrictEqual(FONT.subarray(offset));
    expect(parseFailure(() => readFontTables(patched(FONT, record + 12, FONT.length - offset + 1), LIMITS))).toStrictEqual(['font-truncated', record + 8]);
    expect(parseFailure(() => readFontTables(withBytes(FONT, 12 + 16, [...FONT.subarray(12, 16)]), LIMITS))).toStrictEqual(['font-invalid', 12 + 16]);
  });

  it('refuses a table that does not begin on a 4-byte boundary or overlaps another', () => {
    // Records 2 and 3 are glyf and head.
    const head = read32(FONT, 12 + 48 + 8);
    expect(parseFailure(() => readFontTables(patched(FONT, 12 + 32 + 8, head + 1), LIMITS))).toStrictEqual(['font-invalid', 12 + 32 + 8]);
    // glyf moved onto head: sorted by offset with ties in directory order, head is the table that overlaps the one before it.
    expect(parseFailure(() => readFontTables(patched(FONT, 12 + 32 + 8, head), LIMITS))).toStrictEqual(['font-invalid', 12 + 48 + 8]);
    // head holds 54 bytes and two of padding, so one byte later it overlaps nothing and is refused only for its alignment.
    expect([read32(FONT, 12 + 48 + 12), read32(FONT, 12 + 64 + 8)]).toStrictEqual([54, head + 56]);
    expect(parseFailure(() => readFontTables(patched(FONT, 12 + 48 + 8, head + 1), LIMITS))).toStrictEqual(['font-invalid', 12 + 48 + 8]);
    // An empty table overlaps nothing.
    const empty = withExtraTable('zzzz');
    expect(tablesOf(patched(empty, 12 + 16 * 12 + 8, head))).toStrictEqual({ ...sfntTables(), zzzz: new Uint8Array() });
  });

  it('limits the file size and the table count', () => {
    expect(Object.keys(tablesOf(FONT, { ...LIMITS, maxFontBytes: FONT.length, maxFontTables: 12 }))).toHaveLength(12);
    expect(() => readFontTables(FONT, { ...LIMITS, maxFontBytes: FONT.length - 1 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-bytes' }),
    );
    expect(() => readFontTables(FONT, { ...LIMITS, maxFontTables: 11 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-tables' }),
    );
  });

  it('keeps a copy of the input unless told to read it in place', () => {
    const input = FONT.slice();
    const copied = readFontTables(input, LIMITS).tables.get('head');
    const shared = readFontTables(input, { ...LIMITS, copyInput: false }).tables.get('head');
    input.fill(0);
    expect([copied, shared]).toStrictEqual([findTable(FONT, 'head'), new Uint8Array(54)]);
  });

  it('copies an input whose slice returns a view of it', () => {
    const input = new AliasingBytes(FONT);
    const head = readFontTables(input, LIMITS).tables.get('head');
    input.fill(0);
    expect(head).toStrictEqual(findTable(FONT, 'head'));
  });
});

describe('WOFF 1.0 font files', () => {
  const COMPRESSED = ['glyf', 'cmap', 'name'];
  const WOFF = woffFile(FONT, { compress: COMPRESSED });

  it('reads compressed and stored tables of one file as the sfnt holds them', () => {
    const stored = TAGS.filter(tag => entry(WOFF, tag).compLength === entry(WOFF, tag).origLength);
    expect(stored).toStrictEqual(TAGS.filter(tag => !COMPRESSED.includes(tag)));
    const { format, tables } = readFontTables(WOFF, LIMITS);
    expect([format, Object.fromEntries(tables)]).toStrictEqual(['woff', sfntTables()]);
  });

  it('accepts metadata and private data blocks in their places', () => {
    const blocks = woffFile(FONT, { compress: COMPRESSED, metadata: Uint8Array.of(1, 2, 3, 4, 5), privateData: Uint8Array.of(9, 8, 7) });
    expect([read32(blocks, 24), read32(blocks, 36)]).toStrictEqual([
      lastEntry(blocks).offset + lastEntry(blocks).compLength + ((4 - (lastEntry(blocks).compLength % 4)) % 4),
      read32(blocks, 24) + 8,
    ]);
    expect(tablesOf(blocks)).toStrictEqual(sfntTables());
    // The private data block starts on the 4-byte boundary after the metadata, not at its end.
    expect(parseFailure(() => readFontTables(patched(blocks, 36, read32(blocks, 36) - 3), LIMITS))).toStrictEqual(['font-invalid', 36]);
    expect(parseFailure(() => readFontTables(patched(blocks, 24, read32(blocks, 24) + 4), LIMITS))).toStrictEqual(['font-invalid', 24]);
    expect(parseFailure(() => readFontTables(patched(blocks, 28, 0x1_00_00), LIMITS))).toStrictEqual(['font-truncated', 24]);
    expect(parseFailure(() => readFontTables(patched(blocks, 40, 4), LIMITS))).toStrictEqual(['font-truncated', 36]);
    // Private data ends the file.
    expect(parseFailure(() => readFontTables(patched(blocks, 40, 2), LIMITS))).toStrictEqual(['font-invalid', read32(blocks, 36) + 2]);
    const absent = patched(patched(blocks, 24, 0), 36, 0);
    expect(parseFailure(() => readFontTables(absent, LIMITS))).toStrictEqual(['font-invalid', 28]);
    expect(parseFailure(() => readFontTables(patched(patched(absent, 28, 0), 32, 0), LIMITS))).toStrictEqual(['font-invalid', 40]);
  });

  it('allows up to three bytes of zero padding after the last block', () => {
    const metadata = woffFile(FONT, { compress: COMPRESSED, metadata: Uint8Array.of(1, 2, 3, 4, 5) });
    const end = read32(metadata, 24) + 5;
    expect(metadata.length).toBe(end);
    expect(tablesOf(extended(metadata, 3))).toStrictEqual(sfntTables());
    expect(parseFailure(() => readFontTables(extended(metadata, 4), LIMITS))).toStrictEqual(['font-invalid', end]);
    expect(parseFailure(() => readFontTables(withBytes(extended(metadata, 3), end + 2, [1]), LIMITS))).toStrictEqual(['font-invalid', end + 2]);
  });

  it('requires each table to be zero-padded to a 4-byte boundary', () => {
    // head is stored with 54 bytes, so two padding bytes follow it.
    const head = entry(WOFF, 'head');
    expect([head.compLength, head.origLength]).toStrictEqual([54, 54]);
    expect(parseFailure(() => readFontTables(withBytes(WOFF, head.offset + 55, [0x41]), LIMITS))).toStrictEqual(['font-invalid', head.offset + 55]);
    // An 11-byte table last in the file needs its one padding byte.
    const odd = woffFile(withExtraTable('zzzz', Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)), { compress: COMPRESSED });
    expect(odd.length).toBe(entry(odd, 'zzzz').offset + 12);
    expect(tablesOf(odd)['zzzz']).toStrictEqual(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11));
    const cut = patched(odd.subarray(0, -1), 8, odd.length - 1);
    expect(parseFailure(() => readFontTables(cut, LIMITS))).toStrictEqual(['font-invalid', odd.length - 1]);
  });

  it('keeps stored tables apart from an input whose slice returns a view of it', () => {
    const input = new AliasingBytes(WOFF);
    const head = readFontTables(input, LIMITS).tables.get('head');
    input.fill(0);
    expect(head).toStrictEqual(findTable(FONT, 'head'));
  });

  it('accepts an empty table at the offset of the table after it, but only on a 4-byte boundary within the file', () => {
    const woff = woffFile(withExtraTable('zzzz'), { compress: COMPRESSED });
    const empty = entry(woff, 'zzzz');
    expect([empty.compLength, empty.origLength]).toStrictEqual([0, 0]);
    // The directory lists cmap before zzzz, so the two share an offset in directory order.
    const cmap = entry(woff, 'cmap').offset;
    expect(tablesOf(patched(woff, empty.record + 4, cmap))).toStrictEqual({ ...sfntTables(), zzzz: new Uint8Array() });
    expect(parseFailure(() => readFontTables(patched(woff, empty.record + 4, cmap + 2), LIMITS))).toStrictEqual(['font-invalid', empty.record + 4]);
    expect(parseFailure(() => readFontTables(patched(woff, empty.record + 4, woff.length + 4), LIMITS))).toStrictEqual(['font-truncated', empty.record + 4]);
  });

  it('validates the header fields', () => {
    expect(parseFailure(() => readFontTables(WOFF.subarray(0, 43), LIMITS))).toStrictEqual(['font-truncated', 43]);
    expect(parseFailure(() => readFontTables(patched(WOFF, 14, 1, 2), LIMITS))).toStrictEqual(['font-invalid', 14]);
    expect(parseFailure(() => readFontTables(patched(WOFF, 8, WOFF.length + 1), LIMITS))).toStrictEqual(['font-truncated', WOFF.length]);
    expect(parseFailure(() => readFontTables(patched(WOFF, 8, WOFF.length - 1), LIMITS))).toStrictEqual(['font-invalid', WOFF.length - 1]);
    const total = read32(WOFF, 16);
    expect(parseFailure(() => readFontTables(patched(WOFF, 16, total + 1), LIMITS))).toStrictEqual(['font-invalid', 16]);
    expect(parseFailure(() => readFontTables(patched(WOFF, 16, total - 1), LIMITS))).toStrictEqual(['font-invalid', 16]);
    expect(parseFailure(() => readFontTables(patched(WOFF, 12, 1000, 2), { ...LIMITS, maxFontTables: 1000 }))).toStrictEqual(['font-truncated', WOFF.length]);
  });

  it('refuses each unsupported flavor by kind', () => {
    expect(tablesOf(patched(WOFF, 4, 0x74_72_75_65))).toStrictEqual(sfntTables());
    const otto = readFontTables(patched(WOFF, 4, 0x4f_54_54_4f), LIMITS);
    expect([otto.format, otto.outlines, Object.fromEntries(otto.tables)]).toStrictEqual(['woff', 'cff', sfntTables()]);
    expect(() => readFontTables(patched(WOFF, 4, 0x74_74_63_66), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-collection' }),
    );
    expect(() => readFontTables(patched(WOFF, 4, 0x00_02_00_00), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-flavor' }),
    );
    expect(() => readFontTables(patched(WOFF, 4, 0x00_02_00_00), LIMITS)).toThrow(UnsupportedFeatureError);
  });

  it('limits the unwrapped size and the table count before inflating anything', () => {
    const total = read32(WOFF, 16);
    expect(Object.keys(tablesOf(WOFF, { ...LIMITS, maxFontBytes: total, maxFontTables: 12 }))).toHaveLength(12);
    expect(() => readFontTables(WOFF, { ...LIMITS, maxFontTables: 11 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-tables' }),
    );
    expect(() => readFontTables(WOFF, { ...LIMITS, maxFontBytes: total - 1 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-bytes' }),
    );
    // A totalSfntSize that understates the tables, or overstates them, is measured against the limit before it is compared with them.
    expect(() => readFontTables(patched(WOFF, 16, 12), { ...LIMITS, maxFontBytes: total - 1 })).toThrow(expect.objectContaining({ reason: 'max-font-bytes' }));
    expect(() => readFontTables(patched(WOFF, 16, total + 4), { ...LIMITS, maxFontBytes: total })).toThrow(
      expect.objectContaining({ reason: 'max-font-bytes' }),
    );
    // A glyf stream that would not inflate is never reached.
    const glyf = entry(WOFF, 'glyf');
    const damaged = withBytes(
      WOFF,
      glyf.offset + 2,
      Array.from({ length: glyf.compLength - 2 }, () => 0xff),
    );
    expect(() => readFontTables(damaged, LIMITS)).toThrow(ParseError);
    expect(() => readFontTables(damaged, { ...LIMITS, maxFontBytes: total - 1 })).toThrow(ResourceLimitError);
  });

  it('validates each directory entry', () => {
    const head = entry(WOFF, 'head');
    expect(parseFailure(() => readFontTables(patched(WOFF, head.record + 8, head.origLength + 1), LIMITS))).toStrictEqual(['font-invalid', head.record + 8]);
    expect(parseFailure(() => readFontTables(patched(WOFF, head.record + 4, head.offset + 2), LIMITS))).toStrictEqual(['font-invalid', head.record + 4]);
    const last = lastEntry(WOFF);
    expect(parseFailure(() => readFontTables(patched(WOFF, last.record + 4, WOFF.length), LIMITS))).toStrictEqual(['font-truncated', last.record + 4]);
    expect(parseFailure(() => readFontTables(withBytes(WOFF, 44 + 20, [...WOFF.subarray(44, 48)]), LIMITS))).toStrictEqual(['font-invalid', 44 + 20]);
  });

  it('refuses gaps and overlaps between tables', () => {
    const last = lastEntry(WOFF);
    // The last table moved four bytes later, into four new bytes at the end, leaves a gap; moved four bytes earlier, it overlaps the table before it.
    const moved = (shift: number): Uint8Array => {
      const copy = new Uint8Array(WOFF.length + Math.max(shift, 0));
      copy.set(WOFF.subarray(0, last.offset));
      copy.set(WOFF.subarray(last.offset), last.offset + shift);
      return patched(patched(copy, last.record + 4, last.offset + shift), 8, copy.length);
    };
    expect(parseFailure(() => readFontTables(moved(4), LIMITS))).toStrictEqual(['font-invalid', last.record + 4]);
    expect(parseFailure(() => readFontTables(moved(-4), LIMITS))).toStrictEqual(['font-invalid', last.record + 4]);
  });

  it('requires a compressed table to inflate to exactly its origLength', () => {
    const glyf = findTable(FONT, 'glyf') ?? new Uint8Array();
    const substituted = (data: Uint8Array): Uint8Array => woffFile(FONT, { compress: COMPRESSED, substitute: new Map([['glyf', data]]) });
    expect(tablesOf(substituted(glyf.slice()))).toStrictEqual(sfntTables());
    const short = substituted(glyf.subarray(0, -1));
    expect(parseFailure(() => readFontTables(short, LIMITS))).toStrictEqual(['font-invalid', entry(short, 'glyf').offset]);
    const long = substituted(Uint8Array.from([...glyf, 0]));
    expect(parseFailure(() => readFontTables(long, LIMITS))).toStrictEqual(['font-invalid', entry(long, 'glyf').offset]);
  });

  it('refuses a compressed table whose zlib stream is damaged or fails its check value', () => {
    const glyf = entry(WOFF, 'glyf');
    const check = glyf.offset + glyf.compLength - 4;
    expect(parseFailure(() => readFontTables(patched(WOFF, check, (read32(WOFF, check) + 1) % 4_294_967_296), LIMITS))).toStrictEqual(['font-invalid', check]);
    expect(() => readFontTables(withBytes(WOFF, glyf.offset, [0x78, 0x9c, 0xff]), LIMITS)).toThrow(
      expect.objectContaining({ name: 'ParseError', reason: 'font-invalid' }),
    );
  });
});

const directory = (collection: Uint8Array, face: number): number => read32(collection, 12 + 4 * face);
// The byte offset in the file of the face's record for the table with this tag.
const recordOf = (collection: Uint8Array, face: number, tag: string): number => {
  const at = directory(collection, face);
  for (let index = 0; index < read16(collection, at + 4); index++) {
    const record = at + 12 + 16 * index;
    if (String.fromCodePoint(...collection.subarray(record, record + 4)) === tag) {
      return record;
    }
  }
  throw new Error(`face ${String(face)} has no ${tag} table`);
};

// A collection of 256 one-table faces whose name records all start at one offset, over one name table of 65,535 Unicode-platform ID 6 records whose 65,534-byte strings are the records themselves; each face's recorded length is `step` bytes longer than the face's before it.
const NAME_FACES = 256;
const NAME_RECORDS = 65_535;
const NAME_AT = 12 + 4 * NAME_FACES + 28 * NAME_FACES;
const sharedNameCollection = (step: number): Uint8Array => {
  const length = 6 + 12 * NAME_RECORDS;
  const file = new Uint8Array(NAME_AT + length + step * (NAME_FACES - 1));
  const view = new DataView(file.buffer);
  file.set([0x74, 0x74, 0x63, 0x66]);
  view.setUint16(4, 1);
  view.setUint32(8, NAME_FACES);
  for (let face = 0; face < NAME_FACES; face++) {
    const at = 12 + 4 * NAME_FACES + 28 * face;
    view.setUint32(12 + 4 * face, at);
    view.setUint32(at, 0x00_01_00_00);
    view.setUint16(at + 4, 1);
    file.set([0x6e, 0x61, 0x6d, 0x65], at + 12);
    view.setUint32(at + 20, NAME_AT);
    view.setUint32(at + 24, length + step * face);
  }
  view.setUint16(NAME_AT + 2, NAME_RECORDS);
  view.setUint16(NAME_AT + 4, 6);
  for (let record = 0; record < NAME_RECORDS; record++) {
    const at = NAME_AT + 6 + 12 * record;
    view.setUint16(at + 2, 3);
    view.setUint16(at + 6, 6);
    view.setUint16(at + 8, 65_534);
  }
  return file;
};

describe('font collections', () => {
  // Two TrueType faces with the same glyphs, which the collection stores once, and cmaps that map A to different glyphs, then a CFF face.
  const GLYPHS = [
    { advance: 500, box: [50, 0, 450, 700] as const },
    { advance: 600, box: [0, -200, 600, 800] as const },
    { advance: 400, box: [100, 0, 300, 500] as const },
  ];
  const REGULAR = syntheticTrueType({ name: 'CollectionRegular', glyphs: GLYPHS, characters: [[0x41, 1]] });
  const ALTERNATE = syntheticTrueType({ name: 'CollectionAlternate', glyphs: GLYPHS, characters: [[0x41, 2]] });
  const CFF = syntheticCff({ name: 'CollectionCff', glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });
  const COLLECTION = syntheticCollection([REGULAR, ALTERNATE, CFF]);

  const faceTables = (collection: Uint8Array, face: number | string, limits: FontFileLimits = LIMITS): Record<string, Uint8Array> =>
    Object.fromEntries(readFontTables(collection, limits, face).tables);
  const alternateTables = Object.fromEntries(readFontTables(ALTERNATE, LIMITS).tables);

  it('reads the face an index or a PostScript name selects, with the tables it shares with other faces', () => {
    expect(recordOf(COLLECTION, 0, 'glyf')).not.toBe(recordOf(COLLECTION, 1, 'glyf'));
    expect(read32(COLLECTION, recordOf(COLLECTION, 0, 'glyf') + 8)).toBe(read32(COLLECTION, recordOf(COLLECTION, 1, 'glyf') + 8));
    const { format, outlines, tables } = readFontTables(COLLECTION, LIMITS, 1);
    expect([format, outlines, Object.fromEntries(tables)]).toStrictEqual(['collection', 'truetype', alternateTables]);
    expect(faceTables(COLLECTION, 'CollectionAlternate')).toStrictEqual(alternateTables);
    expect(faceTables(COLLECTION, 'CollectionRegular')).toStrictEqual(Object.fromEntries(readFontTables(REGULAR, LIMITS).tables));
  });

  it('reads a version 2.0 header and tables that do not begin on four-byte boundaries', () => {
    expect(faceTables(syntheticCollection([REGULAR, ALTERNATE], { version: 2 }), 1)).toStrictEqual(alternateTables);
    const odd = syntheticCollection([REGULAR, ALTERNATE], { alignment: 'odd' });
    expect(read32(odd, recordOf(odd, 1, 'cmap') + 8) % 4).not.toBe(0);
    expect(faceTables(odd, 'CollectionAlternate')).toStrictEqual(alternateTables);
  });

  it('requires a face for a collection and refuses one the file does not have', () => {
    expect(() => readFontTables(COLLECTION, LIMITS)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face-required' }));
    for (const face of [3, -1, 1.5, Number.NaN, 'CollectionMissing', 'collectionregular']) {
      expect(() => readFontTables(COLLECTION, LIMITS, face)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face' }));
    }
    expect(() => readFontTables(COLLECTION, LIMITS, 3)).toThrow(InvalidArgumentError);
  });

  it('reads a face with CFF outlines by index and by name, and refuses one with CFF2 outlines', () => {
    const alone = Object.fromEntries(readFontTables(CFF, LIMITS).tables);
    for (const face of [2, 'CollectionCff']) {
      const { format, outlines, tables } = readFontTables(COLLECTION, LIMITS, face);
      expect([format, outlines, Object.fromEntries(tables)]).toStrictEqual(['collection', 'cff', alone]);
    }
    const cff2 = syntheticSfnt(
      [...syntheticFontTables({ name: 'CollectionCff2', glyphs: GLYPHS, characters: [[0x41, 1]] }, 'cff', false), ['CFF2', [2, 0, 5, 0, 0]]],
      'cff',
    );
    for (const [data, face] of [
      [syntheticCollection([REGULAR, cff2]), 1],
      [syntheticCollection([REGULAR, cff2]), 'CollectionCff2'],
      [cff2, undefined],
      [woffFile(cff2), undefined],
    ] as const) {
      expect(() => readFontTables(data, LIMITS, face)).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cff2' }));
    }
  });

  it('selects the first of two faces with one PostScript name', () => {
    const twin = syntheticTrueType({ name: 'CollectionRegular', glyphs: GLYPHS, characters: [[0x41, 2]] });
    expect(faceTables(syntheticCollection([ALTERNATE, REGULAR, twin]), 'CollectionRegular')).toStrictEqual(
      Object.fromEntries(readFontTables(REGULAR, LIMITS).tables),
    );
  });

  it('reads every face to select one by name, and only the selected face by index', () => {
    const damaged = withBytes(COLLECTION, directory(COLLECTION, 2), [0x74, 0x74, 0x63, 0x66]);
    expect(faceTables(damaged, 1)).toStrictEqual(alternateTables);
    expect(parseFailure(() => readFontTables(damaged, LIMITS, 'CollectionAlternate'))).toStrictEqual(['font-invalid', directory(COLLECTION, 2)]);
  });

  it('refuses name tables of two faces that overlap without coinciding, before reading either', () => {
    const overlapping = sharedNameCollection(1);
    const limits = { ...LIMITS, maxFontFaces: NAME_FACES };
    expect(parseFailure(() => readFontTables(overlapping, limits, 'Missing'))).toStrictEqual(['font-name-overlap', NAME_AT]);
    expect(parseFailure(() => listFontFaces(overlapping))).toStrictEqual(['font-name-overlap', NAME_AT]);
    // Index selection reads no name table.
    expect(Object.keys(faceTables(overlapping, 0, limits))).toStrictEqual(['name']);
    // A name table that lies inside another face's is refused where it begins.
    const name = recordOf(COLLECTION, 0, 'name');
    const inside = read32(COLLECTION, name + 8) + 4;
    const second = recordOf(COLLECTION, 1, 'name');
    const within = patched(patched(COLLECTION, second + 8, inside), second + 12, read32(COLLECTION, name + 12) - 4);
    expect(parseFailure(() => listFontFaces(within))).toStrictEqual(['font-name-overlap', inside]);
  });

  it('limits the name records read to select a face by name, counting a table that faces list at one range once', () => {
    // Each synthetic name table holds 10 records, and selection by name reads every face's.
    expect(faceTables(COLLECTION, 'CollectionAlternate', { ...LIMITS, maxFontNameRecords: 30 })).toStrictEqual(alternateTables);
    expect(() => readFontTables(COLLECTION, { ...LIMITS, maxFontNameRecords: 29 }, 'CollectionAlternate')).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-name-records' }),
    );
    expect(Object.fromEntries(readFontTables(FONT, { ...LIMITS, maxFontNameRecords: 10 }, 'PdfwrightTest').tables)).toStrictEqual(sfntTables());
    expect(() => readFontTables(FONT, { ...LIMITS, maxFontNameRecords: 9 }, 'PdfwrightTest')).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-name-records' }),
    );
    // 256 faces listing one table of 65,535 records at one range read its records once.
    const shared = sharedNameCollection(0);
    const limits = { ...LIMITS, maxFontFaces: NAME_FACES };
    expect(() => readFontTables(shared, { ...limits, maxFontNameRecords: NAME_RECORDS }, 'Missing')).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face' }),
    );
    expect(() => readFontTables(shared, { ...limits, maxFontNameRecords: NAME_RECORDS - 1 }, 'Missing')).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-name-records' }),
    );
  });

  it('treats a single font as face 0', () => {
    expect(tablesOf(FONT)).toStrictEqual(Object.fromEntries(readFontTables(FONT, LIMITS, 0).tables));
    expect(Object.fromEntries(readFontTables(FONT, LIMITS, 'PdfwrightTest').tables)).toStrictEqual(sfntTables());
    expect(Object.fromEntries(readFontTables(woffFile(FONT), LIMITS, 'PdfwrightTest').tables)).toStrictEqual(sfntTables());
    for (const face of [1, 'PdfwrightOther']) {
      expect(() => readFontTables(FONT, LIMITS, face)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face' }));
    }
  });

  it('accepts versions 1.0 and 2.0 only', () => {
    for (const [major, minor] of [
      [0, 0],
      [1, 1],
      [2, 1],
      [3, 0],
    ] as const) {
      expect(parseFailure(() => readFontTables(patched(patched(COLLECTION, 4, major, 2), 6, minor, 2), LIMITS, 0))).toStrictEqual(['font-invalid', 4]);
    }
  });

  it('refuses a header that holds no fonts or runs past the end', () => {
    expect(parseFailure(() => readFontTables(patched(COLLECTION, 8, 0), LIMITS, 0))).toStrictEqual(['font-invalid', 8]);
    expect(parseFailure(() => readFontTables(COLLECTION.subarray(0, 11), LIMITS, 0))).toStrictEqual(['font-truncated', 11]);
    // The offset array of three fonts ends at byte 24, and a version 2.0 header holds 12 more bytes after it.
    expect(parseFailure(() => readFontTables(COLLECTION.subarray(0, 23), LIMITS, 0))).toStrictEqual(['font-truncated', 23]);
    const second = syntheticCollection([REGULAR, ALTERNATE, CFF], { version: 2 });
    expect(directory(second, 0)).toBe(36);
    expect(parseFailure(() => readFontTables(patched(second, 4, 2, 2).subarray(0, 35), LIMITS, 0))).toStrictEqual(['font-truncated', 35]);
    expect(parseFailure(() => readFontTables(patched(COLLECTION, 4, 2, 2).subarray(0, 35), LIMITS, 0))).toStrictEqual(['font-truncated', 35]);
  });

  it('refuses a directory offset inside the header, whichever face is selected', () => {
    // The header of three fonts ends at byte 24; bytes 4 to 7 hold version 1.0, which reads as a TrueType sfnt version.
    expect(parseFailure(() => readFontTables(patched(COLLECTION, 12, 4), LIMITS, 1))).toStrictEqual(['font-invalid', 12]);
    expect(parseFailure(() => readFontTables(patched(COLLECTION, 12, 23), LIMITS, 1))).toStrictEqual(['font-invalid', 12]);
    // Face 0's directory begins where the header ends.
    expect([directory(COLLECTION, 0), faceTables(COLLECTION, 0)]).toStrictEqual([24, Object.fromEntries(readFontTables(REGULAR, LIMITS).tables)]);
  });

  it('refuses a directory offset whose directory header runs past the end', () => {
    const field = 12 + 4;
    expect(parseFailure(() => readFontTables(patched(COLLECTION, field, COLLECTION.length - 11), LIMITS, 0))).toStrictEqual(['font-truncated', field]);
    // A directory header of one table that fits leaves its table record past the end.
    const tail = withBytes(patched(COLLECTION, field, COLLECTION.length - 12), COLLECTION.length - 12, [0, 1, 0, 0, 0, 1]);
    expect(parseFailure(() => readFontTables(tail, LIMITS, 1))).toStrictEqual(['font-truncated', COLLECTION.length]);
  });

  it('refuses a face whose sfnt version is not a font, without reading another collection', () => {
    for (const version of [
      [0x74, 0x74, 0x63, 0x66],
      [0x00, 0x02, 0x00, 0x00],
    ]) {
      expect(parseFailure(() => readFontTables(withBytes(COLLECTION, directory(COLLECTION, 1), version), LIMITS, 1))).toStrictEqual([
        'font-invalid',
        directory(COLLECTION, 1),
      ]);
    }
    expect(faceTables(withBytes(COLLECTION, directory(COLLECTION, 1), [0x74, 0x72, 0x75, 0x65]), 1)).toStrictEqual(alternateTables);
  });

  it('reports a damaged table record of a face at its offset in the file', () => {
    // The face's last table in the file can grow to the end of the file, over the CFF face's tables, but not past it.
    const record = ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'vhea', 'vmtx']
      .map(tag => recordOf(COLLECTION, 1, tag))
      .reduce((last, current) => (read32(COLLECTION, current + 8) > read32(COLLECTION, last + 8) ? current : last));
    expect(read32(COLLECTION, record + 8)).toBeGreaterThan(read32(COLLECTION, recordOf(COLLECTION, 0, 'vmtx') + 8));
    const offset = read32(COLLECTION, record + 8);
    const tag = String.fromCodePoint(...COLLECTION.subarray(record, record + 4));
    expect(faceTables(patched(COLLECTION, record + 12, COLLECTION.length - offset), 1)[tag]).toStrictEqual(COLLECTION.subarray(offset));
    expect(parseFailure(() => readFontTables(patched(COLLECTION, record + 12, COLLECTION.length - offset + 1), LIMITS, 1))).toStrictEqual([
      'font-truncated',
      record + 8,
    ]);
    // Two tables of one face may not share bytes, though two faces may.
    const head = recordOf(COLLECTION, 1, 'head');
    expect(parseFailure(() => readFontTables(patched(COLLECTION, recordOf(COLLECTION, 1, 'cmap') + 8, read32(COLLECTION, head + 8)), LIMITS, 1))).toStrictEqual(
      ['font-invalid', head + 8],
    );
    const cmap = recordOf(COLLECTION, 1, 'cmap');
    expect(parseFailure(() => readFontTables(withBytes(COLLECTION, cmap, [0x68, 0x65, 0x61, 0x64]), LIMITS, 1))).toStrictEqual([
      'font-invalid',
      Math.max(head, cmap),
    ]);
  });

  it('limits the faces, the tables of each face and the whole file', () => {
    expect(faceTables(COLLECTION, 1, { ...LIMITS, maxFontFaces: 3, maxFontTables: 12, maxFontBytes: COLLECTION.length })).toStrictEqual(alternateTables);
    expect(() => readFontTables(COLLECTION, { ...LIMITS, maxFontFaces: 2 }, 1)).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-faces' }),
    );
    // numFonts is checked before the offset array it sizes is read.
    expect(() => readFontTables(patched(COLLECTION.subarray(0, 12), 8, 0xff_ff_ff_ff), LIMITS, 0)).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-faces' }),
    );
    expect(() => readFontTables(COLLECTION, { ...LIMITS, maxFontTables: 11 }, 1)).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-tables' }),
    );
    expect(() => readFontTables(COLLECTION, { ...LIMITS, maxFontBytes: COLLECTION.length - 1 }, 1)).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-bytes' }),
    );
  });

  it('copies only the tables of the selected face unless told to read the input in place', () => {
    const input = COLLECTION.slice();
    const copied = readFontTables(input, LIMITS, 1).tables;
    const shared = readFontTables(input, { ...LIMITS, copyInput: false }, 1).tables;
    expect([...copied.values()].map(table => table.buffer.byteLength)).toStrictEqual([...copied.values()].map(table => table.length));
    input.fill(0);
    expect(Object.fromEntries(copied)).toStrictEqual(alternateTables);
    expect(shared.get('head')).toStrictEqual(new Uint8Array(54));
  });
});
