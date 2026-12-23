import type { SubroutinePlan } from './cffSubroutines.ts';
import type { CffLayout } from './cffTable.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { syntheticCffTable } from '../../testing/syntheticCff.ts';

import { planSubroutines, reachableCharstringBytes, subsetStepBudget, wholePlan } from './cffSubroutines.ts';
import { cffSubset } from './cffSubset.ts';
import { checkCffTable, objectAt } from './cffTable.ts';
import { walkGlyph } from './charstring.ts';

// Adobe Technical Note #5177, 3.2: an integer in its shortest form.
const integer = (value: number): Array<number> => {
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  if (value >= 108 && value <= 1131) {
    return [247 + ((value - 108) >> 8), (value - 108) & 0xff];
  }
  if (value >= -1131 && value <= -108) {
    return [251 + ((-value - 108) >> 8), (-value - 108) & 0xff];
  }
  return [28, (value >> 8) & 0xff, value & 0xff];
};

const RMOVETO = 21;
const HLINETO = 6;
const CALLSUBR = 10;
const CALLGSUBR = 29;
const RETURN = 11;
const ENDCHAR = 14;
const HSTEMHM = 18;
const HINTMASK = 19;

// A subroutine that draws a horizontal line of `length` and returns, so the line drawn names the subroutine called.
const line = (length: number): Array<number> => [...integer(length), HLINETO, RETURN];

interface Font {
  readonly table: Uint8Array;
  readonly layout: CffLayout;
}

interface Glyph {
  readonly data: ReadonlyArray<number>;
  readonly fd?: 0 | 1;
}

// A CID-keyed font of these glyphs after a .notdef that is endchar alone unless given, with these global subroutines and two Font DICTs with these local ones.
const fontOf = (
  glyphs: ReadonlyArray<Glyph>,
  globals: ReadonlyArray<ReadonlyArray<number>>,
  locals: readonly [ReadonlyArray<ReadonlyArray<number>>, ReadonlyArray<ReadonlyArray<number>>] = [[], []],
  notdef: ReadonlyArray<number> = [ENDCHAR],
): Font => {
  const table = syntheticCffTable({
    name: 'Prune',
    characters: [],
    glyphs: [{ advance: 0, data: notdef }, ...glyphs.map(glyph => ({ advance: 0, data: glyph.data, fd: glyph.fd ?? 0 }))],
    keying: { kind: 'cid', fontDicts: locals.map(localSubrs => ({ localSubrs: localSubrs.length === 0 ? ('none' as const) : localSubrs })) },
    globalSubrs: globals,
  }).bytes;
  return { table, layout: checkCffTable(table, glyphs.length + 1) };
};

// What walkGlyph reports for a glyph: its width, path, stems and hint mask bytes.
const walkOf = (table: Uint8Array, layout: CffLayout, glyph: number) => {
  const events: Array<string> = [];
  const { width } = walkGlyph(table, layout, glyph, {
    moveTo: (x, y) => events.push(`M ${String(x)} ${String(y)}`),
    lineTo: (x, y) => events.push(`L ${String(x)} ${String(y)}`),
    curveTo: (...points) => events.push(`C ${points.join(' ')}`),
    stem: (direction, from, to) => events.push(`${direction} ${String(from)} ${String(to)}`),
    mask: (operator, _, __, bytes) => events.push(`${operator} ${[...bytes].join(' ')}`),
  });
  return { width, events };
};

// The subset of glyphs, read back, and whether each subset glyph walks as its source glyph does.
const subsetOf = ({ table, layout }: Font, glyphs: ReadonlyArray<number>) => {
  const subset = cffSubset(table, layout, 'Prune', Uint16Array.from(glyphs));
  const read = checkCffTable(subset.bytes, glyphs.length + 1);
  return {
    subset,
    layout: read,
    walks: [0, ...glyphs].map((glyph, gid) => [walkOf(subset.bytes, read, gid), walkOf(table, layout, glyph)] as const),
  };
};

const charstrings = (table: Uint8Array, index: CffLayout['globalSubrs']): Array<Array<number>> =>
  Array.from({ length: index.count }, (_, object) => [...table.subarray(...objectAt(table, index, object))]);

const start = [139, 139, RMOVETO];

