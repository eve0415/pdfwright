import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { CffLayout, CffOperator } from './cffTable.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { dictNumber, syntheticCffTable } from '../../testing/syntheticCff.ts';

import { hasUnitsPerEmScale } from './cffFontMatrix.ts';
import { cffSubset } from './cffSubset.ts';
import { checkCffTable, fdIndexOf, objectAt } from './cffTable.ts';

// A CID-keyed font of 2,048 units to the em, so the Top DICT has a FontMatrix, with CIDs apart from glyph indexes and four Font DICTs: FD 1 has an identity FontMatrix, applied after the Top DICT's, and two local subroutines of its own, of which its glyphs reach the first through the global subroutine, FD 2 none, FD 3 an empty Subr INDEX, and the glyphs of FD 2 and FD 3 draw nothing; FD 0 holds only glyph 2, which no fixture below shows.
// The Top DICT adds ItalicAngle −12, UniqueID 7 and Notice (SID 391); each Font DICT adds FontName (SID 391) and PaintType 0; each Private DICT adds StdVW 88 and BlueValues −20 0.
const SOURCE: SyntheticCffOptions = {
  name: 'SubsetTest',
  unitsPerEm: 2048,
  glyphs: [
    { advance: 1000, fd: 2 },
    { advance: 1100, box: [60, 0, 1000, 1500], cid: 900, fd: 1 },
    { advance: 1200, box: [70, 0, 1100, 1600], cid: 17, fd: 0 },
    { advance: 1300, cid: 5, fd: 2 },
    { advance: 1400, box: [90, -200, 1300, 1800], cid: 6, fd: 1 },
    { advance: 1500, cid: 30, fd: 3 },
  ],
  characters: [[0x41, 1]],
  subroutineDepth: 2,
  keying: {
    kind: 'cid',
    fontDicts: [
      { defaultWidthX: 1200 },
      {
        nominalWidthX: 1500,
        fontMatrix: [1, 0, 0, 1, 0, 0],
        localSubrs: [
          [5, 11],
          [139, 139, 5, 11],
        ],
      },
      { defaultWidthX: 1000, localSubrs: 'none' },
      { localSubrs: [] },
    ],
  },
  charsetFormat: 1,
  extraDict: { top: [127, 12, 2, 146, 13, 248, 27, 1], font: [248, 27, 12, 38, 139, 12, 5], private: [227, 11, 119, 139, 6] },
};

const SOURCE_TABLE = syntheticCffTable(SOURCE).bytes;
const SOURCE_LAYOUT = checkCffTable(SOURCE_TABLE, SOURCE.glyphs.length);

const bytesOf = (table: Uint8Array, start: number, end: number): Array<number> => [...table.subarray(start, end)];

const operatorBytes = (table: Uint8Array, operators: ReadonlyMap<number, CffOperator>): Array<readonly [number, Array<number>]> =>
  [...operators].map(([key, operator]) => [key, bytesOf(table, operator.start, operator.end)] as const);

const charstring = (table: Uint8Array, layout: CffLayout, glyph: number): Array<number> => bytesOf(table, ...objectAt(table, layout.charStrings, glyph));

const subroutines = (table: Uint8Array, layout: CffLayout): Array<Array<Array<number>> | undefined> =>
  layout.fontDicts.map(dict => {
    const subrs = dict.privateDict.subrs;
    return subrs === undefined ? undefined : Array.from({ length: subrs.count }, (_, index) => bytesOf(table, ...objectAt(table, subrs, index)));
  });

// The Private DICT operators of the Font DICT a glyph selects, but Subrs, with their bytes.
const privateOf = (table: Uint8Array, layout: CffLayout, glyph: number): Array<readonly [number, Array<number>]> => {
  const dict = layout.fontDicts[fdIndexOf(table, layout, glyph)];
  return dict === undefined ? [] : operatorBytes(table, dict.privateDict.operators).filter(([key]) => key !== 19);
};

// The bytes a DICT's operators cover, from the first operand of the first to the end of the last.
const extentOf = (operators: ReadonlyMap<number, CffOperator> = new Map()): [number, number] => [
  Math.min(...[...operators.values()].map(operator => operator.start)),
  Math.max(...[...operators.values()].map(operator => operator.end)),
];

const operand = (layout: CffLayout, key: number): number => layout.topDict.get(key)?.operands[0] ?? -1;

// The program for these glyphs, read back by the checker.
const written = (glyphs: ReadonlyArray<number>, table = SOURCE_TABLE, layout = SOURCE_LAYOUT) => {
  const subset = cffSubset(table, layout, 'SubsetTest-Regular', Uint16Array.from(glyphs));
  return { subset, layout: checkCffTable(subset.bytes, glyphs.length + 1) };
};

