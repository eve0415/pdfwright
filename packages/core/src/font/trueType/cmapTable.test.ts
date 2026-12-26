import type { CmapReading, TrueTypeCmap } from './cmapTable.ts';
import type { TestSegment } from './cmapTableFixture.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { readCmapTable, readTrueTypeCmap } from './cmapTable.ts';
import { bytes, cmapTable, format12, format14, format4, u16, u24, u32 } from './cmapTableFixture.ts';

// A font program holding only a table directory and the given tables, each at a 4-byte aligned offset.
const program = (tables: ReadonlyArray<readonly [string, ReadonlyArray<number>]>): Uint8Array => {
  const header = [...u32(0x00_01_00_00), ...u16(tables.length, 0, 0, 0)];
  let offset = header.length + 16 * tables.length;
  const directory: Array<number> = [];
  const bodies: Array<number> = [];
  for (const [tag, body] of tables) {
    directory.push(...Array.from(tag, character => character.codePointAt(0) ?? 0), ...u32(0, offset, body.length));
    const padded = [...body, ...Array.from({ length: (4 - (body.length % 4)) % 4 }, () => 0)];
    // A loop rather than a spread call, which runs out of stack for tables of a few hundred kilobytes.
    for (const byte of padded) {
      bodies.push(byte);
    }
    offset += padded.length;
  }
  return Uint8Array.from([...header, ...directory, ...bodies]);
};

const cmapOf = (reading: CmapReading): TrueTypeCmap => {
  if (reading.kind !== 'cmap') {
    throw new Error(`expected a cmap, got ${reading.kind}`);
  }
  return reading.cmap;
};

// A program with one cmap table of the given subtables.
const programWith = (subtables: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>): Uint8Array => program([['cmap', cmapTable(subtables)]]);

// Count byte reads through every subarray of the same font program.
const countReads = (input: Uint8Array) => {
  let reads = 0;
  const counted = (data: Uint8Array): Uint8Array =>
    new Proxy(data, {
      get(target, property): number | Uint8Array['subarray'] | undefined {
        if (property === 'subarray') {
          return (start?: number, end?: number): Uint8Array => counted(target.subarray(start, end));
        }
        if (property === 'length') {
          return target.length;
        }
        if (typeof property === 'string' && /^\d+$/u.test(property)) {
          reads++;
          return target[Number(property)];
        }
        throw new Error('unexpected font byte access');
      },
    });
  return { program: counted(input), reads: () => reads };
};

