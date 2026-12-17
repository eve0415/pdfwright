// Cross-reference entries as objects, for tests that list the entries a section gives or build an index from entries no well-formed file has.

import { COMPRESSED, FREE, IN_FILE, ObjectIndex, XrefEntries } from '../xref/objectIndex.ts';

/**
 * One cross-reference entry: a free object, an object at a file offset, or an object inside an object stream.
 * For `file`, `location` is the byte offset; for `compressed`, it is the object stream's number and `generation` is the index within that stream.
 */
export interface XrefEntry {
  readonly objectNumber: number;
  readonly type: 'free' | 'file' | 'compressed';
  readonly location: number;
  readonly generation: number;
}

const CODES = { free: FREE, file: IN_FILE, compressed: COMPRESSED } as const;

/** The entries of `table` in the order they were added. */
export const entryList = (table: XrefEntries): Array<XrefEntry> =>
  Array.from({ length: table.count }, (_, row) => {
    const code = table.type(row);
    return {
      objectNumber: table.objectNumber(row),
      type: code === IN_FILE ? 'file' : code === COMPRESSED ? 'compressed' : 'free',
      location: table.location(row),
      generation: table.generation(row),
    };
  });

/** A table holding `entries` in their order. */
export const entryTable = (entries: ReadonlyArray<XrefEntry>): XrefEntries => {
  const table = new XrefEntries(entries.length);
  for (const entry of entries) {
    table.add(entry.objectNumber, CODES[entry.type], entry.location, entry.generation);
  }
  return table;
};

/** The index built from `entries` in precedence order, the first entry for an object number winning, with `shift` added to every offset. */
export const indexOfEntries = (entries: ReadonlyArray<XrefEntry>, shift = 0): ObjectIndex => ObjectIndex.fromTables([entryTable(entries)], shift);
