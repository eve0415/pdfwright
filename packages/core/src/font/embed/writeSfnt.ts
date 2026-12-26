import { allocateBytes } from '../../error/allocation.ts';

/** A table to write: its tag, its length in bytes, and a function that fills a view of exactly that length. */
export interface SfntTable {
  readonly tag: string;
  readonly length: number;
  readonly write: (target: Uint8Array) => void;
}

const padded = (length: number): number => length + ((4 - (length % 4)) % 4);

// The OpenType specification's font file chapter, Calculating Checksums: the sum of the data as big-endian uint32 values, the last one padded with zeros, modulo 2^32.
const checksum = (view: DataView, start: number, length: number): number => {
  let sum = 0;
  for (let offset = start; offset < start + padded(length); offset += 4) {
    sum = (sum + view.getUint32(offset)) >>> 0;
  }
  return sum;
};

/**
 * A TrueType program of the given tables, written into one buffer allocated at its final size: the table directory (sfntVersion 0x00010000, numTables and the search fields), then the tables in tag order, each padded with zeros to a 4-byte boundary, with each record's checksum.
 * The `head` table's checkSumAdjustment (at byte 8) is set to 0xB1B0AFBA minus the checksum of the whole font computed with it at 0, and the `head` checksum is computed with it at 0, as the font file chapter describes.
 */
export const writeSfnt = (tables: ReadonlyArray<SfntTable>): Uint8Array => {
  // The font file chapter, Table Directory: "Table records must be sorted in ascending order by tag", which for ASCII tags is the order of their code units.
  const sorted = tables.toSorted((left, right) => (left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0));
  const directory = 12 + 16 * sorted.length;
  let size = directory;
  for (const table of sorted) {
    size += padded(table.length);
  }
  const font = allocateBytes(size, 'a font program');
  const view = new DataView(font.buffer);
  // entrySelector is the binary logarithm of the greatest power of two that the number of tables reaches; searchRange is 16 times that power.
  const exponent = sorted.length === 0 ? 0 : 31 - Math.clz32(sorted.length);
  const power = sorted.length === 0 ? 0 : 2 ** exponent;
  view.setUint32(0, 0x00_01_00_00);
  view.setUint16(4, sorted.length);
  view.setUint16(6, 16 * power);
  view.setUint16(8, exponent);
  view.setUint16(10, 16 * sorted.length - 16 * power);
  let offset = directory;
  let head: number | undefined;
  for (const [index, table] of sorted.entries()) {
    const record = 12 + 16 * index;
    table.write(font.subarray(offset, offset + table.length));
    if (table.tag === 'head') {
      head = offset;
      view.setUint32(offset + 8, 0);
    }
    for (let at = 0; at < 4; at++) {
      font[record + at] = table.tag.codePointAt(at) ?? 0x20;
    }
    view.setUint32(record + 4, checksum(view, offset, table.length));
    view.setUint32(record + 8, offset);
    view.setUint32(record + 12, table.length);
    offset += padded(table.length);
  }
  if (head !== undefined) {
    view.setUint32(head + 8, (0xb1_b0_af_ba - checksum(view, 0, size)) >>> 0);
  }
  return font;
};
