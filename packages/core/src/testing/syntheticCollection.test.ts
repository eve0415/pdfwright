import { describe, expect, it } from 'vitest';

import { findTable } from '../font/trueType/sfnt.ts';

import { syntheticCollection } from './syntheticCollection.ts';
import { syntheticTrueType } from './syntheticTrueType.ts';

const GLYPHS = [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] as const }];
const FIRST = syntheticTrueType({ name: 'CollectionFirst', glyphs: GLYPHS, characters: [[0x41, 1]] });
const SECOND = syntheticTrueType({ name: 'CollectionSecond', glyphs: GLYPHS, characters: [[0x42, 1]] });
const TAGS = ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'vhea', 'vmtx'];

const read16 = (data: Uint8Array, offset: number): number => (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
const read32 = (data: Uint8Array, offset: number): number => read16(data, offset) * 65_536 + read16(data, offset + 2);

// Each face's directory header, and its tables by tag with their offsets in the file.
const facesOf = (collection: Uint8Array) =>
  Array.from({ length: read32(collection, 8) }, (_, face) => {
    const at = read32(collection, 12 + 4 * face);
    const records = Array.from({ length: read16(collection, at + 4) }, (_, index) => at + 12 + 16 * index);
    return {
      header: [...collection.subarray(at, at + 12)],
      tables: Object.fromEntries(
        records.map(record => {
          const offset = read32(collection, record + 8);
          return [
            String.fromCodePoint(...collection.subarray(record, record + 4)),
            { offset, data: collection.subarray(offset, offset + read32(collection, record + 12)) },
          ];
        }),
      ),
    };
  });

const tablesOf = (font: Uint8Array): Record<string, Uint8Array | undefined> => Object.fromEntries(TAGS.map(tag => [tag, findTable(font, tag)]));

describe('syntheticCollection', () => {
  it('writes a version 1.0 header, each face with its own directory header and tables, and tables two faces hold once', () => {
    const collection = syntheticCollection([FIRST, SECOND]);
    expect([...collection.subarray(0, 12)]).toStrictEqual([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0, 0, 0, 0, 2]);
    const [first, second] = facesOf(collection);
    expect([first?.header, second?.header]).toStrictEqual([[...FIRST.subarray(0, 12)], [...SECOND.subarray(0, 12)]]);
    expect([
      Object.fromEntries(Object.entries(first?.tables ?? {}).map(([tag, { data }]) => [tag, data])),
      Object.fromEntries(Object.entries(second?.tables ?? {}).map(([tag, { data }]) => [tag, data])),
    ]).toStrictEqual([tablesOf(FIRST), tablesOf(SECOND)]);
    const shared = TAGS.filter(tag => first?.tables[tag]?.offset === second?.tables[tag]?.offset);
    expect(shared).toStrictEqual(TAGS.filter(tag => findTable(FIRST, tag)?.join() === findTable(SECOND, tag)?.join()));
    expect(shared).toContain('glyf');
    expect(Object.values(first?.tables ?? {}).every(({ offset }) => offset % 4 === 0)).toBe(true);
  });

  it('writes zero DSIG fields after the offsets of a version 2.0 header', () => {
    const collection = syntheticCollection([FIRST, SECOND], { version: 2 });
    expect([...collection.subarray(4, 8), read32(collection, 12), ...collection.subarray(20, 32)]).toStrictEqual([
      0,
      2,
      0,
      0,
      32,
      ...Array.from({ length: 12 }, () => 0),
    ]);
  });

  it('packs tables from an odd offset when asked', () => {
    const [first] = facesOf(syntheticCollection([FIRST, SECOND], { alignment: 'odd' }));
    const offsets = Object.values(first?.tables ?? {}).map(({ offset }) => offset);
    expect(Math.min(...offsets) % 2).toBe(1);
  });
});