describe('embedded TrueType cmap tables', () => {
  it.each([
    {
      label: 'format 4 segments that share a code',
      encoding: 1,
      // 0x42 is the second code of the first segment and the first of the second, which reads its glyphs through glyphIdArray.
      subtable: format4([
        { start: 0x41, end: 0x42, delta: -0x40 },
        { start: 0x42, end: 0x44, delta: 0, glyphs: [20, 21, 22] },
      ]),
      glyphs: [undefined, 1, 2, 21, 22, undefined],
    },
    {
      label: 'format 4 segments out of order, one inside another and one that starts after its end',
      encoding: 1,
      subtable: format4([
        { start: 0x43, end: 0x44, delta: -0x3f },
        { start: 0x45, end: 0x40, delta: 30 },
        { start: 0x42, end: 0x42, delta: 40 },
        { start: 0x41, end: 0x42, delta: -0x40 },
      ]),
      glyphs: [undefined, 1, 2, 4, 5, undefined],
    },
    {
      label: 'format 4 segments that start together',
      encoding: 1,
      subtable: format4([
        { start: 0x41, end: 0x42, delta: -0x40 },
        { start: 0x41, end: 0x44, delta: 0 },
      ]),
      glyphs: [undefined, 1, 2, 0x43, 0x44, undefined],
    },
    {
      label: 'a closing format 4 segment written twice',
      encoding: 1,
      subtable: format4([
        { start: 0x41, end: 0x44, delta: -0x40 },
        { start: 0xff_ff, end: 0xff_ff, delta: 1 },
      ]),
      glyphs: [undefined, 1, 2, 3, 4, undefined],
    },
    {
      label: 'format 12 groups that share a code, out of order, and one that starts after its end',
      encoding: 10,
      subtable: format12([
        [0x42, 0x44, 20],
        [0x41, 0x42, 1],
        [0x45, 0x40, 30],
      ]),
      glyphs: [undefined, 1, 2, 21, 22, undefined],
    },
  ])('reads $label, a code taking the range that starts first', ({ encoding, subtable, glyphs }) => {
    const cmap = cmapOf(readTrueTypeCmap(programWith([[3, encoding, subtable]])));
    const codePoints = [0x40, 0x41, 0x42, 0x43, 0x44, 0x45];
    expect(codePoints.map(codePoint => cmap.glyph(codePoint))).toStrictEqual(glyphs);
    expect(inverseFaults(cmap, codePoints)).toStrictEqual({ missing: [], stray: [], listed: 4, mapped: 4 });
  });

  it('maps characters through format 4 deltas and glyph arrays, and nothing outside its segments', () => {
    const subtable = format4([
      { start: 0x41, end: 0x43, delta: -0x3f },
      { start: 0x30_00, end: 0x30_02, delta: 0, glyphs: [9, 0, 11] },
    ]);
    const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 1, subtable]])));
    expect([cmap.platform, cmap.encoding, cmap.format]).toStrictEqual([3, 1, 4]);
    expect([0x41, 0x43, 0x44, 0x30_00, 0x30_01, 0x30_02, 0x1_00_00].map(codePoint => cmap.glyph(codePoint))).toStrictEqual([
      2,
      4,
      undefined,
      9,
      undefined,
      11,
      undefined,
    ]);
    expect([cmap.characters(2), cmap.characters(9), cmap.characters(10)]).toStrictEqual([[0x41], [0x30_00], []]);
  });

  it.each([
    {
      format: 4,
      encoding: 1,
      subtable: format4([{ start: 0x41, end: 0x60, delta: 0, glyphs: Array.from({ length: 32 }, (_, index) => index + 1) }]),
      characters: Array.from({ length: 32 }, (_, index) => 0x41 + index),
    },
    {
      format: 12,
      encoding: 10,
      subtable: format12(Array.from({ length: 32 }, (_, index) => [0x1_00_00 + 2 * index, 0x1_00_00 + 2 * index, index + 1] as const)),
      characters: Array.from({ length: 32 }, (_, index) => 0x1_00_00 + 2 * index),
    },
  ])('builds the format $format reverse index once across distinct glyphs', ({ encoding, subtable, characters }) => {
    const input = programWith([[3, encoding, subtable]]);
    const counted = countReads(input);
    const cmap = cmapOf(readTrueTypeCmap(counted.program));
    const [first] = characters;
    expect(cmap.characters(1)).toStrictEqual([first]);
    const indexedReads = counted.reads();
    expect(indexedReads).toBeLessThanOrEqual(4 * input.length);
    for (const [index, character] of characters.entries()) {
      expect(cmap.characters(index + 1)).toStrictEqual([character]);
    }
    for (let glyph = characters.length + 1; glyph <= 4 * characters.length; glyph++) {
      expect(cmap.characters(glyph)).toStrictEqual([]);
    }
    expect(cmap.characters(1)).toStrictEqual([first]);
    expect(counted.reads()).toBe(indexedReads);
  });

  it('reverses format 4 aliases, glyph arrays and wrapped deltas', () => {
    const subtable = format4([
      { start: 0x41, end: 0x43, delta: -0x3f },
      { start: 0x1_00, end: 0x1_02, delta: 2, glyphs: [0xff_ff, 0, 2] },
      { start: 0x2_00, end: 0x2_00, delta: -0x1_fe },
      { start: 0xff_fd, end: 0xff_fe, delta: 2 },
    ]);
    const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 1, subtable]])));
    expect([0, 1, 2, 3, 4, 5, 0xff_ff].map(glyph => cmap.characters(glyph))).toStrictEqual([
      [],
      [0x1_00],
      [0x41, 0x2_00],
      [0x42],
      [0x43, 0x1_02],
      [],
      [0xff_fd],
    ]);
  });

  it('reverses format 12 aliases across groups and supplementary planes', () => {
    const subtable = format12([
      [0x41, 0x43, 7],
      [0x1_00_00, 0x1_00_02, 8],
      [0x10_ff_ff, 0x10_ff_ff, 7],
    ]);
    const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 10, subtable]])));
    expect([7, 8, 9, 10, 11].map(glyph => cmap.characters(glyph))).toStrictEqual([[0x41, 0x10_ff_ff], [0x42, 0x1_00_00], [0x43, 0x1_00_01], [0x1_00_02], []]);
  });

  it('prefers a (3, 10) format 12 subtable, which reaches beyond the Basic Multilingual Plane', () => {
    const table = cmapTable([
      [3, 1, format4([{ start: 0x41, end: 0x41, delta: 1 }])],
      [
        3,
        10,
        format12([
          [0x41, 0x41, 7],
          [0x2_0b_b7, 0x2_0b_b8, 100],
        ]),
      ],
    ]);
    const input = program([
      ['head', u32(0, 0, 0)],
      ['cmap', table],
    ]);
    const cmap = cmapOf(readTrueTypeCmap(input));
    expect([cmap.format, cmap.glyph(0x41), cmap.glyph(0x2_0b_b8), cmap.glyph(0x2_0b_b9)]).toStrictEqual([12, 7, 101, undefined]);
    expect([cmap.characters(7), cmap.characters(101), cmap.characters(102)]).toStrictEqual([[0x41], [0x2_0b_b8], []]);
  });

  it('reads format 14 variation sequences as default or as a glyph of their own', () => {
    const base = format4([{ start: 0x84_5b, end: 0x84_5b, delta: 0 }]);
    // The default UVS range starts at U+845B with additionalCount 2, so it covers U+845B to U+845D.
    const variations = format14(0xe_01_00, [[0x84_5b, 2]], [[0x84_60, 77]]);
    const cmap = cmapOf(
      readTrueTypeCmap(
        programWith([
          [0, 3, base],
          [0, 5, variations],
        ]),
      ),
    );
    expect([
      cmap.variant(0x84_5b, 0xe_01_00),
      cmap.variant(0x84_5d, 0xe_01_00),
      cmap.variant(0x84_5e, 0xe_01_00),
      cmap.variant(0x84_60, 0xe_01_00),
      cmap.variant(0x84_5b, 0xe_01_01),
    ]).toStrictEqual(['default', 'default', undefined, 77, undefined]);
  });

  it('finds a default sequence in any of several default UVS ranges, listed in any order', () => {
    const base = format4([{ start: 0x41, end: 0x41, delta: 0 }]);
    // Ranges U+0090, U+0041 to U+0043 and U+0060 to U+0061, written out of order.
    const variations = format14(
      0xfe_00,
      [
        [0x90, 0],
        [0x41, 2],
        [0x60, 1],
      ],
      [],
    );
    const cmap = cmapOf(
      readTrueTypeCmap(
        programWith([
          [0, 3, base],
          [0, 5, variations],
        ]),
      ),
    );
    const codePoints = [0x40, 0x41, 0x43, 0x44, 0x5f, 0x60, 0x61, 0x62, 0x8f, 0x90, 0x91];
    expect(codePoints.map(codePoint => cmap.variant(codePoint, 0xfe_00))).toStrictEqual([
      undefined,
      'default',
      'default',
      undefined,
      undefined,
      'default',
      'default',
      undefined,
      undefined,
      'default',
      undefined,
    ]);
  });

  it('finds a default sequence in default UVS ranges that overlap, as a scan of every range would', () => {
    const base = format4([{ start: 0x41, end: 0x41, delta: 0 }]);
    // U+0041 to U+0060, then U+0042 and U+0043 inside it: overlapping ranges the specification does not allow.
    const variations = format14(
      0xfe_00,
      [
        [0x41, 0x1f],
        [0x42, 0],
        [0x43, 0],
      ],
      [],
    );
    const cmap = cmapOf(
      readTrueTypeCmap(
        programWith([
          [0, 3, base],
          [0, 5, variations],
        ]),
      ),
    );
    expect([0x40, 0x41, 0x43, 0x50, 0x60, 0x61].map(codePoint => cmap.variant(codePoint, 0xfe_00))).toStrictEqual([
      undefined,
      'default',
      'default',
      'default',
      'default',
      undefined,
    ]);
  });

  it('reports a program without a cmap table or without a Unicode subtable', () => {
    const withoutCmap = program([['head', u32(0)]]);
    const withoutUnicode = programWith([[1, 0, u16(6, 10, 0, 0, 0)]]);
    expect([readTrueTypeCmap(withoutCmap), readTrueTypeCmap(withoutUnicode)]).toStrictEqual([{ kind: 'absent' }, { kind: 'absent' }]);
  });

  it('reports truncated and inconsistent tables without throwing', () => {
    const good = programWith([[3, 1, format4([{ start: 0x41, end: 0x43, delta: 1 }])]]);
    const truncated = good.slice(0, -6);
    const bigCount = Uint8Array.from(good);
    // segCountX2 sits 6 bytes into the format 4 subtable, which follows the 12-byte header, one 16-byte table record and the 12-byte cmap header.
    bigCount[12 + 16 + 12 + 6] = 0xff;
    const collection = Uint8Array.of(0x74, 0x74, 0x63, 0x66, 0, 1);
    const kinds = [truncated, bigCount, collection, new Uint8Array(3)].map(input => readTrueTypeCmap(input).kind);
    expect(kinds).toStrictEqual(['unreadable', 'unreadable', 'unreadable', 'unreadable']);
  });
});

