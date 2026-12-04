import { describe, expect, it } from 'vitest';

import { syntheticCff, syntheticCffTable } from './syntheticCff.ts';

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const checksum = (bytes: Uint8Array): number => {
  let sum = 0;
  for (let at = 0; at < bytes.length; at += 4) {
    sum += (bytes[at] ?? 0) * 0x01_00_00_00 + (bytes[at + 1] ?? 0) * 0x01_00_00 + (bytes[at + 2] ?? 0) * 0x01_00 + (bytes[at + 3] ?? 0);
  }
  return sum >>> 0;
};

const readTables = (font: Uint8Array): ReadonlyMap<string, Uint8Array> => {
  const view = viewOf(font);
  const count = view.getUint16(4);
  const tables = new Map<string, Uint8Array>();
  const mismatches: Array<string> = [];
  let end = 12 + count * 16;
  for (let at = 12; at < 12 + count * 16; at += 16) {
    const tag = textOf(font.subarray(at, at + 4));
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    const data = font.slice(offset, offset + length);
    tables.set(tag, data);
    const unadjusted = data.slice();
    if (tag === 'head') {
      unadjusted.fill(0, 8, 12);
    }
    if (offset !== end || checksum(unadjusted) !== view.getUint32(at + 4)) {
      mismatches.push(tag);
    }
    end += Math.ceil(length / 4) * 4;
  }
  expect({ flavor: textOf(font.subarray(0, 4)), count, end, sum: checksum(font), mismatches }).toStrictEqual({
    flavor: 'OTTO',
    count: tables.size,
    end: font.length,
    sum: 0xb1_b0_af_ba,
    mismatches: [],
  });
  expect([...tables.keys()]).toStrictEqual([...tables.keys()].sort());
  return tables;
};

const need = <K, V>(map: ReadonlyMap<K, V>, key: K): V => {
  const value = map.get(key);
  if (value === undefined) {
    throw new Error(`Missing ${String(key)}`);
  }
  return value;
};

interface CffIndex {
  readonly objects: Array<Uint8Array>;
  readonly end: number;
}

const readIndex = (cff: Uint8Array, start: number): CffIndex => {
  const count = viewOf(cff).getUint16(start);
  if (count === 0) {
    return { objects: [], end: start + 2 };
  }
  const width = viewOf(cff).getUint8(start + 2);
  const base = start + 3 + (count + 1) * width - 1;
  const offset = (i: number): number => {
    const at = start + 3 + i * width;
    return cff.subarray(at, at + width).reduce((value, byte) => value * 256 + byte, 0);
  };
  return {
    objects: Array.from({ length: count }, (_, i) => cff.slice(base + offset(i), base + offset(i + 1))),
    end: base + offset(count),
  };
};

const readDict = (bytes: Uint8Array): ReadonlyMap<number, Array<number>> => {
  const view = viewOf(bytes);
  const dict = new Map<number, Array<number>>();
  let operands: Array<number> = [];
  for (let at = 0; at < bytes.length;) {
    const byte = view.getUint8(at++);
    if (byte === 28) {
      operands.push(view.getInt16(at));
      at += 2;
    } else if (byte === 29) {
      operands.push(view.getInt32(at));
      at += 4;
    } else if (byte === 30) {
      const digits: Array<string> = [];
      let finished = false;
      while (!finished) {
        const pair = view.getUint8(at++);
        for (const nibble of [pair >> 4, pair & 15]) {
          if (nibble === 15) {
            finished = true;
            break;
          }
          const digit = '0123456789.E'[nibble];
          digits.push(digit ?? (nibble === 12 ? 'E-' : '-'));
        }
      }
      operands.push(Number(digits.join('')));
    } else if (byte >= 32 && byte <= 246) {
      operands.push(byte - 139);
    } else if (byte >= 247 && byte <= 254) {
      const group = (byte - 247) % 4;
      operands.push((byte < 251 ? 1 : -1) * (group * 256 + view.getUint8(at++) + 108));
    } else {
      dict.set(byte === 12 ? 1200 + view.getUint8(at++) : byte, operands);
      operands = [];
    }
  }
  expect(operands).toStrictEqual([]);
  return dict;
};

