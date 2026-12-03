// Writes font collections from synthetic sfnt programs, so that tests can select faces without third-party font data.

import { tag, u16, u32 } from './syntheticTrueType.ts';

export interface SyntheticCollectionOptions {
  /** The TTC header version: 1.0, or 2.0 with zero DSIG fields. 1 by default. */
  readonly version?: 1 | 2;
  /** Where tables begin: each on a four-byte boundary as the font file chapter requires (the default), or packed without padding from an odd offset, as some collections in circulation are. */
  readonly alignment?: 'four-byte' | 'odd';
}

interface SourceTable {
  readonly tag: string;
  readonly checksum: number;
  readonly data: Uint8Array;
}

const read16 = (data: Uint8Array, offset: number): number => (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
const read32 = (data: Uint8Array, offset: number): number => read16(data, offset) * 65_536 + read16(data, offset + 2);

// The OpenType font file chapter, Table Directory: a 12-byte header and a 16-byte record of tag, checksum, offset and length per table.
const tablesOf = (font: Uint8Array): ReadonlyArray<SourceTable> =>
  Array.from({ length: read16(font, 4) }, (_, index) => {
    const record = 12 + 16 * index;
    const offset = read32(font, record + 8);
    return {
      tag: String.fromCodePoint(...font.subarray(record, record + 4)),
      checksum: read32(font, record + 4),
      data: font.subarray(offset, offset + read32(font, record + 12)),
    };
  });

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * A font collection of the given sfnt programs, in order (the OpenType font file chapter, TTC Header): 'ttcf', the version, numFonts and the offsets of the table directories, then each face's directory with its own sfnt version and search fields, then the tables.
 * A table with the same tag and bytes as one an earlier face holds is written once and shared, as collections share their `glyf` and `hmtx` tables; table offsets count from the start of the file.
 */
export const syntheticCollection = (fonts: ReadonlyArray<Uint8Array>, options: SyntheticCollectionOptions = {}): Uint8Array => {
  const version = options.version ?? 1;
  const odd = options.alignment === 'odd';
  const faces = fonts.map(tablesOf);
  const headerLength = 12 + 4 * fonts.length + (version === 2 ? 12 : 0);
  const directoryOffsets: Array<number> = [];
  let end = headerLength;
  for (const tables of faces) {
    directoryOffsets.push(end);
    end += 12 + 16 * tables.length;
  }
  // An odd start leaves the first table, and every table after an odd-length one, off a four-byte boundary.
  end += odd ? 1 : 0;
  const stored: Array<{ readonly tag: string; readonly data: Uint8Array; readonly offset: number }> = [];
  const placed = faces.map(tables =>
    tables.map(table => {
      const known = stored.find(entry => entry.tag === table.tag && sameBytes(entry.data, table.data));
      if (known !== undefined) {
        return { ...table, offset: known.offset };
      }
      const offset = end;
      stored.push({ tag: table.tag, data: table.data, offset });
      end += odd ? table.data.length : table.data.length + ((4 - (table.data.length % 4)) % 4);
      return { ...table, offset };
    }),
  );
  const file = new Uint8Array(end);
  file.set([...tag('ttcf'), ...u16(version, 0), ...u32(fonts.length, ...directoryOffsets)]);
  for (const [index, tables] of placed.entries()) {
    const source = fonts[index] ?? new Uint8Array();
    const at = directoryOffsets[index] ?? 0;
    file.set(source.subarray(0, 12), at);
    file.set(
      tables.flatMap(table => [...tag(table.tag), ...u32(table.checksum, table.offset, table.data.length)]),
      at + 12,
    );
  }
  for (const entry of stored) {
    file.set(entry.data, entry.offset);
  }
  return file;
};