// Adobe Technical Note #5177, 3.2: an integer written in the 16.16 fixed form, 255 and four bytes.
const fixedNumber = (value: number): Array<number> => {
  const bits = (value * 65_536) >>> 0;
  return [255, bits >>> 24, (bits >>> 16) & 0xff, (bits >>> 8) & 0xff, bits & 0xff];
};

// `count` horizontal stems of zero width at 0.
const stems = (count: number): Array<number> => [...Array.from({ length: 2 * count }, () => 139), HSTEMHM];

// A glyph that calls each of these subroutines in turn, by its index minus `bias`.
const callsOf = (indices: ReadonlyArray<number>, bias: number): Array<number> => [
  ...start,
  ...indices.flatMap(index => [...integer(index - bias), CALLGSUBR]),
  ENDCHAR,
];

// 1,400 global subroutines; the charstring calls 160 to 1,399 once each, so 1,240 are kept, numbered from 0 under the bias of 1,131, and global 1,131 `repeats` more times. Global 1,131 is called with 0 under the source's bias of 1,131, one byte, and with 971 − 1,131 = −160 in the subset, two, so each repeat lengthens the charstring by one byte; the calls of the others take as many bytes before as after. Bytes after endchar pad the charstring to `length`.
const bars = Array.from({ length: 1400 }, (_, index) => line(index + 1));
const lengthenedData = (repeats: number, length: number): Array<number> => {
  const calls = [...Array.from({ length: 1240 }, (_, index) => index + 160), ...Array.from({ length: repeats }, () => 1131)].flatMap(index => [
    ...integer(index - 1131),
    CALLGSUBR,
  ]);
  const data = [...start, ...calls, ENDCHAR];
  return [...data, ...Array.from({ length: length - data.length }, () => 139)];
};

// Fonts with such a charstring as glyph 1 and as .notdef.
const lengthened = (repeats: number, length: number): Font => fontOf([{ data: lengthenedData(repeats, length) }], bars);
const notdefLengthened = (length: number): Font => fontOf([{ data: [ENDCHAR] }], bars, [[], []], lengthenedData(10, length));

// `count` dotsections, each two bytes and one step.
const dots = (count: number): Array<number> => Array.from({ length: count }, () => [12, 0]).flat();

// 142 glyphs of `0 0 rmoveto −107 callgsubr endchar`, 6 bytes each, that call global 0 of `dotsections` dotsections and return, after a .notdef of `notdefDotsections` dotsections and endchar; global 1, a return no glyph reaches, is the one subroutine a pruned program leaves out. Each glyph takes 7 steps and global 0 one per dotsection, so the walks take 142 × (dotsections + 7) + notdefDotsections + 1 steps of a budget of 4,096 + 64 × (142 × 6 + 2 × notdefDotsections + 1 + 2 × dotsections + 2).
const budgeted = (dotsections: number, notdefDotsections: number) => {
  const font = fontOf(
    Array.from({ length: 142 }, () => ({ data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR] })),
    [[...dots(dotsections), RETURN], [RETURN]],
    [[], []],
    [...dots(notdefDotsections), ENDCHAR],
  );
  return { font, glyphs: Array.from({ length: 142 }, (_, index) => index + 1) };
};