describe('cffSubset', () => {
  it('writes glyph c as the charstring of the glyph CID c shows, a glyph two CIDs show twice, under an identity charset of Adobe-Identity-0', () => {
    // CIDs 1 to 4 show glyphs 4, 1, 4 and 3: out of order, with a repeat, and FD 0 unused.
    const glyphs = [4, 1, 4, 3];
    const { subset, layout } = written(glyphs);
    const { bytes } = subset;
    expect(layout.keying).toBe('cid');
    expect([0, 1, 2, 3, 4].map(gid => charstring(bytes, layout, gid))).toStrictEqual(
      [0, ...glyphs].map(glyph => charstring(SOURCE_TABLE, SOURCE_LAYOUT, glyph)),
    );
    // The Name INDEX after the four-byte header, then ROS Adobe-Identity-0 first in the Top DICT and the String INDEX naming Adobe and Identity right before the Global Subr INDEX.
    expect(bytesOf(bytes, 0, 27)).toStrictEqual([1, 0, 4, 4, 0, 1, 1, 1, 19, ...new TextEncoder().encode('SubsetTest-Regular')]);
    expect([...layout.topDict.keys()].slice(0, 1)).toStrictEqual([1230]);
    expect(layout.topDict.get(1230)?.operands).toStrictEqual([391, 392, 0]);
    expect(bytesOf(bytes, layout.globalSubrs.start - 19, layout.globalSubrs.start)).toStrictEqual([
      0,
      2,
      1,
      1,
      6,
      14,
      ...new TextEncoder().encode('AdobeIdentity'),
    ]);
    // CIDCount covers CIDs 0 to 4, and charset format 2 has one range from CID 1 with 3 glyphs after it.
    expect(operand(layout, 1234)).toBe(5);
    expect(bytesOf(bytes, operand(layout, 15), operand(layout, 15) + 5)).toStrictEqual([2, 0, 1, 0, 3]);
    expect(bytesOf(bytes, layout.globalSubrs.start, layout.globalSubrs.end)).toStrictEqual(
      bytesOf(SOURCE_TABLE, SOURCE_LAYOUT.globalSubrs.start, SOURCE_LAYOUT.globalSubrs.end),
    );
  });

  it('keeps the Font DICTs of the glyphs shown, in source order, with their numeric operators, Private DICTs and the local subroutines their glyphs reach', () => {
    const { subset, layout } = written([4, 1, 4, 3]);
    const { bytes } = subset;
    // .notdef and glyph 3 are in FD 2, glyphs 4 and 1 in FD 1: the written FDs are source FDs 1 and 2.
    expect([0, 1, 2, 3, 4].map(gid => fdIndexOf(bytes, layout, gid))).toStrictEqual([1, 0, 0, 0, 1]);
    const fds = [1, 2].map(fd => SOURCE_LAYOUT.fontDicts[fd]);
    // FontName and Private are left out, the FontMatrix and PaintType kept byte for byte.
    expect(layout.fontDicts.map(dict => operatorBytes(bytes, dict.operators).filter(([key]) => key !== 18))).toStrictEqual(
      fds.map(dict => (dict === undefined ? [] : operatorBytes(SOURCE_TABLE, dict.operators).filter(([key]) => key !== 18 && key !== 1238))),
    );
    // Every Private DICT operator is kept byte for byte, Subrs rewritten.
    expect(layout.fontDicts.map(dict => operatorBytes(bytes, dict.privateDict.operators).filter(([key]) => key !== 19))).toStrictEqual(
      fds.map(dict => (dict === undefined ? [] : operatorBytes(SOURCE_TABLE, dict.privateDict.operators).filter(([key]) => key !== 19))),
    );
    expect(subroutines(bytes, layout)).toStrictEqual([[[5, 11]], undefined]);
    // The Top DICT keeps ItalicAngle, FontMatrix and FontBBox, and drops UniqueID, Notice and the CharstringType the source states.
    const kept = new Set([1202, 1207, 5]);
    expect(operatorBytes(bytes, layout.topDict).filter(([key]) => kept.has(key))).toStrictEqual(
      operatorBytes(SOURCE_TABLE, SOURCE_LAYOUT.topDict).filter(([key]) => kept.has(key)),
    );
    expect([...layout.topDict.keys()].toSorted((left, right) => left - right)).toStrictEqual([5, 15, 17, 1202, 1207, 1230, 1234, 1236, 1237]);
    expect(subset.fontDicts).toStrictEqual([1, 2]);
  });

  it('leaves out Subrs where the source Subr INDEX holds nothing, and writes a Private DICT that two Font DICTs share once', () => {
    // Glyph 5 is in FD 3, whose Subr INDEX is empty.
    const empty = written([5]);
    expect(empty.layout.fontDicts.map(dict => [dict.privateDict.operators.has(19), dict.privateDict.subrs])).toStrictEqual([
      [false, undefined],
      [false, undefined],
    ]);
    // Two Font DICTs with equal Private DICTs, the second patched to name the first one's.
    const twin = syntheticCffTable({
      ...SOURCE,
      keying: { kind: 'cid', fontDicts: [{}, {}] },
      glyphs: SOURCE.glyphs.map((glyph, index) => ({ ...glyph, fd: index % 2 })),
    });
    const table = twin.bytes.slice();
    const [first = 0] = twin.layout.privateDicts[0] ?? [];
    new DataView(table.buffer).setInt32(twin.layout.fontPrivateOffsets[1] ?? 0, first);
    const shared = written([1, 2], table, checkCffTable(table, SOURCE.glyphs.length));
    const [one, other] = shared.layout.fontDicts;
    expect(one?.privateDict).toBe(other?.privateDict);
    // The FDArray, that Private DICT and its one Subr INDEX end the program.
    const privateDict = extentOf(one?.privateDict.operators);
    expect([extentOf(other?.operators)[1], privateDict[1], one?.privateDict.subrs?.end]).toStrictEqual([
      privateDict[0],
      one?.privateDict.subrs?.start,
      shared.subset.bytes.length,
    ]);
  });

  // Adobe Technical Note #5176, 5: the offsets of an INDEX count from 1, so data of n bytes needs offsets that reach n + 1.
  it.each([
    [254, 1],
    [255, 2],
    [65_534, 2],
    [65_535, 3],
  ])('writes a CharStrings INDEX of %i bytes of data with offsets of %i bytes', (length, offSize) => {
    // A .notdef of one byte and a glyph of the rest, both ending in endchar.
    const glyph = [...Array.from<number>({ length: length - 2 }).fill(139), 14];
    const table = syntheticCffTable({
      ...SOURCE,
      keying: { kind: 'name' },
      glyphs: [
        { advance: 500, data: [14] },
        { advance: 500, data: glyph },
      ],
      characters: [],
    }).bytes;
    const { subset, layout } = written([1], table, checkCffTable(table, 2));
    expect([layout.charStrings.offSize, charstring(subset.bytes, layout, 0), charstring(subset.bytes, layout, 1)]).toStrictEqual([offSize, [14], glyph]);
  });

  it('copies every Private DICT operator of Table 23 but Subrs byte for byte, and no other operator', () => {
    // Adobe Technical Note #5176, Table 23: BlueValues, OtherBlues, FamilyBlues, FamilyOtherBlues, BlueScale, BlueShift, BlueFuzz, StdHW, StdVW, StemSnapH, StemSnapV, ForceBold, LanguageGroup, ExpansionFactor and initialRandomSeed, each with operands of its own; the generator writes defaultWidthX and nominalWidthX, and 12 15 is a reserved operator.
    const operators = [[6], [7], [8], [9], [12, 9], [12, 10], [12, 11], [10], [11], [12, 12], [12, 13], [12, 14], [12, 17], [12, 18], [12, 19], [12, 15]];
    const table = syntheticCffTable({
      ...SOURCE,
      keying: { kind: 'name', defaultWidthX: 600, nominalWidthX: 650 },
      extraDict: { private: operators.flatMap((operator, index) => [...dictNumber(20 + index), ...operator]) },
    }).bytes;
    const source = checkCffTable(table, SOURCE.glyphs.length);
    const { subset, layout } = written([1], table, source);
    const copied = privateOf(subset.bytes, layout, 1).toSorted(([left], [right]) => left - right);
    expect(copied.map(([key]) => key)).toStrictEqual([6, 7, 8, 9, 10, 11, 20, 21, 1209, 1210, 1211, 1212, 1213, 1214, 1217, 1218, 1219]);
    expect(copied).toStrictEqual(
      privateOf(table, source, 1)
        .filter(([key]) => key !== 1215)
        .toSorted(([left], [right]) => left - right),
    );
  });

  it('writes .notdef alone when no CID is shown', () => {
    const { subset, layout } = written([]);
    expect([layout.charStrings.count, operand(layout, 1234), subset.bytes[operand(layout, 15)]]).toStrictEqual([1, 1, 0]);
    expect(charstring(subset.bytes, layout, 0)).toStrictEqual(charstring(SOURCE_TABLE, SOURCE_LAYOUT, 0));
  });

  it.each([107, 108, 1131, 1132])('writes CIDCount %i, at and past the bounds of the one- and two-byte DICT integers', count => {
    const { layout } = written(Array.from({ length: count - 1 }, (_, index) => (index % 5) + 1));
    expect(operand(layout, 1234)).toBe(count);
  });

  it('covers one CID with a format 2 charset range of no glyphs after the first', () => {
    const { subset, layout } = written([4]);
    expect(bytesOf(subset.bytes, operand(layout, 15), operand(layout, 15) + 5)).toStrictEqual([2, 0, 1, 0, 0]);
  });

  it('writes a local Subr INDEX that two Private DICTs name once', () => {
    // Two Font DICTs with Private DICTs of their own, the first patched so that its Subrs names the second's Subr INDEX.
    const twin = syntheticCffTable({
      ...SOURCE,
      keying: { kind: 'cid', fontDicts: [{}, {}] },
      glyphs: SOURCE.glyphs.map((glyph, index) => ({ ...glyph, fd: index % 2 })),
    });
    const table = twin.bytes.slice();
    const [first = 0] = twin.layout.privateDicts[0] ?? [];
    new DataView(table.buffer).setInt32(twin.layout.subrsOffsets[0] ?? 0, (twin.layout.localSubrs[1] ?? 0) - first);
    const shared = written([1, 2], table, checkCffTable(table, SOURCE.glyphs.length));
    const [one, other] = shared.layout.fontDicts;
    expect(one?.privateDict).not.toBe(other?.privateDict);
    expect(one?.privateDict.subrs?.start).toBe(other?.privateDict.subrs?.start);
    // The second Private DICT, then the one Subr INDEX, end the program.
    expect([extentOf(other?.privateDict.operators)[1], other?.privateDict.subrs?.end]).toStrictEqual([
      other?.privateDict.subrs?.start,
      shared.subset.bytes.length,
    ]);
  });

  it('writes a name-keyed font as CID-keyed, its Private DICT under the one Font DICT and its font operators, FontMatrix included, in the Top DICT only', () => {
    // At 2,048 units to the em the generator writes a Top DICT FontMatrix of 1 / 2,048, which would apply twice if the Font DICT held it as well.
    const options: SyntheticCffOptions = { ...SOURCE, keying: { kind: 'name' }, extraDict: { top: [127, 12, 2], private: [227, 11] }, charsetFormat: 0 };
    const table = syntheticCffTable(options).bytes;
    const source = checkCffTable(table, SOURCE.glyphs.length);
    const { subset, layout } = written([4, 1], table, source);
    expect([source.keying, layout.keying]).toStrictEqual(['name', 'cid']);
    expect(layout.fontDicts.map(dict => [...dict.operators.keys()])).toStrictEqual([[18]]);
    expect(operatorBytes(subset.bytes, layout.topDict).filter(([key]) => key === 1207 || key === 1202)).toStrictEqual(
      operatorBytes(table, source.topDict).filter(([key]) => key === 1207 || key === 1202),
    );
    expect([hasUnitsPerEmScale(layout, 2048), hasUnitsPerEmScale(layout, 1000)]).toStrictEqual([true, false]);
    expect([0, 1, 2].map(gid => privateOf(subset.bytes, layout, gid))).toStrictEqual([0, 4, 1].map(glyph => privateOf(table, source, glyph)));
    expect([0, 1, 2].map(gid => charstring(subset.bytes, layout, gid))).toStrictEqual([0, 4, 1].map(glyph => charstring(table, source, glyph)));
    expect(subset.fontDicts).toStrictEqual([0]);
  });

  describe('properties', () => {
    it('writes a program the checker reads, whose every glyph is the charstring and Font DICT of the glyph its CID shows', async () => {
      await fc.assert(
        fc.property(fc.array(fc.integer({ min: 0, max: SOURCE.glyphs.length - 1 }), { maxLength: 30 }), glyphs => {
          const { subset, layout } = written(glyphs);
          const shown = [0, ...glyphs];
          expect(shown.map((_, gid) => charstring(subset.bytes, layout, gid))).toStrictEqual(
            shown.map(glyph => charstring(SOURCE_TABLE, SOURCE_LAYOUT, glyph)),
          );
          expect(shown.map((_, gid) => privateOf(subset.bytes, layout, gid))).toStrictEqual(shown.map(glyph => privateOf(SOURCE_TABLE, SOURCE_LAYOUT, glyph)));
        }),
      );
    });
  });
});
