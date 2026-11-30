import type { ParseReason } from '../../error/parseError.ts';
import type { FontFileLimits } from './fontTables.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { findTable } from '../trueType/sfnt.ts';

import { readFontTables } from './fontTables.ts';
import { woffFile } from './woffFile.ts';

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

const LIMITS: FontFileLimits = { maxFontBytes: 1024 * 1024, maxFontTables: 64, copyInput: true };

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
    expect(() => readFontTables(withBytes(FONT, 0, [0x4f, 0x54, 0x54, 0x4f]), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cff' }),
    );
    expect(() => readFontTables(withBytes(FONT, 0, [0x74, 0x74, 0x63, 0x66]), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-collection' }),
    );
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
    expect(() => readFontTables(patched(WOFF, 4, 0x4f_54_54_4f), LIMITS)).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cff' }),
    );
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