// The bytes of a cmap table with the given subtables, with the big-endian unsigned integers of the given byte widths overwritten at the given offsets in the table.
const patched = (
  subtables: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>,
  fields: ReadonlyArray<readonly [offset: number, width: number, value: number]>,
): Uint8Array => {
  const table = Uint8Array.from(cmapTable(subtables));
  for (const [offset, width, value] of fields) {
    table.set(bytes([value, width]), offset);
  }
  return table;
};

// One format 4 subtable follows the 4-byte cmap header and one 8-byte encoding record, at 12; with a format 4 subtable of two segments first (32 bytes), a second subtable starts at 4 + 16 + 32 = 52.
const ONE_SEGMENT = format4([{ start: 0x41, end: 0x41, delta: 1 }]);
const FIRST = 12;
const SECOND = 52;

describe('cmap table refusals', () => {
  it.each([
    // The cmap header's numTables is the uint16 at bytes 2 and 3, so a three-byte table ends inside it.
    { label: 'a table that ends inside its header', table: Uint8Array.of(0, 0, 0), reason: 'font-truncated', offset: 3 },
    // OpenType 1.9.1, cmap, Format 4: segCountX2 at 6 is twice the segment count, which needs 16 + 8 × segCount bytes of the subtable's length at 2.
    { label: 'a format 4 segCountX2 that is odd', table: patched([[3, 1, ONE_SEGMENT]], [[FIRST + 6, 2, 5]]), reason: 'font-invalid', offset: 0 },
    {
      label: 'a format 4 segment count past the subtable',
      table: patched([[3, 1, ONE_SEGMENT]], [[FIRST + 6, 2, 0x10_04]]),
      reason: 'font-invalid',
      offset: 0,
    },
    {
      label: 'a format 4 length one byte short of its segments',
      table: patched([[3, 1, ONE_SEGMENT]], [[FIRST + 2, 2, 31]]),
      reason: 'font-invalid',
      offset: 0,
    },
    // Format 12: length at 4 and numGroups at 12, with 16 + 12 × numGroups bytes needed.
    {
      label: 'a format 12 group count past the subtable',
      table: patched([[3, 10, format12([[0x41, 0x41, 1]])]], [[FIRST + 12, 4, 2]]),
      reason: 'font-invalid',
      offset: 0,
    },
    {
      label: 'a format 12 length one byte short of its groups',
      table: patched([[3, 10, format12([[0x41, 0x41, 1]])]], [[FIRST + 4, 4, 27]]),
      reason: 'font-invalid',
      offset: 0,
    },
    // Format 14: length at 2 and numVarSelectorRecords at 6, with 10 + 11 × numVarSelectorRecords bytes needed; this fixture's one record gives the default UVS table at 21.
    {
      label: 'a format 14 length one byte short of its records',
      table: patched(
        [
          [3, 1, ONE_SEGMENT],
          [0, 5, format14(0xfe_00, [], [])],
        ],
        [[SECOND + 2, 4, 20]],
      ),
      reason: 'font-invalid',
      offset: 0,
    },
    // This fixture's one default range and empty non-default table make the subtable 21 + 8 + 4 = 33 bytes, the last in the table, so a default UVS table of 3 ranges needs 21 + 4 + 4 × 3 = 37.
    {
      label: 'a default UVS table one range past the subtable',
      table: patched(
        [
          [3, 1, ONE_SEGMENT],
          [0, 5, format14(0xfe_00, [[0x41, 0]], [])],
        ],
        [[SECOND + 21, 4, 3]],
      ),
      reason: 'font-invalid',
      offset: 0,
    },
    // With no default ranges, the default UVS table is its 4-byte count alone, so the non-default UVS table starts at 25.
    {
      label: 'a non-default UVS table whose mapping count runs past the subtable',
      table: patched(
        [
          [3, 1, ONE_SEGMENT],
          [0, 5, format14(0xfe_00, [], [[0x41, 7]])],
        ],
        [[SECOND + 25, 4, 0x1_00]],
      ),
      reason: 'font-invalid',
      offset: 0,
    },
  ])('refuses $label with ParseError reason $reason', ({ table, reason, offset }) => {
    expect(() => readCmapTable(table, 'font-file')).toThrow(ParseError);
    expect(() => readCmapTable(table, 'font-file')).toThrow(expect.objectContaining({ reason, offset }));
  });

  it('reads each subtable whose length exactly fits its contents', () => {
    const fits = [
      patched([[3, 1, ONE_SEGMENT]], [[FIRST + 2, 2, 32]]),
      patched([[3, 10, format12([[0x41, 0x41, 1]])]], [[FIRST + 4, 4, 28]]),
      patched(
        [
          [3, 1, ONE_SEGMENT],
          [0, 5, format14(0xfe_00, [], [])],
        ],
        [[SECOND + 2, 4, 21]],
      ),
      // A default UVS table of 2 ranges in the same 33-byte subtable needs 21 + 4 + 4 × 2 = 33 bytes.
      patched(
        [
          [3, 1, ONE_SEGMENT],
          [0, 5, format14(0xfe_00, [[0x41, 0]], [])],
        ],
        [[SECOND + 21, 4, 2]],
      ),
    ];
    expect(fits.map(table => readCmapTable(table, 'font-file').kind)).toStrictEqual(['cmap', 'cmap', 'cmap', 'cmap']);
  });
});