describe('planSubroutines', () => {
  it('keeps the subroutines the glyphs reach, numbered in source order, and rewrites every call for the new number and bias', () => {
    // The glyph calls global 3 and local 2; global 3 calls global 1, and local 2 calls global 3 again. Globals 0 and 2 and locals 0 and 1 are never reached.
    const font = fontOf(
      [{ data: [...start, ...integer(3 - 107), CALLGSUBR, ...integer(2 - 107), CALLSUBR, ENDCHAR] }],
      [line(1), line(2), line(3), [...integer(1 - 107), CALLGSUBR, ...line(4)]],
      [[line(10), line(20), [...integer(3 - 107), CALLGSUBR, ...line(30)]], []],
    );
    const plan = planSubroutines(font.table, font.layout, [1]);
    const local = font.layout.fontDicts[0]?.privateDict.subrs;
    expect(local).toBeDefined();
    expect([plan.renumbered, plan.globals, [...plan.locals.values()]]).toStrictEqual([true, [1, 3], [[2]]]);
    // Globals 1 and 3 become 0 and 1, and local 2 becomes 0, each called with its new number minus 107.
    expect([...plan.charstring({ kind: 'glyph', index: 1 })]).toStrictEqual([...start, ...integer(-106), CALLGSUBR, ...integer(-107), CALLSUBR, ENDCHAR]);
    expect([...plan.charstring({ kind: 'global', index: 3 })]).toStrictEqual([...integer(-107), CALLGSUBR, ...line(4)]);
    expect(local && [...plan.charstring({ kind: 'local', subrs: local, index: 2 })]).toStrictEqual([...integer(-106), CALLGSUBR, ...line(30)]);
    const { subset, layout, walks } = subsetOf(font, [1]);
    expect(charstrings(subset.bytes, layout.globalSubrs)).toStrictEqual([line(2), [...integer(-107), CALLGSUBR, ...line(4)]]);
    expect(walks.map(([written]) => written)).toStrictEqual(walks.map(([, source]) => source));
    expect(walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 2 0', 'L 6 0', 'L 8 0', 'L 12 0', 'L 42 0']);
  });

  it('calls subroutine 1,239 of 1,240 with a two-byte number under the bias of 1,131, and its only kept subroutine with −107', () => {
    const globals = Array.from({ length: 1240 }, (_, index) => line(index + 1));
    const font = fontOf([{ data: [...start, ...integer(1239 - 1131), CALLGSUBR, ENDCHAR] }], globals);
    expect(integer(1239 - 1131)).toHaveLength(2);
    const plan = planSubroutines(font.table, font.layout, [1]);
    expect([plan.globals, [...plan.charstring({ kind: 'glyph', index: 1 })]]).toStrictEqual([[1239], [...start, ...integer(-107), CALLGSUBR, ENDCHAR]]);
    expect(subsetOf(font, [1]).walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 1240 0']);
  });

  it('calls local subroutine 1,239 of 1,240, its only kept local subroutine, with −107, under the bias of the kept count', () => {
    const font = fontOf(
      [{ data: [...start, ...integer(1239 - 1131), CALLSUBR, ENDCHAR] }],
      [],
      [Array.from({ length: 1240 }, (_, index) => line(index + 1)), []],
    );
    const plan = planSubroutines(font.table, font.layout, [1]);
    expect([[...plan.locals.values()], [...plan.charstring({ kind: 'glyph', index: 1 })]]).toStrictEqual([
      [[1239]],
      [...start, ...integer(-107), CALLSUBR, ENDCHAR],
    ]);
    expect(subsetOf(font, [1]).walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 1240 0']);
  });

  it('rewrites the whole of a subroutine number written in the three-byte form that starts with 28', () => {
    // 28 FF 96 is −106, which names global 1; kept alone, it is called with −107, one byte.
    const font = fontOf([{ data: [...start, 28, 0xff, 0x96, CALLGSUBR, ENDCHAR] }], [line(1), line(2)]);
    const plan = planSubroutines(font.table, font.layout, [1]);
    expect([plan.globals, [...plan.charstring({ kind: 'glyph', index: 1 })]]).toStrictEqual([[1], [...start, 32, CALLGSUBR, ENDCHAR]]);
    const { walks } = subsetOf(font, [1]);
    expect(walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 2 0']);
    expect(walks[1]?.[0]).toStrictEqual(walks[1]?.[1]);
  });

  describe('subroutine numbers past the two-byte forms', () => {
    it('writes 1,132 in the form that starts with 28 under the bias of 1,131', () => {
      // 2,265 globals; the glyph calls 1 to 2,264, kept as 0 to 2,263, so the last is called with 2,263 − 1,131 = 1,132.
      const indices = Array.from({ length: 2264 }, (_, index) => index + 1);
      const font = fontOf(
        [{ data: callsOf(indices, 1131) }],
        Array.from({ length: 2265 }, (_, index) => line(index + 1)),
      );
      expect([integer(1131), integer(1132)]).toStrictEqual([
        [250, 0xff],
        [28, 0x04, 0x6c],
      ]);
      const plan = planSubroutines(font.table, font.layout, [1]);
      expect([plan.globals.length, [...plan.charstring({ kind: 'glyph', index: 1 })]]).toStrictEqual([
        2264,
        callsOf(
          indices.map(index => index - 1),
          1131,
        ),
      ]);
      const { walks } = subsetOf(font, [1]);
      expect(walks[1]?.[0]).toStrictEqual(walks[1]?.[1]);
    });

    it('writes −1,132 in the form that starts with 28 under the bias of 32,768', () => {
      // 33,901 globals, each drawing a line of its own length; three glyphs call 1 to 33,900, kept as 0 to 33,899, so global 31,637 is called with 31,636 − 32,768 = −1,132.
      const thirds = [0, 1, 2].map(third => Array.from({ length: 11_300 }, (_, index) => third * 11_300 + index + 1));
      const font = fontOf(
        thirds.map(indices => ({ data: callsOf(indices, 32_768) })),
        Array.from({ length: 33_901 }, (_, index) => line(index - 16_950)),
      );
      expect([integer(-1131), integer(-1132)]).toStrictEqual([
        [254, 0xff],
        [28, 0xfb, 0x94],
      ]);
      const plan = planSubroutines(font.table, font.layout, [1, 2, 3]);
      expect([plan.globals.length, ...[1, 2, 3].map(index => [...plan.charstring({ kind: 'glyph', index })])]).toStrictEqual([
        33_900,
        ...thirds.map(indices =>
          callsOf(
            indices.map(index => index - 1),
            32_768,
          ),
        ),
      ]);
      const { walks } = subsetOf(font, [1, 2, 3]);
      expect(walks.map(([written]) => written)).toStrictEqual(walks.map(([, source]) => source));
    });
  });

  it('keeps the global subroutines .notdef reaches and renumbers its calls', () => {
    // .notdef calls global 2 and glyph 1 global 0; nothing reaches global 1, so global 2 becomes 1, called with −106.
    const font = fontOf(
      [{ data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR] }],
      [line(1), line(2), line(3)],
      [[], []],
      [...start, ...integer(2 - 107), CALLGSUBR, ENDCHAR],
    );
    const plan = planSubroutines(font.table, font.layout, [1]);
    expect([plan.renumbered, plan.globals, [...plan.charstring({ kind: 'glyph', index: 0 })]]).toStrictEqual([
      true,
      [0, 2],
      [...start, ...integer(-106), CALLGSUBR, ENDCHAR],
    ]);
    const { walks } = subsetOf(font, [1]);
    expect(walks.map(([written]) => written.events)).toStrictEqual([
      ['M 0 0', 'L 3 0'],
      ['M 0 0', 'L 1 0'],
    ]);
  });

  describe('a global subroutine that calls a local one', () => {
    // Global 0 calls local 2 of whichever Font DICT the glyph selects; global 1 is never reached. Glyph 1 is in FD 0 and glyph 2 in FD 1, whose local subroutines draw other lines.
    const font = fontOf(
      [
        { data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR], fd: 0 },
        { data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR], fd: 1 },
      ],
      [[...integer(2 - 107), CALLSUBR, RETURN], line(9)],
      [
        [line(1), line(2), line(3)],
        [line(10), line(20), line(30), line(40)],
      ],
    );
    const [first, second] = font.layout.fontDicts.map(dict => dict.privateDict.subrs);

    it('renumbers its local call when glyphs of one Font DICT reach it', () => {
      const plan = planSubroutines(font.table, font.layout, [1]);
      expect([plan.renumbered, plan.globals, [...plan.locals]]).toStrictEqual([true, [0], [[first, [2]]]]);
      expect([...plan.charstring({ kind: 'global', index: 0 })]).toStrictEqual([...integer(-107), CALLSUBR, RETURN]);
      expect(subsetOf(font, [1]).walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 3 0']);
    });

    it('keeps each local Subr INDEX of the Font DICTs whose glyphs reach it whole, under its own numbers, and leaves its call as it is', () => {
      const plan = planSubroutines(font.table, font.layout, [1, 2]);
      expect([plan.renumbered, plan.globals, [...plan.locals]]).toStrictEqual([
        true,
        [0],
        [
          [first, [0, 1, 2]],
          [second, [0, 1, 2, 3]],
        ],
      ]);
      expect([...plan.charstring({ kind: 'global', index: 0 })]).toStrictEqual([...integer(2 - 107), CALLSUBR, RETURN]);
      const { walks, subset, layout } = subsetOf(font, [1, 2]);
      expect(walks.map(([written]) => written.events)).toStrictEqual([[], ['M 0 0', 'L 3 0'], ['M 0 0', 'L 30 0']]);
      expect(charstrings(subset.bytes, layout.globalSubrs)).toStrictEqual([[...integer(-105), CALLSUBR, RETURN]]);
    });
  });

  it('leaves Subrs out of a Private DICT whose local subroutines no glyph reaches, rather than writing an empty Subr INDEX', () => {
    const font = fontOf([{ data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR] }], [line(1)], [[line(2)], []]);
    const { layout, walks } = subsetOf(font, [1]);
    expect(layout.fontDicts.map(dict => [dict.privateDict.operators.has(19), dict.privateDict.subrs])).toStrictEqual([[false, undefined]]);
    expect(walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 1 0']);
  });

  it.each([
    [161, 1239, -107],
    [160, 1240, -1131],
  ])('calls the subroutines of a subset that keeps from global %i of 1,400 on, %i of them, under the bias of their count', (first, kept, number) => {
    const calls = Array.from({ length: 1400 - first }, (_, index) => [...integer(index + first - 1131), CALLGSUBR]).flat();
    const font = fontOf(
      [{ data: [...start, ...calls, ENDCHAR] }],
      Array.from({ length: 1400 }, (_, index) => line(index + 1)),
    );
    const plan = planSubroutines(font.table, font.layout, [1]);
    expect([plan.globals.length, [...plan.charstring({ kind: 'glyph', index: 1 }).subarray(3, 3 + integer(number).length)]]).toStrictEqual([
      kept,
      integer(number),
    ]);
    const { walks } = subsetOf(font, [1]);
    expect(walks[1]?.[0]).toStrictEqual(walks[1]?.[1]);
  });

  it('leaves the local call of a global subroutine as it is under local Subr INDEXes of different biases', () => {
    // FD 0 has 3 local subroutines, under the bias of 107, and FD 1 1,240, under 1,131: global 0's −105 names local 2 of FD 0 and local 1,026 of FD 1. Glyph 1 is in FD 1 and glyph 2 in FD 0, so the INDEX walked first is not the one walked last.
    const font = fontOf(
      [
        { data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR], fd: 1 },
        { data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR], fd: 0 },
      ],
      [[...integer(-105), CALLSUBR, RETURN]],
      [[line(1), line(2), line(3)], Array.from({ length: 1240 }, (_, index) => line(index + 1))],
    );
    const { walks } = subsetOf(font, [1, 2]);
    expect(walks.map(([written]) => written.events)).toStrictEqual([[], ['M 0 0', 'L 1027 0'], ['M 0 0', 'L 3 0']]);
    expect(walks.map(([written]) => written)).toStrictEqual(walks.map(([, source]) => source));
  });

  describe('keeping every subroutine under its own number', () => {
    const globals = [line(1), line(2), line(3)];

    it('keeps them when a subroutine number is computed rather than written before its call', () => {
      // −108 + 1 names global 0.
      const font = fontOf([{ data: [...start, ...integer(-108), ...integer(1), 12, 10, CALLGSUBR, ENDCHAR] }], globals);
      const plan = planSubroutines(font.table, font.layout, [1]);
      expect([plan.renumbered, plan.globals]).toStrictEqual([false, [0, 1, 2]]);
      const { subset, layout, walks } = subsetOf(font, [1]);
      expect(charstrings(subset.bytes, layout.globalSubrs)).toStrictEqual(globals);
      expect(walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 1 0']);
    });

    it('keeps them when a subroutine number is written in the 16.16 fixed form, which a reader may refuse where it takes an integer', () => {
      // 255 FF 9C 00 00 is −100.0, which names global 7 of 10 under the bias of 107; the glyph's charstring and all ten subroutines are written as the font has them.
      const bars = Array.from({ length: 10 }, (_, index) => line(index + 1));
      const glyph = [...start, 255, 0xff, 0x9c, 0x00, 0x00, CALLGSUBR, ENDCHAR];
      const font = fontOf([{ data: glyph }], bars);
      const plan = planSubroutines(font.table, font.layout, [1]);
      expect([plan.renumbered, plan.globals]).toStrictEqual([false, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]]);
      const { subset, layout, walks } = subsetOf(font, [1]);
      expect([charstrings(subset.bytes, layout.charStrings), charstrings(subset.bytes, layout.globalSubrs)]).toStrictEqual([[[ENDCHAR], glyph], bars]);
      expect(walks[1]?.[0].events).toStrictEqual(['M 0 0', 'L 8 0']);
    });

    it.each([
      ['a glyph shown', [1, 2]],
      ['.notdef', [2]],
    ] as const)('keeps them when the walk of %s stops before its end, here at calls nested 11 deep', (_, shown) => {
      // Globals 0 to 10 chain down to a line, 11 levels below glyph 1 and .notdef; glyph 2 calls global 12 alone.
      const deep = Array.from({ length: 11 }, (_, index) => (index === 10 ? line(11) : [...integer(index + 1 - 107), CALLGSUBR, RETURN]));
      const all = [...deep, line(12), line(13)];
      const table = syntheticCffTable({
        name: 'Prune',
        characters: [],
        glyphs: [
          { advance: 0, data: shown.length === 1 ? [...start, ...integer(-107), CALLGSUBR, ENDCHAR] : [ENDCHAR] },
          { advance: 0, data: [...start, ...integer(-107), CALLGSUBR, ENDCHAR] },
          { advance: 0, data: [...start, ...integer(12 - 107), CALLGSUBR, ENDCHAR] },
        ],
        keying: { kind: 'cid', fontDicts: [{ localSubrs: 'none' }] },
        globalSubrs: all,
      }).bytes;
      const font = { table, layout: checkCffTable(table, 3) };
      const plan = planSubroutines(font.table, font.layout, shown);
      expect([plan.renumbered, plan.globals]).toStrictEqual([false, all.map((__, index) => index)]);
      const subset = cffSubset(table, font.layout, 'Prune', Uint16Array.from(shown));
      const layout = checkCffTable(subset.bytes, shown.length + 1);
      expect([charstrings(subset.bytes, layout.charStrings), charstrings(subset.bytes, layout.globalSubrs)]).toStrictEqual([
        charstrings(table, font.layout.charStrings).filter((__, glyph) => glyph === 0 || shown.some(index => index === glyph)),
        all,
      ]);
    });

    it('keeps them when the glyphs that call one subroutine give its hint mask different lengths', () => {
      // Global 0 is a hint mask and return: one mask byte after eight stems, two after nine, the second the return byte, followed by another.
      const masked = fontOf(
        [{ data: [...stems(8), ...start, ...integer(-107), CALLGSUBR, ENDCHAR] }, { data: [...stems(9), ...start, ...integer(-107), CALLGSUBR, ENDCHAR] }],
        [[HINTMASK, 0x80, RETURN, RETURN], line(1)],
      );
      expect(planSubroutines(masked.table, masked.layout, [1]).renumbered).toBe(true);
      expect(planSubroutines(masked.table, masked.layout, [2]).renumbered).toBe(true);
      const both = subsetOf(masked, [1, 2]);
      expect(both.subset.renumbered).toBe(false);
      expect(both.walks.map(([written]) => written)).toStrictEqual(both.walks.map(([, source]) => source));
      expect(both.walks.map(([written]) => written.events.filter(event => event.startsWith('hintmask')))).toStrictEqual([
        [],
        ['hintmask 128'],
        ['hintmask 128 11'],
      ]);
    });

    it('renumbers a glyph whose rewritten charstring takes 65,535 bytes, and keeps the subroutines of one that would take 65,536', () => {
      const atLimit = planSubroutines(lengthened(10, 65_525).table, lengthened(10, 65_525).layout, [1]);
      expect([atLimit.renumbered, atLimit.globals.length, atLimit.charstring({ kind: 'glyph', index: 1 }).length]).toStrictEqual([true, 1240, 65_535]);
      const past = lengthened(10, 65_526);
      expect(planSubroutines(past.table, past.layout, [1]).renumbered).toBe(false);
      const { walks } = subsetOf(lengthened(10, 65_525), [1]);
      expect(walks[1]?.[0]).toStrictEqual(walks[1]?.[1]);
    });

    it('renumbers a .notdef whose rewritten charstring takes 65,535 bytes, and keeps the subroutines of one that would take 65,536', () => {
      const atLimit = notdefLengthened(65_525);
      const plan = planSubroutines(atLimit.table, atLimit.layout, [1]);
      expect([plan.renumbered, plan.globals.length, plan.charstring({ kind: 'glyph', index: 0 }).length]).toStrictEqual([true, 1240, 65_535]);
      const past = notdefLengthened(65_526);
      expect(planSubroutines(past.table, past.layout, [1]).renumbered).toBe(false);
    });
  });

  describe('the step budget of a subset', () => {
    it('counts the charstrings of the glyphs, .notdef included, the global subroutines and the local subroutines of the Font DICTs they select', () => {
      const locals = [[line(1), line(2)], [line(3)]] as const;
      const font = fontOf(
        [{ data: [ENDCHAR, ENDCHAR] }, { data: [ENDCHAR], fd: 1 }, { data: [ENDCHAR, ENDCHAR, ENDCHAR] }],
        [line(4), line(5), line(6)],
        locals,
        [ENDCHAR],
      );
      // Each line subroutine takes 3 bytes; .notdef 1, glyph 1 2, glyph 2 1 and glyph 3 3.
      expect([[1], [1, 3, 1], [2], [1, 2], []].map(glyphs => reachableCharstringBytes(font.table, font.layout, glyphs))).toStrictEqual([
        1 + 2 + 9 + 6,
        1 + 2 + 3 + 9 + 6,
        1 + 1 + 9 + 6 + 3,
        1 + 2 + 1 + 9 + 6 + 3,
        1 + 9 + 6,
      ]);
      expect([subsetStepBudget(0), subsetStepBudget(1), subsetStepBudget(9377)]).toStrictEqual([4096, 4160, 604_224]);
    });

    it('keeps only the subroutines the walks reach when they take the whole budget, and every subroutine when they take one step more, with no error', () => {
      // 4,248 and 13 dotsections: 604,224 steps of a budget of 4,096 + 64 × 9,377 = 604,224. 4,239 and 12: 602,945 steps of 4,096 + 64 × 9,357 = 602,944.
      const atBudget = budgeted(4248, 13);
      const pastBudget = budgeted(4239, 12);
      const written = ({ font, glyphs }: ReturnType<typeof budgeted>) => {
        const plan = planSubroutines(font.table, font.layout, glyphs);
        return [plan.renumbered, plan.steps, plan.globals, cffSubset(font.table, font.layout, 'Prune', Uint16Array.from(glyphs), plan).bytes];
      };
      const program = ({ font, glyphs }: ReturnType<typeof budgeted>, plan: SubroutinePlan) =>
        cffSubset(font.table, font.layout, 'Prune', Uint16Array.from(glyphs), plan).bytes;
      expect(written(atBudget)).toStrictEqual([
        true,
        604_224,
        [0],
        program(atBudget, planSubroutines(atBudget.font.table, atBudget.font.layout, atBudget.glyphs, Number.POSITIVE_INFINITY)),
      ]);
      expect(written(pastBudget)).toStrictEqual([
        false,
        602_945,
        [0, 1],
        program(pastBudget, wholePlan(pastBudget.font.table, pastBudget.font.layout, pastBudget.glyphs)),
      ]);
      expect(planSubroutines(pastBudget.font.table, pastBudget.font.layout, pastBudget.glyphs, 602_945).renumbered).toBe(true);
    });

    it('stops planning at the step that passes the budget, within the walk that takes it', () => {
      const { font, glyphs } = budgeted(4248, 13);
      const operators = font.layout.fontDicts[0]?.privateDict.operators;
      expect(operators).toBeDefined();
      const reads = operators === undefined ? undefined : vi.spyOn(operators, 'get');
      // Each walk reads defaultWidthX (20) from the Private DICT once. .notdef takes 14 steps and each glyph 4,255, so a budget of 14 + n × 4,255 walks n glyphs in full and stops at the first step of the next, and one of 14 + n × 4,255 + 100 stops 101 steps into it.
      const walks = (budget: number) => {
        reads?.mockClear();
        const { renumbered, steps } = planSubroutines(font.table, font.layout, glyphs, budget);
        return [renumbered, steps, reads?.mock.calls.filter(([key]) => key === 20).length];
      };
      expect([walks(14 + 2 * 4255), walks(14 + 3 * 4255), walks(14 + 3 * 4255 + 100)]).toStrictEqual([
        [false, 14 + 2 * 4255 + 1, 4],
        [false, 14 + 3 * 4255 + 1, 5],
        [false, 14 + 3 * 4255 + 101, 5],
      ]);
    });
  });

  describe('properties', () => {
    // A generated font: up to four global subroutines and three local ones in each of two Font DICTs, each drawing a line and calling only subroutines after it in the order global 0, local 0, global 1, local 1 and so on, so that no call recurses and calls nest at most seven deep; global subroutines call only global ones. Glyphs declare stems, then draw and call subroutines of their own Font DICT. About one call in ten writes its subroutine number in the 16.16 fixed form.
    const piece = fc.tuple(
      fc.integer({ min: -500, max: 500 }),
      fc.option(fc.integer({ min: 0, max: 7 }), { nil: undefined }),
      fc.integer({ min: 0, max: 9 }).map(roll => roll === 0),
    );
    const generated = fc
      .record({
        globals: fc.array(fc.array(piece, { maxLength: 3 }), { maxLength: 4 }),
        locals: fc.tuple(fc.array(fc.array(piece, { maxLength: 3 }), { maxLength: 3 }), fc.array(fc.array(piece, { maxLength: 3 }), { maxLength: 3 })),
        glyphs: fc.array(
          fc.record({
            fd: fc.constantFrom(0 as const, 1 as const),
            width: fc.option(fc.integer({ min: -300, max: 300 }), { nil: undefined }),
            stems: fc.integer({ min: 0, max: 12 }),
            body: fc.array(piece, { maxLength: 6 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
      })
      .map(({ globals, locals, glyphs }) => {
        // Rank 2i is global i and rank 2i + 1 local i; a target picks the next callable subroutine after `from`, if any.
        const target = (from: number, pick: number, fd: 0 | 1, globalOnly: boolean): readonly [number, number] | undefined => {
          const callable: Array<readonly [number, number]> = [];
          for (let rank = from + 1; rank < 8; rank++) {
            const index = rank >> 1;
            if (rank % 2 === 0 ? index < globals.length : !globalOnly && index < locals[fd].length) {
              callable.push([rank % 2 === 0 ? CALLGSUBR : CALLSUBR, index]);
            }
          }
          return callable[pick % Math.max(1, callable.length)];
        };
        const body = (pieces: ReadonlyArray<readonly [number, number | undefined, boolean]>, from: number, fd: 0 | 1, globalOnly: boolean): Array<number> =>
          pieces.flatMap(([length, pick, fixed]) => {
            const call = pick === undefined ? undefined : target(from, pick, fd, globalOnly);
            return [...integer(length), HLINETO, ...(call === undefined ? [] : [...(fixed ? fixedNumber(call[1] - 107) : integer(call[1] - 107)), call[0]])];
          });
        return {
          globals: globals.map((pieces, index) => [...body(pieces, 2 * index, 0, true), RETURN]),
          locals: [0, 1].map(fd => (locals[fd] ?? []).map((pieces, index) => [...body(pieces, 2 * index + 1, fd === 0 ? 0 : 1, false), RETURN])),
          glyphs: glyphs.map(glyph => ({
            fd: glyph.fd,
            data: [
              ...(glyph.width === undefined ? [] : integer(glyph.width)),
              ...Array.from({ length: Math.min(glyph.stems, 6) * 2 }, () => 140),
              ...(glyph.stems === 0 ? [] : [HSTEMHM]),
              ...Array.from({ length: Math.max(0, glyph.stems - 6) * 2 }, () => 140),
              ...(glyph.stems > 6 ? [23] : []),
              ...(glyph.stems === 0 ? [] : [HINTMASK, ...Array.from({ length: Math.ceil(glyph.stems / 8) }, () => 0xff)]),
              ...start,
              ...body(glyph.body, -1, glyph.fd, false),
              ENDCHAR,
            ],
          })),
        };
      });

    it('writes a program the checker reads, whose glyphs walk as their source glyphs do, with only the global subroutines the walks reach', async () => {
      await fc.assert(
        fc.property(
          generated.chain(font => fc.tuple(fc.constant(font), fc.array(fc.integer({ min: 1, max: font.glyphs.length }), { maxLength: 12 }))),
          ([{ globals, locals, glyphs }, shown]) => {
            const font = fontOf(glyphs, globals, [locals[0] ?? [], locals[1] ?? []]);
            const { subset, layout, walks } = subsetOf(font, shown);
            expect(walks.map(([written]) => written)).toStrictEqual(walks.map(([, source]) => source));
            const reached = new Set<number>();
            const seen = { fixed: false };
            for (const glyph of [0, ...shown]) {
              walkGlyph(font.table, font.layout, glyph, {
                lineTo: () => undefined,
                call: call => {
                  seen.fixed ||= call.operand === undefined || font.table[call.operand[0]] === 255;
                  if (call.kind === 'global') {
                    reached.add(call.index);
                  }
                },
              });
            }
            // A call whose number is written as a Fixed keeps every subroutine under its own number.
            expect([subset.renumbered, layout.globalSubrs.count]).toStrictEqual(seen.fixed ? [false, globals.length] : [true, reached.size]);
          },
        ),
      );
    });
  });
});
