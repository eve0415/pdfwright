// Builders of the bytes of `cmap` tables and their subtables (OpenType 1.9.1, cmap), for tests.
// Big-endian bytes of unsigned integers of the given byte widths.
export const bytes = (...fields: ReadonlyArray<readonly [number, number]>): Array<number> =>
  fields.flatMap(([value, width]) => Array.from({ length: width }, (_, index) => Math.floor(value / 2 ** (8 * (width - 1 - index))) % 256));

export const u16 = (...values: ReadonlyArray<number>): Array<number> => bytes(...values.map(value => [value, 2] as const));
export const u32 = (...values: ReadonlyArray<number>): Array<number> => bytes(...values.map(value => [value, 4] as const));
export const u24 = (value: number): Array<number> => bytes([value, 3]);

// A cmap table with the given subtables, as [platform, encoding, subtable bytes].
export const cmapTable = (subtables: ReadonlyArray<readonly [number, number, ReadonlyArray<number>]>): Array<number> => {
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
export interface TestSegment {
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  readonly glyphs?: ReadonlyArray<number>;
}

export const format4 = (segments: ReadonlyArray<TestSegment>): Array<number> => {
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

export const format12 = (groups: ReadonlyArray<readonly [number, number, number]>): Array<number> => [
  ...u16(12, 0),
  ...u32(16 + 12 * groups.length, 0, groups.length),
  ...groups.flatMap(([start, end, glyph]) => u32(start, end, glyph)),
];

// Format 14 with one selector record: a default UVS range [start, additional count] and non-default mappings [code point, glyph].
export const format14 = (
  selector: number,
  ranges: ReadonlyArray<readonly [number, number]>,
  mappings: ReadonlyArray<readonly [number, number]>,
): Array<number> => {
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