const unpack = (tables: ReadonlyMap<string, Uint8Array>) => {
  const cff = need(tables, 'CFF ');
  const name = readIndex(cff, viewOf(cff).getUint8(2));
  const top = readIndex(cff, name.end);
  const strings = readIndex(cff, top.end);
  const globals = readIndex(cff, strings.end);
  const dict = readDict(top.objects[0] ?? new Uint8Array());
  return { cff, name: name.objects.map(textOf), strings: strings.objects.map(textOf), globals: globals.objects, dict };
};

const readPrivate = (cff: Uint8Array, dict: ReadonlyMap<number, Array<number>>) => {
  const [size = 0, offset = 0] = need(dict, 18);
  const values = readDict(cff.subarray(offset, offset + size));
  const subrs = values.get(19)?.[0];
  return { values: [...values], locals: subrs === undefined ? [] : readIndex(cff, offset + subrs).objects.map(bytes => [...bytes]) };
};

const fixture = {
  name: 'FixtureCFF',
  glyphs: [{ advance: 500 }, { advance: 500, box: [12, -5, 212, 95], sid: 34 }, { advance: 640, box: [-30, 7, 15, 50], sid: 35 }, { advance: 400, sid: 40 }],
  characters: [
    [90, 2],
    [65, 1],
    [0x01_f6_00, 3],
  ],
} as const;

