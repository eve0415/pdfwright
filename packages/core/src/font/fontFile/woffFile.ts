// Wraps an sfnt as a W3C WOFF File Format 1.0 file for tests, with the choices a WOFF producer has: which tables to compress, the extended metadata and private data blocks, and, to build malformed files, other bytes to compress in place of a table.

import { allocateBytes } from '../../error/allocation.ts';
import { deflateZlib } from '../../flate/deflate.ts';

export interface WoffFileOptions {
  /** The tags of the tables to compress; every table by default. A listed table whose compressed form is not smaller is stored, as WOFF 1.0, 5 requires. */
  readonly compress?: ReadonlyArray<string>;
  /** Bytes compressed in place of a table's own, whose origLength stays the table's length. */
  readonly substitute?: ReadonlyMap<string, Uint8Array>;
  /** The extended metadata block, written as given after the last table. */
  readonly metadata?: Uint8Array;
  readonly privateData?: Uint8Array;
}

const u16 = (value: number): Array<number> => [Math.floor(value / 256) % 256, value % 256];
const u32 = (value: number): Array<number> => [...u16(Math.floor(value / 65_536)), ...u16(value % 65_536)];
const read16 = (data: Uint8Array, offset: number): number => (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
const read32 = (data: Uint8Array, offset: number): number => read16(data, offset) * 65_536 + read16(data, offset + 2);
const padding = (length: number): Array<number> => Array.from({ length: (4 - (length % 4)) % 4 }, () => 0);

interface Table {
  readonly tag: string;
  readonly checksum: number;
  readonly data: Uint8Array;
  readonly stored: Uint8Array;
}

/** The sfnt as a WOFF 1.0 file: the 44-byte header, a 20-byte directory entry for each table in the sfnt's directory order, then the tables in the sfnt's file order, each padded to four bytes, then the metadata and private data blocks. */
export const woffFile = (sfnt: Uint8Array, options: WoffFileOptions = {}): Uint8Array => {
  const count = read16(sfnt, 4);
  const tables: Array<Table & { readonly offset: number }> = [];
  for (let index = 0; index < count; index++) {
    const record = 12 + 16 * index;
    const tag = String.fromCodePoint(...sfnt.subarray(record, record + 4));
    const offset = read32(sfnt, record + 8);
    const data = sfnt.subarray(offset, offset + read32(sfnt, record + 12));
    const compressed = (options.compress?.includes(tag) ?? true) ? deflateZlib(options.substitute?.get(tag) ?? data) : data;
    tables.push({ tag, checksum: read32(sfnt, record + 4), data, offset, stored: compressed.length < data.length ? compressed : data });
  }
  const directoryEnd = 44 + 20 * count;
  let offset = directoryEnd;
  const placed = new Map<string, number>();
  const chunks: Array<Uint8Array> = [];
  const append = (chunk: Uint8Array): void => {
    chunks.push(chunk);
    offset += chunk.length;
  };
  for (const table of tables.toSorted((left, right) => left.offset - right.offset)) {
    placed.set(table.tag, offset);
    append(table.stored);
    append(Uint8Array.from(padding(table.stored.length)));
  }
  const metadata = options.metadata ?? new Uint8Array();
  const privateData = options.privateData ?? new Uint8Array();
  let metaOffset = 0;
  if (metadata.length > 0) {
    metaOffset = offset;
    append(metadata);
  }
  let privOffset = 0;
  if (privateData.length > 0) {
    append(Uint8Array.from(padding(offset)));
    privOffset = offset;
    append(privateData);
  }
  // Without a private data block the file ends at its last block, as WOFF 1.0, 7 asks of the metadata block, and a last table keeps its padding.
  const totalSfntSize = 12 + 16 * count + tables.reduce((sum, table) => sum + table.data.length + padding(table.data.length).length, 0);
  const header = [
    ...u32(0x77_4f_46_46),
    ...u32(read32(sfnt, 0)),
    ...u32(offset),
    ...u16(count),
    ...u16(0),
    ...u32(totalSfntSize),
    ...u16(1),
    ...u16(0),
    ...u32(metaOffset),
    ...u32(metadata.length),
    ...u32(metadata.length === 0 ? 0 : 4 * metadata.length),
    ...u32(privOffset),
    ...u32(privateData.length),
  ];
  const directory = tables.flatMap(table => [
    ...Array.from(table.tag, character => character.codePointAt(0) ?? 0),
    ...u32(placed.get(table.tag) ?? 0),
    ...u32(table.stored.length),
    ...u32(table.data.length),
    ...u32(table.checksum),
  ]);
  const file = allocateBytes(offset, 'a WOFF file');
  file.set([...header, ...directory]);
  let at = directoryEnd;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.length;
  }
  return file;
};
