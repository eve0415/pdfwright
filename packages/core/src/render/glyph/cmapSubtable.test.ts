import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { cmapTable, format12, format14, format4, u16, u32 } from '../../font/trueType/cmapTableFixture.ts';

import { readCmapSubtable } from './cmapSubtable.ts';

// Format 0: format, length and language, then a glyph index byte for each code 0 to 255.
const format0 = (mappings: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const glyphs = Array.from({ length: 256 }, () => 0);
  for (const [code, glyph] of mappings) {
    glyphs[code] = glyph;
  }
  return [...u16(0, 262, 0), ...glyphs];
};

// Format 6: format, length and language, firstCode and entryCount, then a glyph index for each code from firstCode.
const format6 = (firstCode: number, glyphs: ReadonlyArray<number>): Array<number> => [
  ...u16(6, 10 + 2 * glyphs.length, 0, firstCode, glyphs.length, ...glyphs),
];

const lookup = (table: ReadonlyArray<number>, platform: number, encoding: number): ((code: number) => number | undefined) => {
  const found = readCmapSubtable(Uint8Array.from(table), platform, encoding);
  if (found === undefined) {
    throw new Error(`no subtable for (${String(platform)}, ${String(encoding)})`);
  }
  return found;
};

// The second record's offset is the last field of its 8 bytes after the 4-byte header and the first record, at 16.
const withOffset = (offset: number): Uint8Array => {
  const table = cmapTable([
    [3, 1, format6(0x41, [7])],
    [1, 0, format6(0x41, [8])],
  ]);
  table.splice(16, 4, ...u32(offset));
  return Uint8Array.from(table);
};