// A cmap table with a format 4 subtable that maps A to glyph 0x42 and the given format 14 subtable.
const withVariations = (variations: ReadonlyArray<number>): Array<number> =>
  cmapTable([
    [3, 1, format4([{ start: 0x41, end: 0x41, delta: 1 }])],
    [0, 5, variations],
  ]);

const readFontFile = (table: ReadonlyArray<number>): CmapReading => readCmapTable(Uint8Array.from(table), 'font-file');

// What a program that embeds `table` maps A to, and what it gives the code point 0x1000 with U+FE0F, or the kind of reading when it gives no cmap.
const embeddedLookups = (table: ReadonlyArray<number>) => {
  const reading = readTrueTypeCmap(program([['cmap', table]]));
  return reading.kind === 'cmap' ? [reading.cmap.glyph(0x41), reading.cmap.variant(0x10_00, 0xfe_0f)] : reading.kind;
};

// Format 14 with `count` selector records that list no sequences.
const emptySelectors = (count: number): Array<number> => [
  ...u16(14),
  ...u32(10 + 11 * count, count),
  ...Array.from({ length: count }, (_, index) => [...u24(0xfe_00 + index), ...u32(0, 0)]).flat(),
];

// `count` non-default variation mappings, each to glyph 1.
const variationMappings = (count: number): Array<readonly [number, number]> => Array.from({ length: count }, (_, index) => [0x10_00 + index, 1] as const);