describe('syntheticCff', () => {
  it.each([
    { format: 0, bytes: [0, 0, 34, 0, 35, 0, 40] },
    { format: 1, bytes: [1, 0, 34, 1, 0, 40, 0] },
    { format: 2, bytes: [2, 0, 34, 0, 1, 0, 40, 0, 0] },
  ] as const)('writes a name-keyed font with charset format $format', ({ format, bytes }) => {
    const options = { ...fixture, charsetFormat: format, keying: { kind: 'name', defaultWidthX: 500, nominalWidthX: 520, encoding: [101, 79] } } as const;
    const font = syntheticCff(options);
    const tables = readTables(font);
    const { cff, name, strings, dict, globals } = unpack(tables);
    const charset = need(dict, 15)[0] ?? 0;
    const encoding = need(dict, 16)[0] ?? 0;
    const charstrings = need(dict, 17)[0] ?? 0;
    expect({
      header: [...cff.subarray(0, 4)],
      name,
      strings,
      globals,
      ops: [...dict.keys()],
      type: need(dict, 1206),
      box: need(dict, 5),
      charset: [...cff.subarray(charset, charset + bytes.length)],
      encoding: [...cff.subarray(encoding, encoding + 4)],
      private: readPrivate(cff, dict),
      glyphs: readIndex(cff, charstrings).objects.map(data => [...data]),
      tags: [...tables.keys()],
      maxp: [...need(tables, 'maxp')],
      hmtx: [...need(tables, 'hmtx')],
    }).toStrictEqual({
      header: [1, 0, 4, 4],
      name: ['FixtureCFF'],
      strings: [],
      globals: [],
      ops: [1206, 5, 15, 17, 16, 18],
      type: [2],
      box: [-30, -5, 212, 95],
      charset: bytes,
      encoding: [0, 2, 101, 79],
      private: {
        values: [
          [20, [500]],
          [21, [520]],
        ],
        locals: [],
      },
      glyphs: [
        [14],
        [151, 134, 21, 247, 92, 139, 139, 239, 251, 92, 139, 139, 39, 5, 14],
        [247, 12, 109, 146, 21, 184, 139, 139, 182, 94, 139, 139, 96, 5, 14],
        [251, 12, 14],
      ],
      tags: ['CFF ', 'OS/2', 'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post'],
      maxp: [0, 0, 80, 0, 0, 4],
      hmtx: [1, 244, 0, 0, 1, 244, 0, 12, 2, 128, 255, 226, 1, 144, 0, 0],
    });
    expect(syntheticCff(options)).toStrictEqual(font);
  });

  it.each([
    { format: 0, bytes: [0, 0, 1, 1, 2] },
    { format: 3, bytes: [3, 0, 3, 0, 0, 0, 0, 1, 1, 0, 3, 2, 0, 4] },
  ] as const)('writes a CID-keyed font with FDSelect format $format', ({ format, bytes }) => {
    const tables = readTables(
      syntheticCff({
        ...fixture,
        glyphs: [
          { advance: 500 },
          { advance: 610, box: [12, -5, 212, 95], cid: 90, fd: 1, vertical: { advance: 1200, topSideBearing: 19 } },
          { advance: 450, cid: 91, fd: 1 },
          { advance: 400, cid: 23, fd: 2, vertical: { advance: 999, topSideBearing: -3 } },
        ],
        charsetFormat: 2,
        keying: {
          kind: 'cid',
          fdSelect: format,
          ros: ['Fixture', 'Print', 3],
          fontDicts: [{ defaultWidthX: 500 }, { defaultWidthX: 610, nominalWidthX: 500, fontMatrix: [0.015625, 0, 0, 0.015625, 0, 0] }, {}],
        },
        subroutineDepth: 3,
        vertical: {
          defaultOriginY: 880,
          origins: [
            [3, 755],
            [1, 900],
          ],
        },
      }),
    );
    const { cff, strings, dict, globals } = unpack(tables);
    const charset = need(dict, 15)[0] ?? 0;
    const charstrings = need(dict, 17)[0] ?? 0;
    const fdArray = need(dict, 1236)[0] ?? 0;
    const fdSelect = need(dict, 1237)[0] ?? 0;
    const fds = readIndex(cff, fdArray).objects.map(readDict);
    expect({
      strings,
      ros: [...dict][0],
      cidCount: need(dict, 1234),
      encoding: dict.get(16),
      charset: [...cff.subarray(charset, charset + 9)],
      fdSelect: [...cff.subarray(fdSelect, fdSelect + bytes.length)],
      matrices: fds.map(fd => fd.get(1207)),
      private: fds.map(fd => readPrivate(cff, fd)),
      globals: globals.map(data => [...data]),
      glyphs: readIndex(cff, charstrings).objects.map(data => [...data]),
      vhea: [...need(tables, 'vhea')],
      vmtx: [...need(tables, 'vmtx')],
      vorg: [...need(tables, 'VORG')],
    }).toStrictEqual({
      strings: ['Fixture', 'Print'],
      ros: [1230, [391, 392, 3]],
      cidCount: [92],
      encoding: undefined,
      charset: [2, 0, 90, 0, 1, 0, 23, 0, 0],
      fdSelect: bytes,
      matrices: [undefined, [0.015625, 0, 0, 0.015625, 0, 0], undefined],
      private: [
        {
          values: [
            [20, [500]],
            [21, [0]],
            [19, [11]],
          ],
          locals: [[5, 11]],
        },
        {
          values: [
            [20, [610]],
            [21, [500]],
            [19, [12]],
          ],
          locals: [[5, 11]],
        },
        {
          values: [
            [20, [0]],
            [21, [0]],
            [19, [10]],
          ],
          locals: [[5, 11]],
        },
      ],
      globals: [
        [33, 29, 11],
        [32, 10, 11],
      ],
      glyphs: [[14], [151, 134, 21, 247, 92, 139, 139, 239, 251, 92, 139, 139, 39, 32, 29, 14], [89, 14], [248, 36, 14]],
      vhea: [0, 1, 16, 0, 1, 244, 254, 12, 0, 0, 4, 176, 0, 19, 4, 57, 0, 119, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4],
      vmtx: [3, 232, 0, 0, 4, 176, 0, 19, 3, 232, 0, 0, 3, 231, 255, 253],
      vorg: [0, 1, 0, 0, 3, 112, 0, 2, 0, 1, 3, 132, 0, 3, 2, 243],
    });
  });

  it.each([
    { format: 1, bytes: [1, 1, 135, 255, 2, 135, 1] },
    { format: 2, bytes: [2, 1, 135, 1, 1] },
  ] as const)('writes a 258-glyph run in charset format $format', ({ format, bytes }) => {
    const glyphs = Array.from({ length: 259 }, () => ({ advance: 0 }));
    const { cff, strings, dict } = unpack(readTables(syntheticCff({ ...fixture, characters: [], glyphs, charsetFormat: format })));
    const start = need(dict, 15)[0] ?? 0;
    expect([...cff.subarray(start, start + bytes.length)]).toStrictEqual(bytes);
    expect(strings).toStrictEqual(glyphs.slice(1).map((_, index) => `glyph${String(index + 1)}`));
  });

  it('preserves supplied Type 2 programs and writes the full ten-call subroutine chain', () => {
    // A mask follows one stem, and the deprecated endchar form uses StandardEncoding for A and acute.
    const hint = [149, 159, 1, 19, 128, 139, 139, 21, 149, 139, 5, 14];
    const seac = [149, 159, 204, 247, 86, 14];
    const { cff, dict, globals } = unpack(
      readTables(
        syntheticCff({
          ...fixture,
          subroutineDepth: 10,
          glyphs: [{ advance: 0 }, { advance: 0, sid: 34, data: hint }, { advance: 0, sid: 125, data: hint }, { advance: 0, sid: 171, data: seac }],
        }),
      ),
    );
    expect(globals.map(data => [...data])).toStrictEqual([
      [33, 29, 11],
      [34, 29, 11],
      [35, 29, 11],
      [36, 29, 11],
      [37, 29, 11],
      [38, 29, 11],
      [39, 29, 11],
      [40, 29, 11],
      [32, 10, 11],
    ]);
    expect(readPrivate(cff, dict).locals).toStrictEqual([[5, 11]]);
    expect(readIndex(cff, need(dict, 17)[0] ?? 0).objects.map(data => [...data])).toStrictEqual([[14], hint, hint, seac]);
  });

  it.each([
    ['two global subroutines', [[11], [139, 6, 11]]],
    ['an empty Global Subr INDEX', []],
  ])('writes %s supplied in place of the generated chain', (_, globalSubrs) => {
    expect(unpack(readTables(syntheticCff({ ...fixture, subroutineDepth: 3, globalSubrs }))).globals.map(data => [...data])).toStrictEqual(globalSubrs);
  });

  it.each([
    { malformed: 'decreasing-index-offsets', header: [0, 4, 1, 1, 0, 17, 32, 35] },
    { malformed: 'index-offsize-zero', header: [0, 4, 0, 1, 2, 17, 32, 35] },
    { malformed: 'index-offsize-five', header: [0, 4, 5, 1, 2, 17, 32, 35] },
  ] as const)('writes the malformed CharStrings INDEX $malformed', ({ malformed, header }) => {
    const { cff, dict } = unpack(readTables(syntheticCff({ ...fixture, keying: { kind: 'name', defaultWidthX: 500, nominalWidthX: 520 }, malformed })));
    const start = need(dict, 17)[0] ?? 0;
    expect([...cff.subarray(start, start + header.length)]).toStrictEqual(header);
  });

  it('writes a DICT operator without its required operands', () => {
    const { dict } = unpack(readTables(syntheticCff({ ...fixture, malformed: 'dict-operand-underflow' })));
    expect(need(dict, 5)).toStrictEqual([]);
  });

  it.each([
    { format: 0, bytes: [0, 0, 0, 0, 2] },
    { format: 3, bytes: [3, 0, 2, 0, 0, 0, 0, 3, 2, 0, 4] },
  ] as const)('writes a missing FD in FDSelect format $format', ({ format, bytes }) => {
    const { cff, dict } = unpack(
      readTables(
        syntheticCff({
          ...fixture,
          keying: { kind: 'cid', fdSelect: format, fontDicts: [{}, {}] },
          malformed: 'missing-fd',
        }),
      ),
    );
    const start = need(dict, 1237)[0] ?? 0;
    expect([...cff.subarray(start, start + bytes.length)]).toStrictEqual(bytes);
    expect(readIndex(cff, need(dict, 1236)[0] ?? 0).objects.map(fd => readPrivate(cff, readDict(fd)))).toStrictEqual([
      {
        values: [
          [20, [0]],
          [21, [0]],
        ],
        locals: [],
      },
      {
        values: [
          [20, [0]],
          [21, [0]],
        ],
        locals: [],
      },
    ]);
  });

  it('writes a charstring that runs out of bytes before endchar', () => {
    const { cff, dict } = unpack(
      readTables(
        syntheticCff({
          ...fixture,
          glyphs: [{ advance: 0 }, { advance: 0, box: [0, 0, 1, 2] }],
          characters: [[65, 1]],
          malformed: 'unterminated-charstring',
        }),
      ),
    );
    expect(readIndex(cff, need(dict, 17)[0] ?? 0).objects.map(data => [...data])).toStrictEqual([
      [14],
      [139, 139, 21, 140, 139, 139, 141, 138, 139, 139, 137, 5],
    ]);
  });

  it('reports where each structure starts and where each offset value is written', () => {
    const options = {
      ...fixture,
      glyphs: [{ advance: 500 }, { advance: 610, cid: 90, fd: 1 }, { advance: 450, cid: 91, fd: 0 }],
      characters: [[65, 1]],
      keying: { kind: 'cid', fdSelect: 0, fontDicts: [{ defaultWidthX: 500 }, { defaultWidthX: 1610, nominalWidthX: 500 }] },
      subroutineDepth: 2,
    } as const;
    const { bytes, layout } = syntheticCffTable(options);
    const { cff, dict } = unpack(readTables(syntheticCff(options)));
    expect(bytes).toStrictEqual(cff);
    const top = readIndex(cff, readIndex(cff, 4).end);
    const [topStart, topEnd] = [top.end - (top.objects[0]?.length ?? 0), top.end];
    const fdArray = need(dict, 1236)[0] ?? 0;
    const fonts = readIndex(cff, fdArray);
    // The two Font DICTs are the last bytes of the FDArray INDEX.
    const [first = 0, second = 0] = fonts.objects.map(object => object.length);
    const fontsStart = fonts.end - first - second;
    const privates = fonts.objects.map(object => need(readDict(object), 18));
    const value = (at: number): number => viewOf(cff).getInt32(at);
    expect({
      topDict: layout.topDict,
      charset: layout.charset,
      charStrings: layout.charStrings,
      auxiliary: layout.auxiliary,
      fdArray: layout.fdArray,
      fontDicts: layout.fontDicts,
      privateDicts: layout.privateDicts,
      localSubrs: layout.localSubrs,
      topOffsets: [...layout.topOffsets].map(([key, at]) => [key, value(at)]),
      fontPrivateOffsets: layout.fontPrivateOffsets.map(value),
      subrsOffsets: layout.subrsOffsets.map(value),
    }).toStrictEqual({
      topDict: [topStart, topEnd],
      charset: need(dict, 15)[0],
      charStrings: need(dict, 17)[0],
      auxiliary: need(dict, 1237)[0],
      fdArray,
      fontDicts: [
        [fontsStart, fontsStart + first],
        [fontsStart + first, fonts.end],
      ],
      privateDicts: privates.map(([size = 0, offset = 0]) => [offset, offset + size]),
      localSubrs: privates.map(([size = 0, offset = 0]) => offset + size),
      topOffsets: [
        [15, need(dict, 15)[0]],
        [17, need(dict, 17)[0]],
        [1236, fdArray],
        [1237, need(dict, 1237)[0]],
      ],
      fontPrivateOffsets: privates.map(([, offset]) => offset),
      subrsOffsets: privates.map(([size = 0, offset = 0]) => readDict(cff.subarray(offset, offset + size)).get(19)?.[0]),
    });
    // The two Private DICTs differ in length, so a layout that assumed equal lengths would place the second one wrongly.
    expect(new Set(privates.map(([size]) => size)).size).toBe(2);
  });

  it('pads a larger hdrSize and writes every INDEX with at least the OffSize asked for', () => {
    const { bytes } = syntheticCffTable({ ...fixture, headerSize: 6, offSize: 3, subroutineDepth: 2 });
    const name = readIndex(bytes, 6);
    const top = readIndex(bytes, name.end);
    const strings = readIndex(bytes, top.end);
    const globals = readIndex(bytes, strings.end);
    const dict = readDict(top.objects[0] ?? new Uint8Array());
    const charStrings = need(dict, 17)[0] ?? 0;
    const [size = 0, offset = 0] = need(dict, 18);
    expect({
      header: [...bytes.subarray(0, 6)],
      names: name.objects.map(textOf),
      // The fixture's glyphs name standard strings, so the String INDEX is empty and has no OffSize.
      offSizes: [6, name.end, strings.end, charStrings, offset + size].map(at => bytes[at + 2]),
      strings: strings.objects.length,
      globals: globals.objects.length,
      charStrings: readIndex(bytes, charStrings).objects.length,
    }).toStrictEqual({ header: [1, 0, 6, 4, 0, 0], names: ['FixtureCFF'], offSizes: [3, 3, 3, 3, 3], strings: 0, globals: 1, charStrings: 4 });
  });

  it('leaves out the operators named and appends DICT bytes', () => {
    const extraDict = { top: [139, 14], font: [140, 12, 8], private: [150, 10] } as const;
    const name = unpack(readTables(syntheticCff({ ...fixture, omitOperators: [17, 1206], extraDict })));
    expect([[...name.dict.keys()], name.dict.get(14), readPrivate(name.cff, name.dict).values]).toStrictEqual([
      [5, 15, 16, 18, 14],
      [0],
      [
        [20, [0]],
        [21, [0]],
        [10, [11]],
      ],
    ]);
    const cid = unpack(
      readTables(
        syntheticCff({
          ...fixture,
          glyphs: [{ advance: 0 }, { advance: 0 }],
          characters: [[65, 1]],
          keying: { kind: 'cid', fontDicts: [{}] },
          omitOperators: [1237, 18],
          extraDict,
        }),
      ),
    );
    const fonts = readIndex(cid.cff, need(cid.dict, 1236)[0] ?? 0).objects.map(object => [...readDict(object)]);
    expect([[...cid.dict.keys()], fonts]).toStrictEqual([[1230, 1206, 5, 15, 17, 1234, 1236, 14], [[[1208, [1]]]]]);
  });

  it.each([
    { malformed: 'two-names', counts: [2, 1] },
    { malformed: 'two-top-dicts', counts: [1, 2] },
  ] as const)('writes the malformed $malformed', ({ malformed, counts }) => {
    const { bytes, layout } = syntheticCffTable({ ...fixture, malformed });
    const name = readIndex(bytes, 4);
    const top = readIndex(bytes, name.end);
    const dict = readDict(top.objects.at(-1) ?? new Uint8Array());
    expect([
      name.objects.length,
      top.objects.length,
      need(dict, 17)[0],
      top.objects.every(object => textOf(object) === textOf(top.objects[0] ?? new Uint8Array())),
    ]).toStrictEqual([...counts, layout.charStrings, true]);
  });

  it('writes an FDArray of more Font DICTs than FDSelect can name', () => {
    const { bytes, layout } = syntheticCffTable({
      ...fixture,
      glyphs: [{ advance: 0 }],
      characters: [],
      keying: { kind: 'cid', fontDicts: Array.from({ length: 257 }, () => ({})) },
    });
    expect(readIndex(bytes, layout.fdArray ?? 0).objects.length).toBe(257);
    expect(() =>
      syntheticCffTable({
        ...fixture,
        glyphs: [{ advance: 0 }],
        characters: [],
        keying: { kind: 'cid', fontDicts: Array.from({ length: 65_536 }, () => ({})) },
      }),
    ).toThrow(RangeError);
  });
});