describe('readCmapSubtable', () => {
  // Four subtables that map U+0041 to four glyphs: the format 4 one through glyphIdArray, so that no glyph follows from another by a delta.
  const FOUR = cmapTable([
    [1, 0, format0([[0x41, 9]])],
    [3, 1, format4([{ start: 0x41, end: 0x41, delta: 0, glyphs: [21] }])],
    [3, 0, format6(0x41, [33])],
    [3, 10, format12([[0x41, 0x41, 45]])],
  ]);

  it('reads the subtable of the platform and encoding it is given, whatever format it has', () => {
    expect([lookup(FOUR, 1, 0)(0x41), lookup(FOUR, 3, 1)(0x41), lookup(FOUR, 3, 0)(0x41), lookup(FOUR, 3, 10)(0x41)]).toStrictEqual([9, 21, 33, 45]);
  });

  it.each([
    [3, 2],
    [1, 1],
    [0, 0],
    [10, 3],
    [0, 1],
  ])('gives no lookup for an absent platform %i and encoding %i', (platform, encoding) => {
    expect(readCmapSubtable(Uint8Array.from(FOUR), platform, encoding)).toBeUndefined();
  });

  it('gives no lookup for a subtable of another format, such as 2 or 14', () => {
    const others = cmapTable([
      [3, 2, [...u16(2, 6, 0)]],
      [0, 5, format14(0xfe_00, [[0x41, 0]], [])],
    ]);
    expect(readCmapSubtable(Uint8Array.from(others), 3, 2)).toBeUndefined();
    expect(readCmapSubtable(Uint8Array.from(others), 0, 5)).toBeUndefined();
  });

  it('reads the first of two records with the same platform and encoding', () => {
    const twins = cmapTable([
      [3, 1, format6(0x41, [7])],
      [3, 1, format6(0x41, [8])],
      [1, 0, format0([[0x41, 6]])],
    ]);
    expect([lookup(twins, 3, 1)(0x41), lookup(twins, 1, 0)(0x41)]).toStrictEqual([7, 6]);
  });

  it('gives no lookup when the first of two records with the same platform and encoding is in a format that is not read, and does not read the second', () => {
    const twins = cmapTable([
      [3, 1, [...u16(2, 6, 0)]],
      [3, 1, format6(0x41, [8])],
      [1, 0, format0([[0x41, 6]])],
    ]);
    expect(readCmapSubtable(Uint8Array.from(twins), 3, 1)).toBeUndefined();
    expect(lookup(twins, 1, 0)(0x41)).toBe(6);
  });

  describe('format 0', () => {
    // Codes to distinct glyphs, none in the order of its code; 0x44 is mapped to glyph 0 explicitly. A format 6 subtable follows, whose bytes a lookup past code 255 would read.
    const MAPPED = [
      [0x00, 5],
      [0x41, 9],
      [0x42, 3],
      [0x44, 0],
      [0x61, 200],
      [0xff, 17],
    ] as const;
    const TABLE = cmapTable([
      [1, 0, format0(MAPPED)],
      [3, 0, format6(0x41, [7])],
    ]);

    it('maps each code to its own glyph, and the codes it leaves out or maps to glyph 0 to nothing', () => {
      const glyph = lookup(TABLE, 1, 0);
      expect([0x00, 0x41, 0x42, 0x43, 0x44, 0x61, 0x62, 0xfe, 0xff].map(code => glyph(code))).toStrictEqual([
        5,
        9,
        3,
        undefined,
        undefined,
        200,
        undefined,
        undefined,
        17,
      ]);
    });

    it.each([256, 257, 258, 0x1_00_00, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('maps the code %f, which is no byte, to nothing', code => {
      expect(lookup(TABLE, 1, 0)(code)).toBeUndefined();
    });

    it('reads a subtable that ends with the table and refuses one a byte short', () => {
      expect(lookup(cmapTable([[1, 0, format0([[0xff, 17]])]]), 1, 0)(0xff)).toBe(17);
      const short = cmapTable([[1, 0, format0([[0xff, 17]]).slice(0, 261)]]);
      expect(() => readCmapSubtable(Uint8Array.from(short), 1, 0)).toThrow(ParseError);
      expect(() => readCmapSubtable(Uint8Array.from(short), 1, 0)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 0 }));
    });
  });

  describe('format 4', () => {
    // 0x41 to 0x44 through glyphIdArray (9, 30, 4, and 0), 0x50 mapped to glyph 0 by its delta, and 0x3000 and 0x3001 by a delta to 100 and 101.
    const TABLE = cmapTable([
      [
        3,
        1,
        format4([
          { start: 0x41, end: 0x44, delta: 0, glyphs: [9, 30, 4, 0] },
          { start: 0x50, end: 0x50, delta: -0x50 },
          { start: 0x30_00, end: 0x30_01, delta: 100 - 0x30_00 },
        ]),
      ],
    ]);

    it('maps codes to the glyphs of its segments, and the others and glyph 0 to nothing', () => {
      const glyph = lookup(TABLE, 3, 1);
      expect([0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x50, 0x30_00, 0x30_01, 0x30_02].map(code => glyph(code))).toStrictEqual([
        undefined,
        9,
        30,
        4,
        undefined,
        undefined,
        undefined,
        100,
        101,
        undefined,
      ]);
    });
  });

  describe('format 6', () => {
    // Codes 0x20 to 0x24, a format 4 subtable after them, whose first field is 4, so that a lookup past the entry count or before firstCode would read another subtable's bytes as a glyph.
    const TABLE = cmapTable([
      [1, 0, format6(0x20, [11, 0, 40, 7, 25])],
      [3, 1, format4([{ start: 0x41, end: 0x41, delta: 1 }])],
    ]);

    it('maps each code from firstCode to its own glyph, and a code mapped to glyph 0 to nothing', () => {
      const glyph = lookup(TABLE, 1, 0);
      expect([0x20, 0x21, 0x22, 0x23, 0x24].map(code => glyph(code))).toStrictEqual([11, undefined, 40, 7, 25]);
    });

    it('maps the codes below firstCode and past the entry count to nothing', () => {
      const glyph = lookup(TABLE, 1, 0);
      // Code 0x1f is index −1, which would read entryCount (5), and code 0x25 reads the first field of the format 4 subtable.
      expect([0x1f, 0x00, 0x25, 0x26, 0xff_ff, 1.5, Number.NaN].map(code => glyph(code))).toStrictEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it('reads a trimmed table of one entry at the top of the 16-bit range', () => {
      const glyph = lookup(cmapTable([[1, 0, format6(0xff_ff, [12])]]), 1, 0);
      expect([glyph(0xff_fe), glyph(0xff_ff), glyph(0x1_00_00)]).toStrictEqual([undefined, 12, undefined]);
    });

    it('reads an entry count that fits the table and refuses one entry more', () => {
      const exact = cmapTable([[1, 0, format6(0x20, [11, 12, 13])]]);
      expect(lookup(exact, 1, 0)(0x22)).toBe(13);
      const over = cmapTable([[1, 0, [...format6(0x20, [11, 12, 13]).slice(0, 8), ...u16(4), ...u16(11, 12, 13)]]]);
      expect(() => readCmapSubtable(Uint8Array.from(over), 1, 0)).toThrow(ParseError);
      expect(() => readCmapSubtable(Uint8Array.from(over), 1, 0)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 8 }));
    });

    it('refuses a subtable cut off inside its header', () => {
      const cut = Uint8Array.from(cmapTable([[1, 0, format6(0x20, [11])]])).subarray(0, 12 + 8);
      expect(() => readCmapSubtable(cut, 1, 0)).toThrow(ParseError);
      expect(() => readCmapSubtable(cut, 1, 0)).toThrow(expect.objectContaining({ offset: 8 }));
    });
  });

  describe('format 12', () => {
    // Groups of 0x41 to 0x43 from glyph 20, a supplementary plane group from glyph 7, and two groups from glyph 0, whose first codes map to glyph 0 and whose later ones to glyph 1 and 2.
    const TABLE = cmapTable([
      [
        3,
        10,
        format12([
          [0x41, 0x43, 20],
          [0x20_00, 0x20_00, 0],
          [0x20_01, 0x20_03, 0],
          [0x1_f6_00, 0x1_f6_01, 7],
        ]),
      ],
    ]);

    it('maps codes to the glyphs of its groups, the supplementary planes included, and the others and glyph 0 to nothing', () => {
      const glyph = lookup(TABLE, 3, 10);
      expect(
        [0x40, 0x41, 0x42, 0x43, 0x44, 0x20_00, 0x20_01, 0x20_02, 0x20_03, 0x20_04, 0x1_f5_ff, 0x1_f6_00, 0x1_f6_01, 0x1_f6_02].map(code => glyph(code)),
      ).toStrictEqual([undefined, 20, 21, 22, undefined, undefined, undefined, 1, 2, undefined, undefined, 7, 8, undefined]);
    });
  });

  describe('a subtable offset past the table', () => {
    it('throws a font-truncated ParseError at the offset field of its record, for an offset at the end of the table and past it', () => {
      const length = withOffset(0).length;
      for (const offset of [length, length + 1, 0xff_ff_ff_ff]) {
        expect(() => readCmapSubtable(withOffset(offset), 1, 0)).toThrow(ParseError);
        expect(() => readCmapSubtable(withOffset(offset), 1, 0)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 16 }));
      }
    });

    it('reads an offset at the last two bytes of the table, which hold a format, and refuses one at the last byte', () => {
      const length = withOffset(0).length;
      // The last two bytes are glyph 8 of the format 6 subtable: a format of 8, which names no readable format.
      expect(readCmapSubtable(withOffset(length - 2), 1, 0)).toBeUndefined();
      expect(() => readCmapSubtable(withOffset(length - 1), 1, 0)).toThrow(ParseError);
      expect(() => readCmapSubtable(withOffset(length - 1), 1, 0)).toThrow(expect.objectContaining({ offset: length }));
    });

    it('does not follow the offset of a record it was not asked for', () => {
      expect(lookup(Array.from(withOffset(0xff_ff_ff_ff)), 3, 1)(0x41)).toBe(7);
    });
  });
});
