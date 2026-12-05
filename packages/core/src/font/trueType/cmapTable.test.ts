import type { CmapReading, TrueTypeCmap } from './cmapTable.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { readCmapSubtable, readTrueTypeCmap } from './cmapTable.ts';

// Big-endian bytes of unsigned integers of the given byte widths.
const bytes = (...fields: ReadonlyArray<readonly [number, number]>): Array<number> =>
  fields.flatMap(([value, width]) => Array.from({ length: width }, (_, index) => Math.floor(value / 256 ** (width - 1 - index)) % 256));

const u16 = (...values: ReadonlyArray<number>): Array<number> => bytes(...values.map(value => [value, 2] as const));
const u32 = (...values: ReadonlyArray<number>): Array<number> => bytes(...values.map(value => [value, 4] as const));
const u24 = (value: number): Array<number> => bytes([value, 3]);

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

// A cmap table with the given subtables, as [platform, encoding, subtable bytes].
const cmapTable = (subtables: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>): Array<number> => {
  let offset = 4 + 8 * subtables.length;
  const records: Array<number> = [];
  const bodies: Array<number> = [];
  for (const [platform, encoding, body] of subtables) {
    records.push(...u16(platform, encoding), ...u32(offset));
    for (const byte of body) {
      bodies.push(byte);
    }
    offset += body.length;
  }
  return [...u16(0, subtables.length), ...records, ...bodies];
};

// Format 4 with the given segments: `glyphs`, when given, are read through idRangeOffset instead of the delta.
interface TestSegment {
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  readonly glyphs?: ReadonlyArray<number>;
}

const format4 = (segments: ReadonlyArray<TestSegment>): Array<number> => {
  const all: ReadonlyArray<TestSegment> = [...segments, { start: 0xff_ff, end: 0xff_ff, delta: 1 }];
  const count = all.length;
  const glyphArrays: Array<number> = [];
  const rangeOffsets = all.map(({ glyphs }, index) => {
    if (glyphs === undefined) {
      return 0;
    }
    // idRangeOffset counts bytes from its own position to the glyph in glyphIdArray.
    const offset = 2 * (count - index) + 2 * glyphArrays.length;
    glyphArrays.push(...glyphs);
    return offset;
  });
  const body = [
    ...u16(...all.map(({ end }) => end)),
    ...u16(0),
    ...u16(...all.map(({ start }) => start)),
    ...u16(...all.map(({ delta }) => (delta + 65_536) % 65_536)),
    ...u16(...rangeOffsets),
    ...u16(...glyphArrays),
  ];
  return [...u16(4, 14 + body.length, 0, 2 * count, 0, 0, 0), ...body];
};

const format12 = (groups: ReadonlyArray<readonly [number, number, number]>): Array<number> => [
  ...u16(12, 0),
  ...u32(16 + 12 * groups.length, 0, groups.length),
  ...groups.flatMap(([start, end, glyph]) => u32(start, end, glyph)),
];

// Format 14 with one selector record: a default UVS range [start, additional count] and non-default mappings [code point, glyph].
const format14 = (selector: number, ranges: ReadonlyArray<readonly [number, number]>, mappings: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const defaultTable = [...u32(ranges.length), ...ranges.flatMap(([start, count]) => [...u24(start), count])];
  const mappingTable = [...u32(mappings.length), ...mappings.flatMap(([codePoint, glyph]) => [...u24(codePoint), ...u16(glyph)])];
  const header = 10 + 11;
  return [
    ...u16(14),
    ...u32(header + defaultTable.length + mappingTable.length, 1),
    ...u24(selector),
    ...u32(header, header + defaultTable.length),
    ...defaultTable,
    ...mappingTable,
  ];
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
  it('refuses unsorted or overlapping format 4 segments and format 12 groups', () => {
    const cases = [
      programWith([
        [
          3,
          10,
          format12([
            [100, 100, 7],
            [65, 65, 3],
          ]),
        ],
      ]),
      programWith([
        [
          3,
          10,
          format12([
            [65, 100, 3],
            [100, 120, 7],
          ]),
        ],
      ]),
      programWith([
        [
          3,
          1,
          format4([
            { start: 100, end: 100, delta: 1 },
            { start: 65, end: 65, delta: 1 },
          ]),
        ],
      ]),
      programWith([
        [
          3,
          1,
          format4([
            { start: 65, end: 100, delta: 1 },
            { start: 100, end: 120, delta: 1 },
          ]),
        ],
      ]),
    ];
    expect(cases.map(input => readTrueTypeCmap(input).kind)).toStrictEqual(['unreadable', 'unreadable', 'unreadable', 'unreadable']);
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

  it('limits decoded format 14 mappings before building a large map', () => {
    const base = format4([{ start: 0x41, end: 0x41, delta: 1 }]);
    const mappings = Array.from({ length: 16_385 }, (_, index) => [0x10_00 + index, 1] as const);
    const variations = format14(0xfe_0f, [], mappings);
    expect(() =>
      readTrueTypeCmap(
        programWith([
          [3, 1, base],
          [0, 5, variations],
        ]),
      ),
    ).toThrow(ResourceLimitError);
    expect(() =>
      readTrueTypeCmap(
        programWith([
          [3, 1, base],
          [0, 5, variations],
        ]),
      ),
    ).toThrow(expect.objectContaining({ reason: 'cmap-variation-entries' }));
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

// A program with a format 4 subtable and the given format 14 subtable.
const withVariations = (variations: ReadonlyArray<number>): Uint8Array =>
  programWith([
    [3, 1, format4([{ start: 0x41, end: 0x41, delta: 1 }])],
    [0, 5, variations],
  ]);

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
    { label: 'a format 4 segment that starts after its end', subtable: (): Array<number> => format4([{ start: 0x50, end: 0x41, delta: 1 }]), encoding: 1 },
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

  it('accepts 16,384 format 14 selector records and throws ResourceLimitError for one more', () => {
    expect(readTrueTypeCmap(withVariations(emptySelectors(16_384))).kind).toBe('cmap');
    expect(() => readTrueTypeCmap(withVariations(emptySelectors(16_385)))).toThrow(ResourceLimitError);
    expect(() => readTrueTypeCmap(withVariations(emptySelectors(16_385)))).toThrow(expect.objectContaining({ reason: 'cmap-variation-entries' }));
  });

  it('accepts 16,384 format 14 entries counting its record and throws ResourceLimitError for one more', () => {
    expect(readTrueTypeCmap(withVariations(format14(0xfe_0f, [], variationMappings(16_383)))).kind).toBe('cmap');
    expect(() => readTrueTypeCmap(withVariations(format14(0xfe_0f, [], variationMappings(16_384))))).toThrow(ResourceLimitError);
    expect(() => readTrueTypeCmap(withVariations(format14(0xfe_0f, [], variationMappings(16_384))))).toThrow(
      expect.objectContaining({ reason: 'cmap-variation-entries' }),
    );
  });

  it('reports a default UVS table that runs past the subtable as unreadable', () => {
    const variations = format14(0xfe_0f, [[0x41, 0]], []);
    // The default UVS table follows the 21-byte header and record; its numUnicodeValueRanges claims 16,384 ranges where one is present, which with the record would also pass the 16,384 entry limit, so only the fit check can report it as unreadable.
    variations.splice(21, 4, ...u32(16_384));
    expect(readTrueTypeCmap(withVariations(variations)).kind).toBe('unreadable');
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

  it('inverts format 4 segments exactly', () => {
    fc.assert(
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

  it('inverts format 12 groups exactly', () => {
    fc.assert(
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