// What breaks the inverse of a cmap over some code points: mapped code points missing from their glyph's characters, characters that map to another glyph, and how many characters the mapped glyphs list against how many code points map.
interface InverseFaults {
  readonly missing: Array<number>;
  readonly stray: Array<number>;
  readonly listed: number;
  readonly mapped: number;
}

const inverseFaults = (cmap: TrueTypeCmap, codePoints: ReadonlyArray<number>): InverseFaults => {
  const mapped = codePoints.flatMap(codePoint => {
    const glyph = cmap.glyph(codePoint);
    return glyph === undefined ? [] : [[codePoint, glyph] as const];
  });
  const glyphs = [...new Set(mapped.map(([, glyph]) => glyph))];
  return {
    missing: mapped.flatMap(([codePoint, glyph]) => (cmap.characters(glyph).includes(codePoint) ? [] : [codePoint])),
    stray: glyphs.flatMap(glyph => cmap.characters(glyph).filter(codePoint => cmap.glyph(codePoint) !== glyph)),
    listed: glyphs.flatMap(glyph => cmap.characters(glyph)).length,
    mapped: mapped.length,
  };
};

describe('embedded TrueType cmap tables, damaged or at their limits', () => {
  it.each([
    { label: 'a format 12 group past U+10FFFF', subtable: (): Array<number> => format12([[0x10_ff_f0, 0x11_00_00, 1]]), encoding: 10 },
    {
      label: 'an odd segCountX2',
      subtable: (): Array<number> => {
        // OpenType 1.9.1, cmap, Format 4: segCountX2 is 2 × segCount, so 5 is no segment count.
        // Read as 2.5 segments, the arrays start at half-integer offsets (startCode at 21, idDelta at 26, idRangeOffset at 31), and the values there form three ordered, disjoint segments, so only the oddness is wrong.
        const subtable = Array.from({ length: 38 }, () => 0);
        const fields = [
          [0, 4],
          [2, 38],
          [6, 5],
          [14, 0x41],
          [16, 0x51],
          [18, 0xff_ff],
          [21, 0x41],
          [23, 0x50],
          [25, 0x60],
          [28, 1],
        ] as const;
        for (const [offset, value] of fields) {
          subtable.splice(offset, 2, ...u16(value));
        }
        return subtable;
      },
      encoding: 1,
    },
  ])('reports $label as unreadable', ({ subtable, encoding }) => {
    expect(readTrueTypeCmap(programWith([[3, encoding, subtable()]])).kind).toBe('unreadable');
  });

  it('reads a format 12 group that ends at U+10FFFF', () => {
    const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 10, format12([[0x10_ff_f0, 0x10_ff_ff, 1]])]])));
    expect(cmap.glyph(0x10_ff_ff)).toBe(16);
  });

  it('gives no glyph for a glyphIdArray entry the subtable length does not cover, and reads the entry it does', () => {
    const segments = [
      { start: 0x41, end: 0x42, delta: 0, glyphs: [5, 6] },
      { start: 0x61, end: 0x61, delta: 1 },
    ];
    // Three segments with the closing one: the 16-byte header and arrays are followed by glyphIdArray.
    const lengthOf = (covered: number): Array<number> => {
      const subtable = format4(segments);
      subtable.splice(2, 2, ...u16(16 + 8 * 3 + 2 * covered));
      return subtable;
    };
    const glyphs = [0, 1].map(covered => {
      const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 1, lengthOf(covered)]])));
      return [cmap.glyph(0x41), cmap.glyph(0x42), cmap.glyph(0x61)];
    });
    expect(glyphs).toStrictEqual([
      [undefined, undefined, 0x62],
      [5, undefined, 0x62],
    ]);
  });

  it.each([
    {
      label: '(3, 1) format 4 over (0, 3) format 4',
      subtables: [
        [0, 3, format4([{ start: 0x41, end: 0x41, delta: 6 }])],
        [3, 1, format4([{ start: 0x41, end: 0x41, delta: 7 }])],
      ],
      chosen: [3, 1, 4, 0x48],
    },
    {
      label: '(0, 4) format 12 over (3, 1) format 4',
      subtables: [
        [3, 1, format4([{ start: 0x41, end: 0x41, delta: 7 }])],
        [0, 4, format12([[0x41, 0x41, 9]])],
      ],
      chosen: [0, 4, 12, 9],
    },
  ] as const)('prefers $label', ({ subtables, chosen }) => {
    const cmap = cmapOf(readTrueTypeCmap(programWith(subtables)));
    expect([cmap.platform, cmap.encoding, cmap.format, cmap.glyph(0x41)]).toStrictEqual(chosen);
  });

  it('reads no Unicode subtable from a (3, 10) subtable in format 4', () => {
    expect(readTrueTypeCmap(programWith([[3, 10, format4([{ start: 0x41, end: 0x41, delta: 1 }])]]))).toStrictEqual({ kind: 'absent' });
  });

  it('reports a subtable record whose offset lies past the cmap table as unreadable', () => {
    const table = cmapTable([[3, 1, format4([{ start: 0x41, end: 0x41, delta: 1 }])]]);
    // The record's offset is the last 32-bit field of the 8-byte record after the 4-byte cmap header.
    table.splice(8, 4, ...u32(0xff_ff));
    expect(readTrueTypeCmap(program([['cmap', table]])).kind).toBe('unreadable');
  });

  it('reads the Unicode subtable of an embedded program beside a record whose offset leaves no format in the table, which a font file refuses', () => {
    // The offset of the (0, 5) record is the last 32-bit field of the second record, at 16; one byte short of the end holds half a format.
    const table = withVariations(format14(0xfe_0f, [], [[0x10_00, 7]]));
    expect(embeddedLookups(table)).toStrictEqual([0x42, 7]);
    table.splice(16, 4, ...u32(table.length - 1));
    expect(embeddedLookups(table)).toStrictEqual([0x42, undefined]);
    expect(() => readFontFile(table)).toThrow(ParseError);
    expect(() => readFontFile(table)).toThrow(expect.objectContaining({ reason: 'font-truncated' }));
  });

  it.each([
    ['selector records', emptySelectors(16_384), emptySelectors(16_385), undefined],
    ['entries counting its record', format14(0xfe_0f, [], variationMappings(16_383)), format14(0xfe_0f, [], variationMappings(16_384)), 1],
  ] as const)('reads 16,384 format 14 %s, and one more as no sequence in an embedded program and ResourceLimitError in a font file', (_, at, past, variant) => {
    expect(readFontFile(withVariations(at)).kind).toBe('cmap');
    expect(() => readFontFile(withVariations(past))).toThrow(ResourceLimitError);
    expect(() => readFontFile(withVariations(past))).toThrow(expect.objectContaining({ reason: 'cmap-variation-entries' }));
    expect([embeddedLookups(withVariations(at)), embeddedLookups(withVariations(past))]).toStrictEqual([
      [0x42, variant],
      [0x42, undefined],
    ]);
  });

  it('reads a damaged format 14 subtable as no sequence in an embedded program and ParseError in a font file', () => {
    const variations = format14(0xfe_0f, [], [[0x10_00, 7]]);
    // With no default ranges, the non-default UVS table's numUVSMappings lies at 25; it claims 16,384 mappings where one is present, which with the record would also pass the 16,384 entry limit, so only the fit check can find it.
    variations.splice(25, 4, ...u32(16_384));
    expect(embeddedLookups(withVariations(variations))).toStrictEqual([0x42, undefined]);
    expect(() => readFontFile(withVariations(variations))).toThrow(ParseError);
    expect(() => readFontFile(withVariations(variations))).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
  });
});

