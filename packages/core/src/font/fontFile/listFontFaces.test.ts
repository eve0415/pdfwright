import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticCollection } from '../../testing/syntheticCollection.ts';
import { syntheticFontTables, syntheticSfnt, syntheticTrueType, u16, u32 } from '../../testing/syntheticTrueType.ts';
import { woffFile } from '../testing/woffFile.ts';
import { findTable } from '../trueType/sfnt.ts';

import { listFontFaces } from './listFontFaces.ts';

const GLYPHS = [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] as const }];
const SANS = syntheticTrueType({ name: 'ListSans', familyName: 'List Sans', glyphs: GLYPHS, characters: [[0x41, 1]] });
const MONO = syntheticTrueType({ name: 'ListSansMono', familyName: 'List Sans Mono', glyphs: GLYPHS, characters: [[0x41, 1]] });
const UNNAMED = syntheticTrueType({ name: 'ListUnnamed', glyphs: GLYPHS, characters: [[0x41, 1]], omit: ['name'] });
const CFF = syntheticCff({ name: 'ListCff', glyphs: GLYPHS, characters: [[0x41, 1]] });
// An OpenType font whose outlines are a CFF2 table: version 2.0, a 5-byte header and an empty Top DICT; listing reads no more of it.
const CFF2 = syntheticSfnt(
  [
    ...syntheticFontTables({ name: 'ListCff2', glyphs: GLYPHS, characters: [[0x41, 1]] }, 'cff', false),
    ['CFF2', [2, 0, 5, ...u16(0)]],
    ['maxp', [...u32(0x00_00_50_00), ...u16(GLYPHS.length)]],
  ],
  'cff',
);

// An OpenType font that holds both a CFF table and a CFF2 table.
const BOTH = syntheticSfnt(
  [
    ...syntheticFontTables({ name: 'ListBoth', glyphs: GLYPHS, characters: [[0x41, 1]] }, 'cff', false),
    ['CFF ', [1, 0, 4, 1]],
    ['CFF2', [2, 0, 5, ...u16(0)]],
    ['maxp', [...u32(0x00_00_50_00), ...u16(GLYPHS.length)]],
  ],
  'cff',
);

// A collection of `count` faces whose offsets all point at one table directory of no tables after the header.
const headerOnly = (count: number): Uint8Array => {
  const end = 12 + 4 * count;
  return Uint8Array.from([
    0x74,
    0x74,
    0x63,
    0x66,
    ...u16(1, 0),
    ...u32(count),
    ...Array.from({ length: count }, () => u32(end)).flat(),
    ...u32(0x00_01_00_00),
    ...u16(0, 0, 0, 0),
  ]);
};

const COLLECTION = syntheticCollection([SANS, CFF, MONO, CFF2, UNNAMED]);

describe('listFontFaces', () => {
  it('lists each face of a collection in header order with its names and outline format', () => {
    expect(listFontFaces(COLLECTION)).toStrictEqual([
      { index: 0, postScriptName: 'ListSans', familyName: 'List Sans', outlines: 'truetype' },
      { index: 1, postScriptName: 'ListCff', familyName: 'ListCff', outlines: 'cff' },
      { index: 2, postScriptName: 'ListSansMono', familyName: 'List Sans Mono', outlines: 'truetype' },
      { index: 3, postScriptName: 'ListCff2', familyName: 'ListCff2', outlines: 'cff2' },
      { index: 4, postScriptName: undefined, familyName: undefined, outlines: 'truetype' },
    ]);
  });

  it('lists a font that holds both CFF and CFF2 tables as CFF', () => {
    expect(listFontFaces(BOTH)).toStrictEqual([{ index: 0, postScriptName: 'ListBoth', familyName: 'ListBoth', outlines: 'cff' }]);
  });

  it('accepts 256 faces and refuses 257 by default', () => {
    expect(listFontFaces(headerOnly(256)).map(face => face.index)).toStrictEqual(Array.from({ length: 256 }, (_, index) => index));
    expect(() => listFontFaces(headerOnly(257))).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-faces' }));
  });

  it('lists a single font as face 0, in an sfnt or a WOFF 1.0 file', () => {
    const sans = [{ index: 0, postScriptName: 'ListSans', familyName: 'List Sans', outlines: 'truetype' }];
    const cff = [{ index: 0, postScriptName: 'ListCff', familyName: 'ListCff', outlines: 'cff' }];
    expect([listFontFaces(SANS), listFontFaces(woffFile(SANS)), listFontFaces(CFF), listFontFaces(woffFile(CFF))]).toStrictEqual([sans, sans, cff, cff]);
  });

  it('gives two faces that share a name table its names', () => {
    const shared = syntheticCollection([
      SANS,
      syntheticTrueType({
        name: 'ListSans',
        familyName: 'List Sans',
        glyphs: GLYPHS,
        characters: [
          [0x41, 1],
          [0x42, 1],
        ],
      }),
    ]);
    expect(listFontFaces(shared).map(face => face.postScriptName)).toStrictEqual(['ListSans', 'ListSans']);
  });

  it('returns frozen entries', () => {
    const faces = listFontFaces(COLLECTION);
    expect([Object.isFrozen(faces), faces.every(face => Object.isFrozen(face))]).toStrictEqual([true, true]);
  });

  it('applies the limits of parseOpenTypeFont', () => {
    expect(listFontFaces(COLLECTION, { maxFontFaces: 5, maxFontTables: 12, maxFontBytes: COLLECTION.length })).toHaveLength(5);
    expect(() => listFontFaces(COLLECTION, { maxFontFaces: 4 })).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-faces' }));
    expect(() => listFontFaces(COLLECTION, { maxFontTables: 11 })).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-tables' }));
    expect(() => listFontFaces(COLLECTION, { maxFontBytes: COLLECTION.length - 1 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-bytes' }),
    );
    expect(() => listFontFaces(COLLECTION, { maxFontFaces: 0 })).toThrow(InvalidArgumentError);
    // Four faces have a name table of 10 records.
    expect(listFontFaces(COLLECTION, { maxFontNameRecords: 40 })).toHaveLength(5);
    expect(() => listFontFaces(COLLECTION, { maxFontNameRecords: 39 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-name-records' }),
    );
    expect(() => listFontFaces(COLLECTION, { maxFontNameRecords: 0 })).toThrow(InvalidArgumentError);
  });

  it('refuses a face whose name table is damaged', () => {
    // The name table's count is the field after its version: 1000 records run past the table.
    const damaged = MONO.slice();
    damaged.set(u16(1000), (findTable(MONO, 'name')?.byteOffset ?? 0) + 2);
    expect(() => listFontFaces(syntheticCollection([SANS, damaged]))).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'font-truncated' }));
  });
});