describe('properties', () => {
  // Disjoint segments below U+FF00, each mapped by a delta or through glyphIdArray, and disjoint format 12 groups across the planes.
  const segment = fc.record({
    gap: fc.integer({ min: 1, max: 40 }),
    span: fc.integer({ min: 0, max: 8 }),
    delta: fc.integer({ min: 0, max: 65_535 }),
    glyphs: fc.option(fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 9, maxLength: 9 }), { nil: undefined }),
  });
  const group = fc.record({ gap: fc.integer({ min: 1, max: 30_000 }), span: fc.integer({ min: 0, max: 8 }), glyph: fc.integer({ min: 0, max: 60 }) });

  it('inverts format 4 segments exactly', async () => {
    await fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 40 }), items => {
        let next = 0;
        const segments = items.map(({ gap, span, delta, glyphs }): TestSegment => {
          const start = next + gap;
          next = start + span;
          return glyphs === undefined ? { start, end: start + span, delta } : { start, end: start + span, delta, glyphs: glyphs.slice(0, span + 1) };
        });
        const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 1, format4(segments)]])));
        const faults = inverseFaults(
          cmap,
          Array.from({ length: next + 2 }, (_, index) => index),
        );
        expect(faults).toStrictEqual({ missing: [], stray: [], listed: faults.mapped, mapped: faults.mapped });
      }),
    );
  });

  it('inverts format 12 groups exactly', async () => {
    await fc.assert(
      fc.property(fc.array(group, { minLength: 1, maxLength: 30 }), items => {
        let next = 0;
        const groups = items.map(({ gap, span, glyph }) => {
          const start = next + gap;
          next = start + span;
          return [start, start + span, glyph] as const;
        });
        const cmap = cmapOf(readTrueTypeCmap(programWith([[3, 10, format12(groups)]])));
        const faults = inverseFaults(cmap, [
          ...new Set(groups.flatMap(([start, end]) => Array.from({ length: end - start + 3 }, (_, index) => start - 1 + index))),
        ]);
        expect(faults).toStrictEqual({ missing: [], stray: [], listed: faults.mapped, mapped: faults.mapped });
      }),
    );
  });
});
