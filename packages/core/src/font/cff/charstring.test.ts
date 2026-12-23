import type { CffLayout } from './cffTable.ts';
import type { CffGlyphWalks, CharstringMode, CharstringOwner, CharstringVisitor, SubroutineCall } from './charstring.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { charstringPowerOfTwo, syntheticCffTable } from '../../testing/syntheticCff.ts';

import { checkCffTable, objectAt } from './cffTable.ts';
import {
  cffGlyphWalks,
  CharstringRefusalError,
  charstringStepLimit,
  MAX_CHARSTRING_LENGTH,
  MAX_REUSED_WALKS,
  subroutineBias,
  walkGlyph,
} from './charstring.ts';

// Adobe Technical Note #5177, Appendix A: the operators by name, each one byte or 12 and a second byte.
const OPERATORS = {
  hstem: [1],
  vstem: [3],
  vmoveto: [4],
  rlineto: [5],
  hlineto: [6],
  vlineto: [7],
  rrcurveto: [8],
  callsubr: [10],
  return: [11],
  endchar: [14],
  hstemhm: [18],
  hintmask: [19],
  cntrmask: [20],
  rmoveto: [21],
  hmoveto: [22],
  vstemhm: [23],
  rcurveline: [24],
  rlinecurve: [25],
  vvcurveto: [26],
  hhcurveto: [27],
  callgsubr: [29],
  vhcurveto: [30],
  hvcurveto: [31],
  dotsection: [12, 0],
  and: [12, 3],
  or: [12, 4],
  not: [12, 5],
  abs: [12, 9],
  add: [12, 10],
  sub: [12, 11],
  div: [12, 12],
  neg: [12, 14],
  eq: [12, 15],
  drop: [12, 18],
  put: [12, 20],
  get: [12, 21],
  ifelse: [12, 22],
  random: [12, 23],
  mul: [12, 24],
  sqrt: [12, 26],
  dup: [12, 27],
  exch: [12, 28],
  index: [12, 29],
  roll: [12, 30],
  hflex: [12, 34],
  flex: [12, 35],
  hflex1: [12, 36],
  flex1: [12, 37],
} as const;

type Token = number | keyof typeof OPERATORS | { readonly raw: ReadonlyArray<number> };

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

const program = (...tokens: ReadonlyArray<Token>): Array<number> =>
  tokens.flatMap(token => (typeof token === 'number' ? integer(token) : typeof token === 'string' ? [...OPERATORS[token]] : [...token.raw]));

interface Font {
  readonly table: Uint8Array;
  readonly layout: CffLayout;
}

interface FontParts {
  readonly locals?: ReadonlyArray<ReadonlyArray<number>> | 'none';
  readonly globals?: ReadonlyArray<ReadonlyArray<number>>;
  readonly defaultWidthX?: number;
  readonly nominalWidthX?: number;
}

// A CID-keyed font whose glyph 1 is `glyph`, with these subroutines, defaultWidthX 300 and nominalWidthX 100 unless given.
const fontOf = (glyph: ReadonlyArray<number>, { locals = 'none', globals = [], defaultWidthX = 300, nominalWidthX = 100 }: FontParts = {}): Font => {
  const table = syntheticCffTable({
    name: 'Walk',
    characters: [],
    glyphs: [
      { advance: 0, data: [14] },
      { advance: 0, data: glyph },
    ],
    keying: { kind: 'cid', fontDicts: [{ defaultWidthX, nominalWidthX, localSubrs: locals }] },
    globalSubrs: globals,
  }).bytes;
  return { table, layout: checkCffTable(table, 2) };
};

// The path, stems and masks a walk of glyph 1 reports, its width and its bounds.
const record = ({ table, layout }: Font, extra: CharstringVisitor = {}, mode: CharstringMode = 'strict') => {
  const events: Array<string> = [];
  const walk = walkGlyph(
    table,
    layout,
    1,
    {
      ...extra,
      moveTo: (x, y) => events.push(`M ${String(x)} ${String(y)}`),
      lineTo: (x, y) => events.push(`L ${String(x)} ${String(y)}`),
      curveTo: (...points) => events.push(`C ${points.join(' ')}`),
      stem: (direction, from, to) => events.push(`${direction} ${String(from)} ${String(to)}`),
      mask: (operator, _, __, bytes) => events.push(`${operator} ${[...bytes].join(' ')}`),
    },
    Number.POSITIVE_INFINITY,
    mode,
  );
  return { width: walk.width, bounds: walk.bounds, events };
};

const walked = (...tokens: ReadonlyArray<Token>) => record(fontOf(program(...tokens)));

// What a walk of glyph 1 throws, a CharstringRefusalError: its kind, and its offset counted from the start of the charstring `from` names.
const refusal = (font: Font, from: 'glyph' | 'global' = 'glyph', visitor: CharstringVisitor = {}, mode: CharstringMode = 'strict') => {
  const start = from === 'glyph' ? objectAt(font.table, font.layout.charStrings, 1)[0] : objectAt(font.table, font.layout.globalSubrs, 0)[0];
  try {
    walkGlyph(font.table, font.layout, 1, visitor, Number.POSITIVE_INFINITY, mode);
  } catch (error) {
    if (error instanceof CharstringRefusalError) {
      return { kind: error.kind, at: error.offset - start };
    }
    throw error;
  }
  return undefined;
};

const invalidAt = (at: number) => ({ kind: 'invalid', at });

const ones = (count: number): Array<number> => Array.from({ length: 2 * count }, () => 1);

// Each subroutine draws a line of its own length, so the line drawn names the subroutine called.
const lines = (count: number): Array<Array<number>> => Array.from({ length: count }, (_, index) => program(index + 1, 'hlineto', 'return'));

const steps = (font: Font, visitor: CharstringVisitor = {}): number => walkGlyph(font.table, font.layout, 1, visitor).steps;

// A chain of `length` global subroutines, each calling the next and the last drawing, after a prefix of `prefix` subroutines that call one another down to the chain; the glyph calls the chain, then the prefix.
const chain = (length: number, prefix: number) => {
  const globals = [
    ...Array.from({ length: prefix }, (_, index) => program(index + 1 - 107, 'callgsubr', 'return')),
    ...Array.from({ length: length - 1 }, (_, index) => program(prefix + index + 1 - 107, 'callgsubr', 'return')),
    program(1, 'hlineto', 'return'),
  ];
  // The prefix's last subroutine calls the chain's first, which the glyph also calls directly first.
  return fontOf(program(0, 0, 'rmoveto', prefix - 107, 'callgsubr', -107, 'callgsubr', 'endchar'), { globals });
};

// The glyph calls a subroutine and ends: 3 steps and 3 bytes, under a limit of 4,096 + 64 × 3 = 4,288. The subroutine takes 2 steps for each "0 drop", 1 for each dotsection and 1 for return.
const budgeted = (pairs: number, dotsections: number): Font =>
  fontOf(program(-107, 'callgsubr', 'endchar'), {
    globals: [
      program(
        ...Array.from({ length: pairs }, () => [0, 'drop'] as const).flat(),
        ...Array.from({ length: dotsections }, () => 'dotsection' as const),
        'return',
      ),
    ],
  });

const zeros = (count: number): Array<number> => Array.from({ length: count }, () => 0);

// The subroutine returns at once, so the bytes after its return are never walked.
const long = (length: number): Font => fontOf(program(-107, 'callgsubr', 'endchar'), { globals: [[11, ...Array.from({ length: length - 1 }, () => 139)]] });
const wide = (width: number, height: number): Font => fontOf(program(0, 0, 'rmoveto', width, height, 'rlineto', 'endchar'));

// The bounds cffGlyphWalks gives, at 1,000 units to the em, for a glyph that moves to (x, y) and draws a line by (width, height).
const boundsOf = (x: number, y: number, width: number, height: number): ReturnType<CffGlyphWalks['bounds']> => {
  const placed = fontOf(program(x, y, 'rmoveto', width, height, 'rlineto', 'endchar'));
  return cffGlyphWalks(placed.table, placed.layout, 1000).bounds(1);
};

// The glyph calls a subroutine that draws a line of the length the glyph pushes before each call, for lengths 1 to `count`, then makes the same calls again. A call walked in full takes 5 steps (the length, the number, callgsubr, hlineto and return) and a reused one 3, and a walk that may reuse calls one more for the length on the stack when it calls.
// The glyph calls a subroutine that declares 24 stems `count` times.
const stemCalls = (count: number): Font =>
  fontOf(program(...Array.from({ length: count }, () => [-107, 'callgsubr'] as const).flat(), 'endchar'), {
    globals: [program(...ones(24), 'hstemhm', 'return')],
  });

const repeated = (count: number): Font => {
  const calls = Array.from({ length: count }, (_, index) => program(index + 1, -107, 'callgsubr')).flat();
  return fontOf([139, 139, 21, ...calls, ...calls, 14], { globals: [program('hlineto', 'return')] });
};

describe('walkGlyph', () => {
  describe('numbers', () => {
    it.each([
      ['the one-byte forms at their ends', [32, 246], [-107, 107]],
      ['the two-byte positive forms at their ends', [247, 0, 250, 255], [108, 1131]],
      ['the two-byte negative forms at their ends', [251, 0, 254, 255], [-108, -1131]],
      ['shortints at their ends', [28, 0x80, 0, 28, 0x7f, 0xff], [-32_768, 32_767]],
      ['16.16 fixed numbers', [255, 0, 1, 0x80, 0, 255, 0xff, 0xff, 0x80, 0], [1.5, -0.5]],
    ])('reads %s', (_, bytes, [x = 0, y = 0]) => {
      expect(walked({ raw: bytes }, 'rmoveto', 'endchar').events).toStrictEqual([`M ${String(x)} ${String(y)}`]);
    });
  });

  describe('widths', () => {
    // nominalWidthX is 100 and defaultWidthX 300: a width argument of 7 gives 107.
    it.each([
      ['endchar', [7, 'endchar'], 107, []],
      ['rmoveto', [7, 1, 2, 'rmoveto', 'endchar'], 107, ['M 1 2']],
      ['hmoveto', [7, 5, 'hmoveto', 'endchar'], 107, ['M 5 0']],
      ['vmoveto', [7, 5, 'vmoveto', 'endchar'], 107, ['M 0 5']],
      ['hstem', [7, 1, 2, 'hstem', 'endchar'], 107, ['horizontal 1 3']],
      ['hstemhm', [7, 1, 2, 'hstemhm', 'endchar'], 107, ['horizontal 1 3']],
      ['vstem', [7, 1, 2, 'vstem', 'endchar'], 107, ['vertical 1 3']],
      ['vstemhm', [7, 1, 2, 'vstemhm', 'endchar'], 107, ['vertical 1 3']],
      ['hintmask', [7, 1, 2, 'hintmask', { raw: [0x80] }, 'endchar'], 107, ['vertical 1 3', 'hintmask 128']],
      ['cntrmask', [7, 1, 2, 'cntrmask', { raw: [0x80] }, 'endchar'], 107, ['vertical 1 3', 'cntrmask 128']],
      ['no width argument', [1, 2, 'rmoveto', 'endchar'], 300, ['M 1 2']],
      ['a lone endchar', ['endchar'], 300, []],
    ] as const)('reads the width from the first stack-clearing operator, %s', (_, tokens, width, events) => {
      const walk = walked(...tokens);
      expect([walk.width, walk.events]).toStrictEqual([width, events]);
    });

    it('takes no width from an operator after the first stack-clearing one', () => {
      expect(refusal(fontOf(program(1, 2, 'hstem', 7, 1, 2, 'rmoveto', 'endchar')))).toStrictEqual(invalidAt(6));
      expect(walked(1, 2, 'hstem', 1, 2, 'rmoveto', 'endchar').width).toBe(300);
    });
  });

  describe('path operators', () => {
    it.each([
      ['rlineto', [1, 2, 3, 4, 'rlineto'], ['L 11 22', 'L 14 26']],
      ['hlineto with an odd count', [5, 6, 7, 'hlineto'], ['L 15 20', 'L 15 26', 'L 22 26']],
      ['hlineto with an even count', [5, 6, 'hlineto'], ['L 15 20', 'L 15 26']],
      ['vlineto with an odd count', [5, 6, 7, 'vlineto'], ['L 10 25', 'L 16 25', 'L 16 32']],
      ['rrcurveto', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 'rrcurveto'], ['C 11 22 14 26 19 32', 'C 26 40 35 50 46 62']],
      ['hhcurveto', [1, 2, 3, 4, 5, 6, 7, 8, 'hhcurveto'], ['C 11 20 13 23 17 23', 'C 22 23 28 30 36 30']],
      ['hhcurveto with dy1', [9, 1, 2, 3, 4, 'hhcurveto'], ['C 11 29 13 32 17 32']],
      ['vvcurveto', [1, 2, 3, 4, 'vvcurveto'], ['C 10 21 12 24 12 28']],
      ['vvcurveto with dx1', [9, 1, 2, 3, 4, 'vvcurveto'], ['C 19 21 21 24 21 28']],
      ['hvcurveto of four arguments', [1, 2, 3, 4, 'hvcurveto'], ['C 11 20 13 23 13 27']],
      ['hvcurveto of five arguments', [1, 2, 3, 4, 5, 'hvcurveto'], ['C 11 20 13 23 18 27']],
      ['hvcurveto of eight arguments', [1, 2, 3, 4, 5, 6, 7, 8, 'hvcurveto'], ['C 11 20 13 23 13 27', 'C 13 32 19 39 27 39']],
      ['hvcurveto of nine arguments', [1, 2, 3, 4, 5, 6, 7, 8, 9, 'hvcurveto'], ['C 11 20 13 23 13 27', 'C 13 32 19 39 27 48']],
      ['vhcurveto of four arguments', [1, 2, 3, 4, 'vhcurveto'], ['C 10 21 12 24 16 24']],
      ['vhcurveto of five arguments', [1, 2, 3, 4, 5, 'vhcurveto'], ['C 10 21 12 24 16 29']],
      ['vhcurveto of eight arguments', [1, 2, 3, 4, 5, 6, 7, 8, 'vhcurveto'], ['C 10 21 12 24 16 24', 'C 21 24 27 31 27 39']],
      ['rcurveline', [1, 2, 3, 4, 5, 6, 7, 8, 'rcurveline'], ['C 11 22 14 26 19 32', 'L 26 40']],
      ['rlinecurve', [1, 2, 3, 4, 5, 6, 7, 8, 'rlinecurve'], ['L 11 22', 'C 14 26 19 32 26 40']],
      ['flex', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 50, 'flex'], ['C 11 22 14 26 19 32', 'C 26 40 35 50 46 62']],
      ['hflex', [1, 2, 3, 4, 5, 6, 7, 'hflex'], ['C 11 20 13 23 17 23', 'C 22 23 28 20 35 20']],
      ['hflex1', [1, 2, 3, 4, 5, 6, 7, 8, 9, 'hflex1'], ['C 11 22 14 26 19 26', 'C 25 26 32 34 41 20']],
      ['flex1 more horizontal than vertical', [10, 1, 10, 1, 10, 1, 10, 1, 10, 1, 7, 'flex1'], ['C 20 21 30 22 40 23', 'C 50 24 60 25 67 20']],
      ['flex1 more vertical than horizontal', [1, 10, 1, 10, 1, 10, 1, 10, 1, 10, 7, 'flex1'], ['C 11 30 12 40 13 50', 'C 14 60 15 70 10 77']],
      ['flex1 as far across as up', [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 7, 'flex1'], ['C 11 21 12 22 13 23', 'C 14 24 15 25 10 32']],
      ['a second moveto, from the current point', [5, 0, 'rlineto', 1, 2, 'rmoveto'], ['L 15 20', 'M 16 22']],
    ] as const)('draws %s from the current point', (_, tokens, events) => {
      expect(walked(10, 20, 'rmoveto', ...tokens, 'endchar').events).toStrictEqual(['M 10 20', ...events]);
    });

    it('bounds the curves by their turning points rather than their control points', () => {
      // y(t) = 300t(1 − t), whose largest value is 75 at t = 0.5, though the control points reach 100.
      expect(walked(0, 0, 'rmoveto', 0, 100, 100, 0, 0, -100, 'rrcurveto', 'endchar').bounds).toStrictEqual([0, 0, 100, 75]);
      expect(walked(0, 0, 'rmoveto', 100, 0, 0, 100, -100, 0, 'rrcurveto', 'endchar').bounds).toStrictEqual([0, 0, 75, 100]);
    });

    it('leaves out the turning points that fall outside a curve', () => {
      // x(t) = 3t + 84t² − 56t³ turns at t ≈ −0.0175 and t ≈ 1.0175, where it passes 0 and 31; between them it rises from 0 to 31.
      expect(walked(0, 0, 'rmoveto', 1, 0, 29, 0, 1, 0, 'rrcurveto', 'endchar').bounds).toStrictEqual([0, 0, 31, 0]);
    });

    it('bounds a curve from its start at a moveto', () => {
      expect(walked(0, 0, 'rmoveto', 10, 10, 10, 10, 10, 10, 'rrcurveto', 'endchar').bounds).toStrictEqual([0, 0, 30, 30]);
    });

    it('keeps a turning point whose quadratic coefficient is a few ulps of its others', () => {
      // x(t) runs 0, −10,000, 0 and 30,000 + 2^−38, the last made with mul and add from 16.16 fixed numbers: 2^−16 × 2^−16 × 2^−6. The derivative's quadratic coefficient is 2^−38, and its root at t = 0.25, where x is −3,750, cancels to 0 in the textbook formula.
      const unit = { raw: [255, 0, 0, 0, 1] };
      const sixtyFourth = { raw: [255, 0, 0, 4, 0] };
      const epsilon = [30_000, unit, unit, 'mul', sixtyFourth, 'mul', 'add'] as const;
      expect(walked(0, 0, 'rmoveto', -10_000, 0, 10_000, 0, ...epsilon, 0, 'rrcurveto', 'endchar').bounds).toStrictEqual([-3750, 0, 30_000 + 2 ** -38, 0]);
      expect(
        walked(0, 0, 'rmoveto', -100, 0, 100, 0, 300, unit, unit, 'mul', { raw: [255, 0, 0, 0, 16] }, 'mul', 'add', 0, 'rrcurveto', 'endchar').bounds,
      ).toStrictEqual([-37.5, 0, 300 + 2 ** -44, 0]);
    });

    it('bounds what it draws, not where it moves, and reports a glyph that draws nothing as empty', () => {
      expect(walked(-50, -50, 'rmoveto', 100, 100, 'rmoveto', 10, 'hlineto', 'endchar').bounds).toStrictEqual([50, 50, 60, 50]);
      expect(walked(-50, -50, 'rmoveto', 'endchar').bounds).toBe('empty');
    });

    // FreeType's outline bounding box, which the readers that use FreeType place marks by, drops a contour whose lines are all of zero length but keeps a zero-length curve, and a contour that goes out and back with no area.
    it.each([
      ['a zero-length line alone', [500, 500, 'rmoveto', 0, 0, 'rlineto'], 'empty'],
      ['two zero-length lines', [500, 500, 'rmoveto', 0, 0, 0, 0, 'rlineto'], 'empty'],
      ['zero-length lines of hlineto and vlineto', [500, 500, 'rmoveto', 0, 0, 'hlineto', 0, 'vlineto'], 'empty'],
      ['a zero-length line, then a zero-length curve, of rlinecurve', [500, 500, 'rmoveto', 0, 0, 0, 0, 0, 0, 0, 0, 'rlinecurve'], [500, 500, 500, 500]],
      [
        'a zero-length line after a contour',
        [100, 100, 'rmoveto', 200, 0, 0, 200, -200, 0, 'rlineto', 600, 600, 'rmoveto', 0, 0, 'rlineto'],
        [100, 100, 300, 300],
      ],
      [
        'a zero-length line before a contour',
        [700, 700, 'rmoveto', 0, 0, 'rlineto', -600, -600, 'rmoveto', 200, 0, 0, 200, -200, 0, 'rlineto'],
        [100, 100, 300, 300],
      ],
      ['a zero-length line inside a contour', [100, 100, 'rmoveto', 200, 0, 0, 0, 0, 200, -200, 0, 'rlineto'], [100, 100, 300, 300]],
      ['a zero-length line from a subroutine', [700, 700, 'rmoveto', 0, 0, -107, 'callgsubr', -600, -600, 'rmoveto', 200, 'hlineto'], [100, 100, 300, 100]],
      ['a zero-length curve', [500, 500, 'rmoveto', 0, 0, 0, 0, 0, 0, 'rrcurveto'], [500, 500, 500, 500]],
      ['a line out and back', [500, 500, 'rmoveto', 100, 0, -100, 0, 'rlineto'], [500, 500, 600, 500]],
    ] as const)('bounds %s as FreeType does', (_, tokens, bounds) => {
      const font = fontOf(program(...tokens, 'endchar'), { globals: [program('rlineto', 'return')] });
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual(bounds);
    });
  });

  describe('hints', () => {
    it('reports each stem by its edges, each pair counted from the last edge before it', () => {
      expect(walked(10, 20, 5, 6, 'hstem', 1, 2, 'vstem', 'endchar').events).toStrictEqual(['horizontal 10 30', 'horizontal 35 41', 'vertical 1 3']);
    });

    // Four horizontal stems and the rest vertical; mask bytes 14 and 10 read as endchar and callsubr, and 11 and 29 as return and callgsubr, so a mask one byte short or long breaks the walk.
    it.each([
      ['eight stems with one byte', 8, [14]],
      ['nine stems with two bytes', 9, [14, 10]],
      ['sixteen stems with two bytes', 16, [11, 29]],
    ] as const)('reads %s of mask', (_, stems, mask) => {
      const walk = walked(...ones(4), 'hstemhm', ...ones(stems - 4), 'vstemhm', 'hintmask', { raw: mask }, 1, 2, 'rmoveto', 'endchar');
      expect(walk.events.slice(stems)).toStrictEqual([`hintmask ${mask.join(' ')}`, 'M 1 2']);
    });

    it.each([
      ['hintmask', 'hintmask 192'],
      ['cntrmask', 'cntrmask 192'],
    ] as const)('declares vertical stems from the arguments of a first %s', (operator, mask) => {
      expect(walked(1, 2, 'hstemhm', 3, 4, operator, { raw: [0xc0] }, 'endchar').events).toStrictEqual(['horizontal 1 3', 'vertical 3 7', mask]);
    });

    it.each([
      ['an hstem after a hint mask', [1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 3, 4, 'hstem', 'endchar'], 7],
      ['a vstem after a counter mask', [1, 2, 'hstemhm', 'cntrmask', { raw: [0x80] }, 3, 4, 'vstem', 'endchar'], 7],
      ['the arguments of a second hint mask', [1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 3, 4, 'hintmask', { raw: [0xc0] }, 'endchar'], 7],
      ['an hstem after a moveto', [0, 0, 'rmoveto', 3, 4, 'hstem', 'endchar'], 5],
      ['the arguments of a hint mask after a moveto', [1, 2, 'hstemhm', 0, 0, 'rmoveto', 3, 4, 'hintmask', { raw: [0xc0] }, 'endchar'], 8],
    ] as const)('refuses stems declared after the first hint mask or moveto: %s', (_, tokens, at) => {
      expect(refusal(fontOf(program(...tokens)))).toStrictEqual(invalidAt(at));
    });

    it('allows a hint mask without arguments after a moveto, and a second one after a hint mask', () => {
      expect(walked(1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 0, 0, 'rmoveto', 'hintmask', { raw: [0] }, 'endchar').events).toStrictEqual([
        'horizontal 1 3',
        'hintmask 128',
        'M 0 0',
        'hintmask 0',
      ]);
    });

    it('takes 96 stems and refuses a 97th', () => {
      // Four operators of 24 stems each take 4 × 49 bytes; a fifth declares the 97th.
      const ninetySix: Array<Token> = [...ones(24), 'hstemhm', ...ones(24), 'hstemhm', ...ones(24), 'vstemhm', ...ones(24), 'vstemhm'];
      expect(walked(...ninetySix, 'endchar').events).toHaveLength(96);
      expect(refusal(fontOf(program(...ninetySix, 1, 1, 'vstemhm', 'endchar')))).toStrictEqual(invalidAt(198));
    });

    it('takes a step for each byte of a hint mask', () => {
      // Three numbers and operators, the hint mask operator and its byte, and endchar; then nine numbers and operators, eleven, the operator and two bytes, and endchar.
      expect([
        steps(fontOf(program(1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 'endchar'))),
        steps(fontOf(program(...ones(4), 'hstemhm', ...ones(5), 'vstemhm', 'hintmask', { raw: [0xff, 0x80] }, 'endchar'))),
      ]).toStrictEqual([6, 24]);
    });
  });

  describe('arithmetic, storage and conditional operators', () => {
    it.each([
      ['add', [3, 4, 'add', 0], [7, 0]],
      ['sub', [3, 4, 'sub', 0], [-1, 0]],
      ['div', [12, 4, 'div', 0], [3, 0]],
      ['neg', [3, 'neg', 0], [-3, 0]],
      ['abs', [-3, 'abs', 0], [3, 0]],
      ['mul', [3, 4, 'mul', 0], [12, 0]],
      ['sqrt', [16, 'sqrt', 0], [4, 0]],
      ['eq of unequal numbers', [3, 4, 'eq', 9], [0, 9]],
      ['eq of equal numbers', [4, 4, 'eq', 9], [1, 9]],
      ['and with a zero', [1, 0, 'and', 9], [0, 9]],
      ['and without a zero', [1, 2, 'and', 9], [1, 9]],
      ['or of zeros', [0, 0, 'or', 9], [0, 9]],
      ['or with a non-zero', [0, 5, 'or', 9], [1, 9]],
      ['not of zero', [0, 'not', 9], [1, 9]],
      ['not of a non-zero', [5, 'not', 9], [0, 9]],
      ['drop', [3, 4, 5, 'drop'], [3, 4]],
      ['exch', [3, 4, 'exch'], [4, 3]],
      ['dup', [5, 'dup'], [5, 5]],
      ['ifelse with v1 ≤ v2', [1, 2, 4, 4, 'ifelse', 9], [1, 9]],
      ['ifelse with v1 > v2', [1, 2, 5, 4, 'ifelse', 9], [2, 9]],
      ['put and get', [5, 3, 'put', 6, 3, 'get'], [6, 5]],
      ['put and get of the last transient element, 31', [5, 31, 'put', 6, 31, 'get'], [6, 5]],
      ['dotsection, which clears the stack', [1, 2, 'dotsection', 3, 4], [3, 4]],
    ] as const)('computes %s', (_, tokens, [x, y]) => {
      expect(walked(...tokens, 'rmoveto', 'endchar').events).toStrictEqual([`M ${String(x)} ${String(y)}`]);
    });

    it.each([
      ['index', [7, 8, 9, 1, 'index'], ['L 7 8', 'L 16 16']],
      ['index with a negative i, which copies the top', [7, 8, 9, -1, 'index'], ['L 7 8', 'L 16 17']],
      ['roll upward', [1, 2, 3, 4, 4, 1, 'roll'], ['L 4 1', 'L 6 4']],
      ['roll downward', [1, 2, 3, 4, 4, -1, 'roll'], ['L 2 3', 'L 6 4']],
      ['roll by more than N', [1, 2, 3, 4, 4, 5, 'roll'], ['L 4 1', 'L 6 4']],
      ['roll of part of the stack', [1, 2, 3, 4, 2, 1, 'roll'], ['L 1 2', 'L 5 5']],
    ] as const)('computes %s', (_, tokens, events) => {
      expect(walked(0, 0, 'rmoveto', ...tokens, 'rlineto', 'endchar').events).toStrictEqual(['M 0 0', ...events]);
    });

    it('reports the bounds of a glyph that uses random as undetermined', () => {
      expect(walked(0, 0, 'rmoveto', 'random', 0, 'rlineto', 'endchar').bounds).toBe('undetermined');
      expect(walked(0, 0, 'rmoveto', 1, 0, 'rlineto', 'endchar').bounds).toStrictEqual([0, 0, 1, 0]);
    });
  });

  describe('subroutines', () => {
    it.each([
      ['global', 'callgsubr', { globals: lines(3) }],
      ['local', 'callsubr', { locals: lines(3) }],
    ] as const)('calls a %s subroutine by its number plus the bias of 107', (_, operator, parts) => {
      expect(record(fontOf(program(0, 0, 'rmoveto', -107, operator, -105, operator, 'endchar'), parts)).events).toStrictEqual(['M 0 0', 'L 1 0', 'L 4 0']);
    });

    it.each([
      [1239, -107],
      [1240, -1131],
    ])('calls subroutine 0 of %i with the number %i', (count, number) => {
      expect(record(fontOf(program(0, 0, 'rmoveto', number, 'callgsubr', 'endchar'), { globals: lines(count) })).events).toStrictEqual(['M 0 0', 'L 1 0']);
    });

    it.each([
      [0, 107],
      [1239, 107],
      [1240, 1131],
      [33_899, 1131],
      [33_900, 32_768],
      [65_535, 32_768],
    ])('biases the subroutines of an INDEX of %i by %i', (count, bias) => {
      expect(subroutineBias(count)).toBe(bias);
    });

    it('ends the glyph at an endchar inside a subroutine', () => {
      expect(record(fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr'), { globals: [program(5, 'hlineto', 'endchar')] })).events).toStrictEqual([
        'M 0 0',
        'L 5 0',
      ]);
    });

    it('reports each call with its operand when the number was written just before it in the same charstring', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', -106, -1, 'add', 'callgsubr', -107, 'callsubr', 'endchar'), {
        globals: [program(1, 'hlineto', 'return')],
        locals: [program(-107, 'callgsubr', 'return'), program('callgsubr', 'return')],
      });
      const calls: Array<SubroutineCall> = [];
      walkGlyph(font.table, font.layout, 1, { call: call => calls.push(call) });
      const glyph = objectAt(font.table, font.layout.charStrings, 1)[0];
      const local = font.layout.fontDicts[0]?.privateDict.subrs;
      const localStart = local === undefined ? 0 : objectAt(font.table, local, 0)[0];
      expect(local).toBeDefined();
      expect(calls).toStrictEqual([
        { owner: { kind: 'glyph', index: 1 }, at: glyph + 4, operand: [glyph + 3, glyph + 4], kind: 'global', index: 0 },
        // The number came from add, so there is no operand to rewrite.
        { owner: { kind: 'glyph', index: 1 }, at: glyph + 9, operand: undefined, kind: 'global', index: 0 },
        { owner: { kind: 'glyph', index: 1 }, at: glyph + 11, operand: [glyph + 10, glyph + 11], kind: 'local', index: 0 },
        { owner: { kind: 'local', subrs: local, index: 0 }, at: localStart + 1, operand: [localStart, localStart + 1], kind: 'global', index: 0 },
      ]);
    });

    it('reports a call with no operand when other numbers and operators were written between its number and it', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, 0, 'drop', 'callgsubr', 'endchar'), { globals: [program(1, 'hlineto', 'return')] });
      const calls: Array<SubroutineCall> = [];
      walkGlyph(font.table, font.layout, 1, { call: call => calls.push(call) });
      const glyph = objectAt(font.table, font.layout.charStrings, 1)[0];
      expect(calls).toStrictEqual([{ owner: { kind: 'glyph', index: 1 }, at: glyph + 7, operand: undefined, kind: 'global', index: 0 }]);
    });

    it('reports a call whose number a caller pushed with no operand', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, -107, 'callsubr', 'endchar'), {
        globals: [program(1, 'hlineto', 'return')],
        locals: [program('callgsubr', 'return')],
      });
      const calls: Array<SubroutineCall> = [];
      walkGlyph(font.table, font.layout, 1, { call: call => calls.push(call) });
      expect(calls.map(call => [call.owner.kind, call.operand === undefined])).toStrictEqual([
        ['glyph', false],
        ['local', true],
      ]);
    });
  });

  describe('reused subroutine walks', () => {
    it('walks a subroutine called again in the same state once, with the same bounds as a full walk', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', 0, 20, 'rlineto', -107, 'callgsubr', 'endchar'), {
        globals: [program(10, 0, 'rlineto', 'return')],
      });
      expect(record(font).events).toStrictEqual(['M 0 0', 'L 10 0', 'L 10 20', 'L 20 20']);
      expect([walkGlyph(font.table, font.layout, 1).bounds, steps(font), steps(font, { lineTo: () => undefined })]).toStrictEqual([[0, 0, 20, 20], 15, 19]);
    });

    it('walks a subroutine again when it is called with other arguments', () => {
      const font = fontOf(program(0, 0, 'rmoveto', 5, -107, 'callgsubr', 7, -107, 'callgsubr', 'endchar'), { globals: [program(0, 'rlineto', 'return')] });
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 12, 0]);
    });

    it('walks a subroutine that reads the transient array again', () => {
      const font = fontOf(program(0, 0, 'rmoveto', 7, 0, 'put', -107, 'callgsubr', 9, 0, 'put', -107, 'callgsubr', 'endchar'), {
        globals: [program(0, 'get', 0, 'rlineto', 'return')],
      });
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 16, 0]);
    });

    it('walks a subroutine that writes the transient array again', () => {
      // The subroutine stores its argument in element 0, and between its two calls with 5 the glyph stores 6 there.
      const font = fontOf(
        program(0, 0, 'rmoveto', 5, -107, 'callgsubr', 0, 'get', 0, 'rlineto', 6, 0, 'put', 5, -107, 'callgsubr', 0, 'get', 0, 'rlineto', 'endchar'),
        { globals: [program(0, 'put', 'return')] },
      );
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 10, 0]);
    });

    it('walks a subroutine that uses random again, which gives its next value', () => {
      // The values are 16,807 and 16,807² over 2³¹ − 1, and the second, after nominalWidthX, is the width.
      const font = fontOf(program(-107, 'callgsubr', 'drop', -107, 'callgsubr', 'endchar'), { globals: [program('random', 'return')] });
      expect(walkGlyph(font.table, font.layout, 1).width).toBe(100 + 282_475_249 / 2_147_483_647);
    });

    it('leaves the arguments a reused walk returns on the stack', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', 'rlineto', -107, 'callgsubr', 'rlineto', 'endchar'), {
        globals: [program(3, 4, 'return')],
      });
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 6, 8]);
    });

    it('walks a subroutine again once a moveto has been read', () => {
      // The subroutine returns at once; the width is read before its first call, so only the moveto tells the two calls apart.
      const font = fontOf(program(1, 2, 'hstem', -107, 'callgsubr', 0, 0, 'rmoveto', -107, 'callgsubr', 10, 'hlineto', 'endchar'), {
        globals: [program('return')],
      });
      expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 10, 0]);
    });

    it('walks a subroutine again once a hint mask has been read, so a stem after the mask is refused', () => {
      const font = fontOf(program(1, 2, 'hstemhm', -107, 'callgsubr', 'hintmask', { raw: [0x80] }, -107, 'callgsubr', 3, 4, 'vstem', 'endchar'), {
        globals: [program('return')],
      });
      expect(refusal(font)).toStrictEqual(invalidAt(11));
    });

    it('counts the stems of a reused walk toward the 96 a glyph may declare', () => {
      // The third call is the first in the state of an earlier one, the second, as the first reads the width; the fifth declares the 97th stem.
      expect(refusal(stemCalls(4))).toBeUndefined();
      expect(refusal(stemCalls(5), 'global')).toStrictEqual(invalidAt(48));
    });

    it('carries the depth below a reused walk to the walks that call it', () => {
      // Global 2 calls global 1, which calls global 0. The glyph calls 1, then 2, which reuses the walk of 1, then `first`: globals 3 to 9 call the next and global 10 calls global 2, so that global 0 is 11 levels below the glyph from 3 and 10 from 4.
      const globals = [
        program(1, 'hlineto', 'return'),
        program(-107, 'callgsubr', 'return'),
        program(1 - 107, 'callgsubr', 'return'),
        ...Array.from({ length: 7 }, (_, index) => program(index + 4 - 107, 'callgsubr', 'return')),
        program(2 - 107, 'callgsubr', 'return'),
      ];
      const from = (first: number): Font =>
        fontOf(program(0, 0, 'rmoveto', 1 - 107, 'callgsubr', 2 - 107, 'callgsubr', first - 107, 'callgsubr', 'endchar'), { globals });
      expect(refusal(from(4))).toBeUndefined();
      expect(refusal(from(3))).toStrictEqual(expect.objectContaining({ kind: 'depth' }));
      expect(refusal(from(3), 'glyph', { lineTo: () => undefined })).toStrictEqual(expect.objectContaining({ kind: 'depth' }));
    });

    it('walks every call for a visitor with only a moveto or only a curve callback', () => {
      // The glyph calls the subroutine, which moves 5 across and draws a curve, twice in one state.
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', -107, 'callgsubr', 'endchar'), {
        globals: [program(5, 0, 'rmoveto', 1, 1, 1, 1, 1, 1, 'rrcurveto', 'return')],
      });
      const moves: Array<string> = [];
      const curves: Array<string> = [];
      walkGlyph(font.table, font.layout, 1, { moveTo: (x, y) => moves.push(`M ${String(x)} ${String(y)}`) });
      walkGlyph(font.table, font.layout, 1, { curveTo: (...points) => curves.push(`C ${points.join(' ')}`) });
      expect([moves, curves]).toStrictEqual([
        ['M 0 0', 'M 5 0', 'M 13 3'],
        ['C 6 1 7 2 8 3', 'C 14 4 15 5 16 6'],
      ]);
    });

    it.each([
      ['reused', {}],
      ['walked again', { lineTo: () => undefined }],
    ] as const)('nests calls 10 deep and refuses an 11th level when the subroutine at the bottom is %s', (_, visitor) => {
      // The chain of 5 runs from depth 1 to 5 when the glyph calls it, and from 6 to 10 below a prefix of 5, or 7 to 11 below a prefix of 6.
      expect(refusal(chain(5, 5), 'glyph', visitor)).toBeUndefined();
      expect(refusal(chain(5, 6), 'glyph', visitor)).toStrictEqual(expect.objectContaining({ kind: 'depth' }));
    });
  });

  describe('the reused walks kept', () => {
    it.each([
      [1024, 1024, 0],
      [1025, 1024, 1],
    ])(
      'keeps %i calls in different states as at most %i reused walks, walking the rest in full each time, with the same bounds as a walk that reuses nothing',
      (count, kept, unkept) => {
        const font = repeated(count);
        const walk = walkGlyph(font.table, font.layout, 1);
        const full = walkGlyph(font.table, font.layout, 1, { lineTo: () => undefined });
        // The moveto and endchar take 4 steps.
        expect([walk.reusable, walk.steps, full.steps, full.reusable]).toStrictEqual([kept, 4 + 6 * count + 4 * kept + 6 * unkept, 4 + 10 * count, 0]);
        expect(walk.bounds).toStrictEqual([0, 0, count * (count + 1), 0]);
        expect(full.bounds).toStrictEqual(walk.bounds);
        expect(MAX_REUSED_WALKS).toBe(1024);
      },
    );
  });

  describe('the step limit', () => {
    it('allows a walk of 4,096 plus 64 steps per byte of the glyph and refuses one step more', () => {
      expect(charstringStepLimit(3)).toBe(4288);
      const atLimit = budgeted(2141, 2);
      expect(walkGlyph(atLimit.table, atLimit.layout, 1).steps).toBe(4288);
      // The step past the limit is the glyph's endchar.
      expect(refusal(budgeted(2141, 3))).toStrictEqual({ kind: 'steps', at: 2 });
    });
  });

  describe('refusals', () => {
    it.each([
      ['the reserved one-byte operator 0', [{ raw: [0] }], 0],
      ['the reserved one-byte operator 2', [{ raw: [2] }], 0],
      ['the reserved one-byte operator 9', [{ raw: [9] }], 0],
      ['the reserved one-byte operator 13', [{ raw: [13] }], 0],
      ['the reserved one-byte operator 15', [{ raw: [15] }], 0],
      ['the reserved one-byte operator 16', [{ raw: [16] }], 0],
      ['the reserved one-byte operator 17', [{ raw: [17] }], 0],
      ['the reserved operator 12 1', [{ raw: [12, 1] }], 0],
      ['the reserved operator 12 38', [{ raw: [12, 38] }], 0],
      ['a two-byte number cut off', [{ raw: [247] }], 0],
      ['a shortint cut off', [{ raw: [28, 0] }], 0],
      ['a fixed number cut off', [{ raw: [255, 0, 0, 0] }], 0],
      ['an escape at the end', [{ raw: [12] }], 0],
      ['a hint mask past the end', [1, 2, 'hstemhm', 'hintmask'], 3],
      ['no endchar', [1, 2, 'rmoveto'], 3],
      ['return in the glyph itself', [1, 2, 'rmoveto', 'return'], 3],
      ['an odd count of stem arguments after the width', [1, 2, 'hstem', 1, 2, 3, 'hstem', 'endchar'], 6],
      ['too few rmoveto arguments', [1, 'rmoveto', 'endchar'], 1],
      ['an odd count of rlineto arguments', [0, 0, 'rmoveto', 1, 2, 3, 'rlineto', 'endchar'], 6],
      ['no hlineto arguments', [0, 0, 'rmoveto', 'hlineto', 'endchar'], 3],
      ['seven rrcurveto arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 7, 'rrcurveto', 'endchar'], 10],
      ['six hvcurveto arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 'hvcurveto', 'endchar'], 9],
      ['six hhcurveto arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 'hhcurveto', 'endchar'], 9],
      ['six rcurveline arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 'rcurveline', 'endchar'], 9],
      ['seven rlinecurve arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 7, 'rlinecurve', 'endchar'], 10],
      ['twelve flex arguments', [0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 'flex', 'endchar'], 15],
      ['a line before the first moveto', [1, 2, 'rlineto', 'endchar'], 2],
      ['a curve before the first moveto', [1, 2, 3, 4, 'hvcurveto', 'endchar'], 4],
      ['two endchar arguments', [1, 2, 'endchar'], 2],
      ['a callsubr in a Font DICT without local subroutines', [-107, 'callsubr', 'endchar'], 1],
      ['a subroutine number past the INDEX', [-106, 'callgsubr', 'endchar'], 1],
      ['a subroutine number before the INDEX', [-108, 'callgsubr', 'endchar'], 2],
      ['a fractional subroutine number', [{ raw: [255, 0xff, 0x95, 0x80, 0] }, 'callgsubr', 'endchar'], 5],
      ['a division by zero', [1, 0, 'div', 'endchar'], 2],
      ['the square root of a negative number', [-1, 'sqrt', 'endchar'], 1],
      ['an index past the bottom of the stack', [1, 1, 'index', 'endchar'], 2],
      ['an index of an empty stack', [-1, 'index', 'endchar'], 1],
      ['a roll of more elements than the stack holds', [1, 2, 1, 'roll', 'endchar'], 3],
      ['a roll of a fractional count', [1, 2, { raw: [255, 0, 1, 0x80, 0] }, 1, 'roll', 'endchar'], 8],
      ['transient element 32', [1, 32, 'put', 'endchar'], 2],
      ['transient element −1', [-1, 'get', 'endchar'], 1],
      ['an operator with too few arguments', [1, 'add', 'endchar'], 1],
      ['a result no double holds', [32_767, ...Array.from({ length: 7 }, () => ['dup', 'mul'] as const).flat(), 'endchar'], 29],
    ] as const)('refuses %s as invalid at its offset', (_, tokens, at) => {
      expect(refusal(fontOf(program(...tokens), { globals: [program(1, 'hlineto', 'return')] }))).toStrictEqual(invalidAt(at));
    });

    it('allows 48 arguments and refuses a 49th', () => {
      expect(refusal(fontOf(program(0, 0, 'rmoveto', ...zeros(48), 'rlineto', 'endchar')))).toBeUndefined();
      expect(refusal(fontOf(program(0, 0, 'rmoveto', ...zeros(49), 'rlineto', 'endchar')))).toStrictEqual(invalidAt(51));
    });

    it('refuses a subroutine that ends without return or endchar at its end', () => {
      expect(refusal(fontOf(program(-107, 'callgsubr', 'endchar'), { globals: [program(1, 2, 'rmoveto')] }), 'global')).toStrictEqual(invalidAt(3));
    });

    it('allows a charstring of 65,535 bytes and refuses one of 65,536', () => {
      expect(MAX_CHARSTRING_LENGTH).toBe(65_535);
      expect(refusal(long(65_535))).toBeUndefined();
      expect(refusal(long(65_536), 'global')).toStrictEqual(invalidAt(0));
    });

    it.each([
      ['four endchar arguments', [1, 2, 3, 4, 'endchar'], 4],
      ['four endchar arguments after a width', [7, 1, 2, 3, 4, 'endchar'], 5],
    ] as const)('refuses the seac form of endchar, %s, as seac at the endchar', (_, tokens, at) => {
      expect(refusal(fontOf(program(...tokens)))).toStrictEqual({ kind: 'seac', at });
    });
  });
});

const lenient = (...tokens: ReadonlyArray<Token>) => record(fontOf(program(...tokens)), {}, 'lenient');

const seacOf = (tokens: ReadonlyArray<Token>, parts: FontParts = {}, mode: CharstringMode = 'strict') => {
  const seacs: Array<ReadonlyArray<number>> = [];
  const walk = record(
    fontOf(program(...tokens), parts),
    {
      seac: (...arguments_) => {
        seacs.push(arguments_);
      },
    },
    mode,
  );
  return { ...walk, seacs };
};

describe('walkGlyph in lenient mode', () => {
  describe('a charstring that runs off its end', () => {
    it('ends a glyph charstring without endchar where it ends, with the width and bounds of what it read, and strict mode refuses it at its end', () => {
      const font = fontOf(program(7, 0, 0, 'rmoveto', 10, 'hlineto'));
      expect(record(font, {}, 'lenient')).toStrictEqual({ width: 107, bounds: [0, 0, 10, 0], events: ['M 0 0', 'L 10 0'] });
      expect(refusal(font)).toStrictEqual(invalidAt(6));
    });

    it('ends an empty glyph charstring at once, and strict mode refuses it', () => {
      const font = fontOf([]);
      expect(record(font, {}, 'lenient')).toStrictEqual({ width: 300, bounds: 'empty', events: [] });
      expect(refusal(font)).toStrictEqual(invalidAt(0));
    });

    it.each([
      ['global', 'callgsubr', { globals: [program(5, 'hlineto')] }],
      ['local', 'callsubr', { locals: [program(5, 'hlineto')] }],
    ] as const)('returns from a %s subroutine without return or endchar to its caller, which goes on, and strict mode refuses it', (_, operator, parts) => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, operator, 20, 'vlineto', 'endchar'), parts);
      expect(record(font, {}, 'lenient')).toStrictEqual({ width: 300, bounds: [0, 0, 5, 20], events: ['M 0 0', 'L 5 0', 'L 5 20'] });
      expect(() => walkGlyph(font.table, font.layout, 1)).toThrow(CharstringRefusalError);
      expect(() => walkGlyph(font.table, font.layout, 1)).toThrow(expect.objectContaining({ kind: 'invalid' }));
    });

    it('refuses a global subroutine without return at its end in strict mode, as the offset past its last operator', () => {
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', 'endchar'), { globals: [program(5, 'hlineto')] });
      expect(refusal(font, 'global')).toStrictEqual(invalidAt(2));
    });

    it('returns from each of two nested subroutines that end without return, one after the other', () => {
      // The glyph calls subroutine 0, which calls subroutine 1 and then draws up; subroutine 1 draws right.
      const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', 9, 'hlineto', 'endchar'), {
        globals: [program(-106, 'callgsubr', 3, 'vlineto'), program(5, 'hlineto')],
      });
      expect(record(font, {}, 'lenient').events).toStrictEqual(['M 0 0', 'L 5 0', 'L 5 3', 'L 14 3']);
    });

    it.each([
      ['a number cut off', [{ raw: [247] }]],
      ['a hint mask past the end', [1, 2, 'hstemhm', 'hintmask']],
      ['a reserved operator', [{ raw: [2] }]],
      ['return in the glyph itself', [1, 2, 'rmoveto', 'return']],
      ['an odd count of rlineto arguments', [0, 0, 'rmoveto', 1, 2, 3, 'rlineto', 'endchar']],
    ] as const)('still refuses %s', (_, tokens) => {
      const font = fontOf(program(...tokens));
      expect(refusal(font, 'glyph', {}, 'lenient')).toStrictEqual(refusal(font));
      expect(refusal(font, 'glyph', {}, 'lenient')).toStrictEqual(expect.objectContaining({ kind: 'invalid' }));
    });
  });

  describe('stem hints after drawing has begun', () => {
    it.each([
      ['a line', [1, 2, 'hstemhm', 0, 0, 'rmoveto', 10, 'hlineto', 5, 6, 'hstem', 'endchar'], ['horizontal 1 3', 'M 0 0', 'L 10 0'], 10],
      [
        'a curve',
        [1, 2, 'hstemhm', 0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 'rrcurveto', 5, 6, 'vstem', 'endchar'],
        ['horizontal 1 3', 'M 0 0', 'C 1 2 4 6 9 12'],
        15,
      ],
      ['a hint mask', [1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 3, 4, 'hstem', 'endchar'], ['horizontal 1 3', 'hintmask 128'], 7],
      ['a counter mask', [1, 2, 'hstemhm', 'cntrmask', { raw: [0x80] }, 3, 4, 'vstem', 'endchar'], ['horizontal 1 3', 'cntrmask 128'], 7],
    ] as const)('ignores stems declared after %s, which strict mode refuses at the operator', (_, tokens, events, at) => {
      const font = fontOf(program(...tokens));
      expect(record(font, {}, 'lenient').events).toStrictEqual(events);
      expect(refusal(font)).toStrictEqual(invalidAt(at));
    });

    it('ignores the stems that the arguments of a second hint mask declare, which strict mode refuses', () => {
      const font = fontOf(program(1, 2, 'hstemhm', 'hintmask', { raw: [0x80] }, 3, 4, 'hintmask', { raw: [0xc0] }, 'endchar'));
      expect(record(font, {}, 'lenient').events).toStrictEqual(['horizontal 1 3', 'hintmask 128', 'hintmask 192']);
      expect(refusal(font)).toStrictEqual(invalidAt(7));
    });

    it('keeps the hint mask length the stems before the drawing give', () => {
      // Eight stems take a 1-byte mask: a ninth, declared after the line and so ignored, would make it 2 bytes and the mask would swallow the next operator.
      const font = fontOf(
        program(...ones(8), 'hstemhm', 0, 0, 'rmoveto', 10, 'hlineto', ...ones(1), 'hstem', 'hintmask', { raw: [0x80] }, 5, 'hlineto', 'endchar'),
      );
      const { events, bounds } = record(font, {}, 'lenient');
      expect(events.slice(8)).toStrictEqual(['M 0 0', 'L 10 0', 'hintmask 128', 'L 15 0']);
      expect(bounds).toStrictEqual([0, 0, 15, 0]);
    });

    it('counts a stem declared after a moveto but before any mask, line or curve, which strict mode refuses', () => {
      const font = fontOf(program(0, 0, 'rmoveto', 3, 4, 'hstem', 'endchar'));
      expect(record(font, {}, 'lenient').events).toStrictEqual(['M 0 0', 'horizontal 3 7']);
      expect(refusal(font)).toStrictEqual(invalidAt(5));
    });

    it('counts the arguments of a hint mask after a moveto as vertical stems, which strict mode refuses', () => {
      const font = fontOf(program(1, 2, 'hstemhm', 0, 0, 'rmoveto', 3, 4, 'hintmask', { raw: [0xc0] }, 'endchar'));
      expect(record(font, {}, 'lenient').events).toStrictEqual(['horizontal 1 3', 'M 0 0', 'vertical 3 7', 'hintmask 192']);
      expect(refusal(font)).toStrictEqual(invalidAt(8));
    });

    it('takes the width from the operator of an ignored stem hint', () => {
      expect(lenient(0, 0, 'rmoveto', 10, 'hlineto', 7, 5, 6, 'hstem', 'endchar').width).toBe(300);
      expect(lenient(7, 5, 6, 'hstem', 0, 0, 'rmoveto', 'endchar').width).toBe(107);
    });
  });

  describe('a line or curve before the first moveto', () => {
    it.each([
      ['an hlineto', [10, 'hlineto', 'endchar'], ['M 0 0', 'L 10 0'], [0, 0, 10, 0], 1],
      ['an rlineto', [3, 4, 'rlineto', 'endchar'], ['M 0 0', 'L 3 4'], [0, 0, 3, 4], 2],
      ['an hvcurveto', [1, 2, 3, 4, 'hvcurveto', 'endchar'], ['M 0 0', 'C 1 0 3 3 3 7'], [0, 0, 3, 7], 4],
    ] as const)('opens a path at the origin for %s, which strict mode refuses at the operator', (_, tokens, events, bounds, at) => {
      const font = fontOf(program(...tokens));
      expect(record(font, {}, 'lenient')).toStrictEqual({ width: 300, bounds, events });
      expect(refusal(font)).toStrictEqual(invalidAt(at));
    });

    it('opens one path, and moves on from the point it reached', () => {
      expect(lenient(10, 'hlineto', 5, 5, 'rmoveto', 3, 'hlineto', 'endchar').events).toStrictEqual(['M 0 0', 'L 10 0', 'M 15 5', 'L 18 5']);
    });

    it('opens a path for a line a subroutine draws', () => {
      const font = fontOf(program(-107, 'callgsubr', 'endchar'), { globals: [program(10, 'hlineto', 'return')] });
      expect(record(font, {}, 'lenient').events).toStrictEqual(['M 0 0', 'L 10 0']);
    });
  });

  describe('where lenient mode reads a charstring as strict mode does', () => {
    it('gives a regular glyph the same path, stems, masks, width and bounds', () => {
      const font = fontOf(
        program(7, 10, 20, 'hstemhm', 30, 40, 'hintmask', { raw: [0xc0] }, 5, 6, 'rmoveto', 1, 2, 3, 4, 5, 6, 'rrcurveto', -107, 'callgsubr', 'endchar'),
        {
          globals: [program(10, 'hlineto', 'return')],
        },
      );
      expect(record(font, {}, 'lenient')).toStrictEqual(record(font));
    });

    it('walks every call of a subroutine, where strict mode with no path visitor reuses the walk of one called again in the same state', () => {
      const call = [1, -107, 'callgsubr'] as const;
      const font = fontOf(program(0, 0, 'rmoveto', ...call, ...call, ...call, 'endchar'), { globals: [program('hlineto', 'return')] });
      const strict = walkGlyph(font.table, font.layout, 1);
      const walk = walkGlyph(font.table, font.layout, 1, {}, Number.POSITIVE_INFINITY, 'lenient');
      expect([strict.reusable, walk.reusable]).toStrictEqual([1, 0]);
      expect(walk.steps).toBeGreaterThan(strict.steps);
      expect(walk.bounds).toStrictEqual(strict.bounds);
    });
  });
});

describe('walkGlyph with a seac visitor', () => {
  it('reports the four arguments of an endchar as the accent offset and the base and accent codes, in order, in both modes', () => {
    expect(seacOf([50, -30, 65, 194, 'endchar'])).toStrictEqual({ width: 300, bounds: 'empty', events: [], seacs: [[50, -30, 65, 194]] });
    expect(seacOf([50, -30, 65, 194, 'endchar'], {}, 'lenient').seacs).toStrictEqual([[50, -30, 65, 194]]);
  });

  it('takes the width from a fifth argument that comes first', () => {
    expect(seacOf([7, 50, -30, 65, 194, 'endchar'])).toStrictEqual({ width: 107, bounds: 'empty', events: [], seacs: [[50, -30, 65, 194]] });
  });

  it('keeps the path drawn before it, and ends the glyph there', () => {
    const walk = seacOf([0, 0, 'rmoveto', 10, 'hlineto', 50, -30, 65, 194, 'endchar', 5, 5, 'rmoveto', 3, 'hlineto', 'endchar']);
    expect(walk).toStrictEqual({ width: 300, bounds: [0, 0, 10, 0], events: ['M 0 0', 'L 10 0'], seacs: [[50, -30, 65, 194]] });
  });

  it('ends the glyph at an endchar in a subroutine', () => {
    const walk = seacOf([-107, 'callgsubr', 5, 5, 'rmoveto', 'endchar'], { globals: [program(50, -30, 65, 194, 'endchar')] });
    expect(walk).toStrictEqual({ width: 300, bounds: 'empty', events: [], seacs: [[50, -30, 65, 194]] });
  });

  it.each([
    ['no argument', []],
    ['one argument, a width', [7]],
    ['two arguments', [1, 2]],
    ['three arguments', [1, 2, 3]],
    ['six arguments', [1, 2, 3, 4, 5, 6]],
  ] as const)('reports nothing for an endchar with %s', (_, arguments_) => {
    const font = fontOf(program(...arguments_, 'endchar'));
    const seacs: Array<ReadonlyArray<number>> = [];
    const visitor: CharstringVisitor = {
      seac: (...values) => {
        seacs.push(values);
      },
    };
    const refused = refusal(font, 'glyph', visitor);
    expect(seacs).toStrictEqual([]);
    expect(refused === undefined ? 'accepted' : refused.kind).toBe(arguments_.length < 2 ? 'accepted' : 'invalid');
  });

  it('is refused as seac by a visitor that has no seac callback, with or without a width', () => {
    expect(refusal(fontOf(program(1, 2, 3, 4, 'endchar')), 'glyph', { moveTo: () => undefined })).toStrictEqual({ kind: 'seac', at: 4 });
    expect(refusal(fontOf(program(7, 1, 2, 3, 4, 'endchar')), 'glyph', { stem: () => undefined }, 'lenient')).toStrictEqual({ kind: 'seac', at: 5 });
  });
});

// 2^1023, and the adjacent doubles 2^1023 − 2^971 and 2^1023 − 2^970: added to 2^1023, the first gives the largest double and the second infinity (IEEE 754 round to nearest, ties to even). Each is an operator's result, which the walk takes as finite.
const HALF: Token = { raw: charstringPowerOfTwo(1023) };
const FITS: Token = { raw: [...charstringPowerOfTwo(1023), ...charstringPowerOfTwo(971), ...OPERATORS.sub] };
const PAST: Token = { raw: [...charstringPowerOfTwo(1023), ...charstringPowerOfTwo(970), ...OPERATORS.sub] };
const MAX = Number.MAX_VALUE;
const HALF_VALUE = 2 ** 1023;

// For each operator, the tokens before it, given the last argument, the operator, the tokens after it, and the bounds of the glyph when the argument is FITS.
const OVERFLOWS: ReadonlyArray<
  readonly [string, (last: Token) => ReadonlyArray<Token>, keyof typeof OPERATORS, ReadonlyArray<Token>, readonly [number, number, number, number]]
> = [
  ['rmoveto', last => [HALF, 0, 'rmoveto', last, 0], 'rmoveto', [0, 100, 'rlineto', 'endchar'], [MAX, 0, MAX, 100]],
  ['hmoveto', last => [HALF, 'hmoveto', last], 'hmoveto', [0, 100, 'rlineto', 'endchar'], [MAX, 0, MAX, 100]],
  ['vmoveto', last => [HALF, 'vmoveto', last], 'vmoveto', [100, 0, 'rlineto', 'endchar'], [0, MAX, 100, MAX]],
  ['rlineto', last => [0, 0, 'rmoveto', HALF, 0, 'rlineto', last, 0], 'rlineto', ['endchar'], [0, 0, MAX, 0]],
  ['vlineto', last => [0, 0, 'rmoveto', HALF, 'vlineto', last], 'vlineto', ['endchar'], [0, 0, 0, MAX]],
  ['the first control point of rrcurveto', last => [HALF, 0, 'rmoveto', last, 0, -100, 0, -100, 0], 'rrcurveto', ['endchar'], [HALF_VALUE, 0, MAX, 0]],
  ['the second control point of rrcurveto', last => [0, HALF, 'rmoveto', 0, 0, 0, last, 0, -100], 'rrcurveto', ['endchar'], [0, HALF_VALUE, 0, MAX]],
  ['the end of rrcurveto', last => [HALF, 0, 'rmoveto', 0, 0, 0, 0, last, 0], 'rrcurveto', ['endchar'], [HALF_VALUE, 0, MAX, 0]],
];

// The refusals of walks of glyph 1 with each kind of visitor, none, a path visitor that keeps every coordinate it is given, and skipBounds, and in the lenient mode, and the coordinates the path visitors were given.
const overflowWalks = (font: Font) => {
  const given: Array<number> = [];
  const path: CharstringVisitor = {
    moveTo: (...values) => given.push(...values),
    lineTo: (...values) => given.push(...values),
    curveTo: (...values) => given.push(...values),
  };
  return {
    refusals: [refusal(font), refusal(font, 'glyph', path), refusal(font, 'glyph', { skipBounds: true }), refusal(font, 'glyph', path, 'lenient')],
    given,
  };
};

describe('walkGlyph with points past what a double holds', () => {
  it.each(OVERFLOWS)(
    'walks %s to the largest double, and refuses it one double past, as invalid at the operator before any visitor is given it',
    (_, before, operator, after, bounds) => {
      const fits = fontOf(program(...before(FITS), operator, ...after));
      expect(walkGlyph(fits.table, fits.layout, 1).bounds).toStrictEqual(bounds);
      expect(overflowWalks(fits).refusals).toStrictEqual([undefined, undefined, undefined, undefined]);
      const past = overflowWalks(fontOf(program(...before(PAST), operator, ...after)));
      const at = program(...before(PAST)).length;
      expect(past.refusals).toStrictEqual([invalidAt(at), invalidAt(at), invalidAt(at), invalidAt(at)]);
      expect(past.given.filter(value => !Number.isFinite(value))).toStrictEqual([]);
    },
  );

  it('walks again, rather than reuse, a subroutine whose box moved to the point it is called again from leaves the doubles', () => {
    // The subroutine draws a line of 2^1023 to the right; called twice from the origin, its second line ends at infinity.
    const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', -107, 'callgsubr', 'endchar'), { globals: [program(HALF, 0, 'rlineto', 'return')] });
    const at = program(HALF, 0).length;
    expect([refusal(font, 'global'), refusal(font, 'global', { moveTo: () => undefined })]).toStrictEqual([invalidAt(at), invalidAt(at)]);
    // Called from the origin and then from 2^1023 to the left of it, the reused line ends at 0.
    const back = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', HALF, 'neg', 0, 'rmoveto', HALF, 'neg', 0, 'rmoveto', -107, 'callgsubr', 'endchar'), {
      globals: [program(HALF, 0, 'rlineto', 'return')],
    });
    const walk = walkGlyph(back.table, back.layout, 1);
    expect([walk.bounds, walk.reusable]).toStrictEqual([[-HALF_VALUE, 0, HALF_VALUE, 0], 1]);
  });

  it.each([
    // A subroutine that moves 2^1023 right and back, drawing nothing, called again from 2^1023: the first of its movetos ends at infinity.
    ['moves', program(HALF, 0, 'rmoveto', HALF, 'neg', 0, 'rmoveto', 'return'), program(HALF, 0).length],
    // A subroutine whose curve has its first control point 2^1023 right and its end back at the start, called again from 2^1023: that control point is at infinity, while every point the curve's box holds is finite.
    ['curves to a control point', program(HALF, 0, HALF, 'neg', 0, 0, 0, 'rrcurveto', 'return'), program(HALF, 0, HALF, 'neg', 0, 0, 0).length],
  ])('walks again, rather than reuse, a subroutine that %s past the doubles from the point it is called again from', (_, subroutine, at) => {
    const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', HALF, 0, 'rmoveto', -107, 'callgsubr', 0, 100, 'rlineto', 'endchar'), {
      globals: [subroutine],
    });
    expect([refusal(font, 'global'), refusal(font, 'global', { moveTo: () => undefined }), refusal(font, 'global', { skipBounds: true })]).toStrictEqual([
      invalidAt(at),
      invalidAt(at),
      invalidAt(at),
    ]);
  });

  it.each([509, 510, 511, 1023])('widens the box to the turning point of a curve whose control values reach 2^%i', exponent => {
    // The x control values 0, h, 0 and 0 turn at t = 1/3, where the curve reaches 4h/9: 0.4444444444444445·h as 3(1 − t)²t rounds. Past 2^509 the derivative's discriminant overflows unless the values are scaled.
    const h = { raw: charstringPowerOfTwo(exponent) };
    const font = fontOf(program(0, 0, 'rmoveto', h, 0, h, 'neg', 0, 0, 0, 'rrcurveto', 'endchar'));
    expect(walkGlyph(font.table, font.layout, 1).bounds).toStrictEqual([0, 0, 0.4444444444444445 * 2 ** exponent, 0]);
  });

  // The x arguments of a curve from x0 whose control points are x0 + 2^971, x0 − 3·2^971 and x0 − 12·2^971: from x0 = 2^1024 − 2^972, every point is a double, while its turning point evaluates to infinity.
  const CURVE = [
    { raw: charstringPowerOfTwo(971) },
    0,
    { raw: charstringPowerOfTwo(973) },
    'neg',
    0,
    { raw: charstringPowerOfTwo(971) },
    9,
    'mul',
    'neg',
    0,
  ] as const;
  const path: CharstringVisitor = { moveTo: () => undefined, lineTo: () => undefined, curveTo: () => undefined };

  it('refuses a curve whose turning point evaluates past the largest double as invalid at the curve, where the walk computes bounds', () => {
    const before = [HALF, { raw: charstringPowerOfTwo(972) }, 'sub', 'hmoveto', HALF, 'hmoveto', ...CURVE] as const;
    const font = fontOf(program(...before, 'rrcurveto', 'endchar'));
    const at = program(...before).length;
    expect([refusal(font), refusal(font, 'glyph', path), refusal(font, 'glyph', path, 'lenient'), refusal(font, 'glyph', { skipBounds: true })]).toStrictEqual([
      invalidAt(at),
      invalidAt(at),
      invalidAt(at),
      undefined,
    ]);
  });

  it('walks again, rather than reuse, a subroutine whose curve turns past the largest double from the point it is called again from', () => {
    // Called from the origin, the curve ends at −12·2^971; two hmovetos of 2^1023 and 2^1023 + 10·2^971 take the point to 2^1024 − 2^972.
    const font = fontOf(
      program(
        0,
        0,
        'rmoveto',
        -107,
        'callgsubr',
        HALF,
        'hmoveto',
        HALF,
        { raw: charstringPowerOfTwo(972) },
        5,
        'mul',
        'add',
        'hmoveto',
        -107,
        'callgsubr',
        'endchar',
      ),
      { globals: [program(...CURVE, 'rrcurveto', 'return')] },
    );
    const at = program(...CURVE).length;
    expect([refusal(font, 'global'), refusal(font, 'global', path), refusal(font, 'global', path, 'lenient')]).toStrictEqual([
      invalidAt(at),
      invalidAt(at),
      invalidAt(at),
    ]);
  });

  // 2^1023 − 2^972 and −5·2^969, from which a line of 2^1023 − 2^970 ends at 2^1023 − 2^972, so that the displacement a summary keeps is the rounded 2^1023 − 2^971.
  const NEAR = [HALF, { raw: charstringPowerOfTwo(972) }, 'sub'] as const;
  const DRIFT = [{ raw: charstringPowerOfTwo(969) }, 5, 'mul', 'neg'] as const;
  const LINE = program(PAST, 0, 'rlineto', 'return');

  it('walks again, rather than reuse, a subroutine whose rounded displacement would end past the largest double from the point it is called again from', () => {
    // Called again from 2^1023, the reused displacement ends at the largest double, and the line itself at infinity.
    const font = fontOf(program(...DRIFT, 0, 'rmoveto', -107, 'callgsubr', { raw: charstringPowerOfTwo(972) }, 0, 'rmoveto', -107, 'callgsubr', 'endchar'), {
      globals: [LINE],
    });
    const at = program(PAST, 0).length;
    expect([refusal(font, 'global'), refusal(font, 'global', { moveTo: () => undefined })]).toStrictEqual([invalidAt(at), invalidAt(at)]);
  });

  it('walks a glyph again without reuse, reporting its calls again, once a walk that reused a subroutine reaches a point past 2^1023', () => {
    // Called again from the origin, the reused line ends at 2^1023 − 2^971 and the line itself at 2^1023 − 2^970; a line of 2^1023 from there ends at the largest double in the walk that reuses, and at infinity in one that does not.
    const before = [...DRIFT, 0, 'rmoveto', -107, 'callgsubr', ...NEAR, 'neg', 0, 'rmoveto', -107, 'callgsubr', HALF, 0] as const;
    const font = fontOf(program(...before, 'rlineto', 'endchar'), { globals: [LINE] });
    const at = program(...before).length;
    const calls: Array<number> = [];
    expect([refusal(font, 'glyph', { call: ({ index }) => calls.push(index) }), refusal(font, 'glyph', { moveTo: () => undefined })]).toStrictEqual([
      invalidAt(at),
      invalidAt(at),
    ]);
    // Two calls in the walk that reuses, and two in the walk again.
    expect(calls).toStrictEqual([0, 0, 0, 0]);
  });

  it('refuses, in every walk, a control point a walk that reused a subroutine reaches at the largest double and one that reuses nothing past it', () => {
    // As above, the reused line ends at 2^1023 − 2^971 and the line itself at 2^1023 − 2^970; a first control point 2^1023 further is the largest double in the walk that reuses, and infinity in one that does not.
    const before = [...DRIFT, 0, 'rmoveto', -107, 'callgsubr', ...NEAR, 'neg', 0, 'rmoveto', -107, 'callgsubr', HALF, 0, HALF, 'neg', 0, 0, 0] as const;
    const font = fontOf(program(...before, 'rrcurveto', 'endchar'), { globals: [LINE] });
    const at = program(...before).length;
    expect([
      refusal(font, 'glyph', { skipBounds: true }),
      refusal(font, 'glyph', { skipBounds: true, moveTo: () => undefined }),
      refusal(font),
      refusal(font, 'glyph', { moveTo: () => undefined }),
    ]).toStrictEqual([invalidAt(at), invalidAt(at), invalidAt(at), invalidAt(at)]);
  });

  it('counts the steps of a glyph walked again as those of both walks', () => {
    // The line of 2^1022 starts at 2^1023 − 2^971 in the walk that reuses, so it walks the glyph again, and ends within the doubles in both.
    const font = fontOf(
      program(
        ...DRIFT,
        0,
        'rmoveto',
        -107,
        'callgsubr',
        ...NEAR,
        'neg',
        0,
        'rmoveto',
        -107,
        'callgsubr',
        { raw: charstringPowerOfTwo(1022) },
        0,
        'rlineto',
        'endchar',
      ),
      { globals: [LINE] },
    );
    expect([steps(font), steps(font, { moveTo: () => undefined })]).toStrictEqual([2045, 1168]);
    // The budget caps the steps of both walks together.
    expect(walkGlyph(font.table, font.layout, 1, {}, 2045).steps).toBe(2045);
    const overBudget = () => walkGlyph(font.table, font.layout, 1, {}, 2044);
    expect(overBudget).toThrow(CharstringRefusalError);
    expect(overBudget).toThrow(expect.objectContaining({ kind: 'steps' }));
  });

  it('checks a glyph walked again against its own step limit, not the steps the first walk took', () => {
    // Global subroutine 1 takes over 40,000 steps: the walk that reuses walks it once and reuses it at the second call, and the second walk walks it twice, which stays within the glyph's limit only when the first walk's steps are not counted against it.
    const font = fontOf(
      program(
        ...DRIFT,
        0,
        'rmoveto',
        -106,
        'callgsubr',
        -106,
        'callgsubr',
        -107,
        'callgsubr',
        ...NEAR,
        'neg',
        0,
        'rmoveto',
        -107,
        'callgsubr',
        { raw: charstringPowerOfTwo(1022) },
        0,
        'rlineto',
        'endchar',
      ),
      { globals: [LINE, program(...Array.from({ length: 20_320 }, () => [0, 'drop'] as const).flat(), 'return')] },
    );
    expect([refusal(font), refusal(font, 'glyph', { skipBounds: true }), refusal(font, 'glyph', { moveTo: () => undefined })]).toStrictEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

// The offset of a charstring's first byte in the CFF table.
const startOf = ({ table, layout }: Font, owner: CharstringOwner): number =>
  objectAt(table, owner.kind === 'glyph' ? layout.charStrings : owner.kind === 'global' ? layout.globalSubrs : owner.subrs, owner.index)[0];

// What a walk of glyph 1 that reports only hint masks and calls gives, each event's offsets counted from the start of the charstring it is in: its width, bounds, steps and reused walks, or the refusal that stopped it and the steps it took.
const planned = (font: Font, skipBounds: boolean, mode: CharstringMode = 'strict') => {
  const events: Array<string> = [];
  const at = (owner: CharstringOwner, offset: number): string => `${owner.kind} ${String(owner.index)} @${String(offset - startOf(font, owner))}`;
  try {
    const walk = walkGlyph(
      font.table,
      font.layout,
      1,
      {
        skipBounds,
        mask: (operator, owner, offset, bytes) => events.push(`${operator} in ${at(owner, offset)}: ${[...bytes].join(' ')}`),
        call: ({ owner, at: offset, operand, kind, index }) =>
          events.push(`${kind} ${String(index)} from ${at(owner, offset)}, operand ${operand === undefined ? 'none' : at(owner, operand[0])}`),
      },
      Number.POSITIVE_INFINITY,
      mode,
    );
    return { width: walk.width, bounds: walk.bounds, steps: walk.steps, reusable: walk.reusable, events };
  } catch (error) {
    if (error instanceof CharstringRefusalError) {
      return { refused: error.kind, offset: error.offset, steps: error.steps, events };
    }
    throw error;
  }
};

describe('walkGlyph with skipBounds', () => {
  it('takes the same steps, width, reused walks, hint masks and calls as a walk with bounds, and reports the bounds as empty', () => {
    // The glyph declares a stem, masks it, calls a subroutine that draws a curve, draws a line, calls the subroutine again in the same state, which reuses its walk, and draws an hvcurveto.
    const font = fontOf(
      program(
        7,
        1,
        2,
        'hstemhm',
        'hintmask',
        { raw: [0x80] },
        0,
        0,
        'rmoveto',
        -107,
        'callgsubr',
        10,
        'hlineto',
        -107,
        'callgsubr',
        1,
        2,
        3,
        4,
        5,
        'hvcurveto',
        'endchar',
      ),
      { globals: [program(1, 2, 3, 4, 5, 6, 'rrcurveto', 'return')] },
    );
    const events = ['hintmask in glyph 1 @4: 128', 'global 0 from glyph 1 @10, operand glyph 1 @9', 'global 0 from glyph 1 @14, operand glyph 1 @13'];
    expect(planned(font, false)).toStrictEqual({ width: 107, bounds: [0, 0, 36, 31], steps: 30, reusable: 1, events });
    expect(planned(font, true)).toStrictEqual({ width: 107, bounds: 'empty', steps: 30, reusable: 1, events });
  });

  it('reports the bounds of a glyph that uses random as undetermined', () => {
    const font = fontOf(program(0, 0, 'rmoveto', 'random', 'drop', 10, 'hlineto', 'endchar'));
    expect([planned(font, false).bounds, planned(font, true).bounds]).toStrictEqual(['undetermined', 'undetermined']);
  });

  describe('properties', () => {
    // Adobe Technical Note #5177, 4.1: each path operator with the argument counts its pattern allows, and rrcurveto with 5, which it does not.
    const PATHS = [
      ['rlineto', [2, 4, 6]],
      ['hlineto', [1, 2, 3]],
      ['vlineto', [1, 2, 3]],
      ['rrcurveto', [6, 12, 5]],
      ['rcurveline', [8, 14]],
      ['rlinecurve', [8, 10]],
      ['hhcurveto', [4, 5, 8, 9]],
      ['vvcurveto', [4, 5, 8, 9]],
      ['hvcurveto', [4, 5, 8, 9]],
      ['vhcurveto', [4, 5, 8, 9]],
      ['hflex', [7]],
      ['flex', [13]],
      ['hflex1', [9]],
      ['flex1', [11]],
    ] as const;
    const path = fc.constantFrom(...PATHS).chain(([name, counts]) =>
      fc
        .constantFrom(...counts)
        .chain(count => fc.array(fc.integer({ min: -500, max: 500 }), { minLength: count, maxLength: count }))
        .map((values): Array<Token> => [...values, name]),
    );
    const random: Array<Token> = ['random', 'drop'];
    const hintmask: Array<Token> = ['hintmask', { raw: [0xff] }];
    // Up to three global subroutines, each drawing and then calling the one after it or returning, and a glyph that declares up to eight stems, moves in three cases of four, and then draws, masks and calls them, rarely using random.
    const generated = fc
      .record({
        globals: fc.array(fc.record({ paths: fc.array(path, { maxLength: 3 }), next: fc.boolean() }), { minLength: 1, maxLength: 3 }),
        width: fc.option(fc.integer({ min: -300, max: 300 }), { nil: undefined }),
        stems: fc.integer({ min: 0, max: 8 }),
        moves: fc.nat({ max: 3 }).map(roll => roll > 0),
        body: fc.array(
          fc.oneof(
            { arbitrary: path, weight: 4 },
            { arbitrary: fc.integer({ min: 0, max: 2 }), weight: 4 },
            { arbitrary: fc.constant(random), weight: 1 },
            { arbitrary: fc.constant(hintmask), weight: 1 },
          ),
          { maxLength: 8 },
        ),
        mode: fc.constantFrom('strict' as const, 'lenient' as const),
      })
      .map(({ globals, width, stems, moves, body, mode }) => {
        const call = (index: number): Array<Token> => [Math.min(index, globals.length - 1) - 107, 'callgsubr'];
        const font = fontOf(
          program(
            ...(width === undefined ? [] : [width]),
            ...ones(stems),
            ...(stems === 0 ? [] : ['hstemhm' as const]),
            ...(moves ? [0, 0, 'rmoveto' as const] : []),
            ...body.flatMap(piece => (typeof piece === 'number' ? call(piece) : piece)),
            'endchar',
          ),
          {
            globals: globals.map(({ paths, next }, index) =>
              program(...paths.flat(), ...(next && index + 1 < globals.length ? call(index + 1) : []), 'return'),
            ),
          },
        );
        return { font, mode };
      });

    it('walks a glyph as a walk with bounds does, refusals included, and reports the bounds as empty unless they are undetermined', async () => {
      await fc.assert(
        fc.property(generated, ({ font, mode }) => {
          const full = planned(font, false, mode);
          const expected = 'bounds' in full && full.bounds !== 'undetermined' ? { ...full, bounds: 'empty' } : full;
          expect(planned(font, true, mode)).toStrictEqual(expected);
        }),
      );
    });
  });
});

describe('cffGlyphWalks', () => {
  const font = fontOf(program(10, -20, 'rmoveto', 990, 1020, 'rlineto', 'endchar'));

  it('gives bounds in ems, empty for a glyph that draws nothing, and nothing past the glyphs or for a glyph whose walk is refused, with why', () => {
    const walks = cffGlyphWalks(font.table, font.layout, 2000);
    expect([walks.bounds(1), walks.bounds(0), walks.bounds(2), walks.bounds(-1), walks.bounds(0.5)]).toStrictEqual([
      [0.005, -0.01, 0.5, 0.5],
      'empty',
      undefined,
      undefined,
      undefined,
    ]);
    expect([walks.refusal(1), walks.refusal(0), walks.refusal(2)]).toStrictEqual([undefined, undefined, undefined]);
    const brokenFont = fontOf(program(0, 0, 'rmoveto', 1, 2, 3, 'rlineto', 'endchar'));
    const broken = cffGlyphWalks(brokenFont.table, brokenFont.layout, 1000);
    expect(broken.bounds(1)).toBeUndefined();
    expect(broken.refusal(1)).toMatchObject({ kind: 'invalid', offset: objectAt(brokenFont.table, brokenFont.layout.charStrings, 1)[0] + 6 });
    const seac = fontOf(program(0, 0, 'rmoveto', 1, 2, 3, 4, 'endchar'));
    expect(cffGlyphWalks(seac.table, seac.layout, 1000).refusal(1)).toMatchObject({
      kind: 'seac',
      offset: objectAt(seac.table, seac.layout.charStrings, 1)[0] + 7,
    });
  });

  it('gives the offset of the first call whose subroutine number the charstring computes, and nothing for one written just before its call', () => {
    const globals = [program(1, 'hlineto', 'return')];
    // −107 written before the call, then −108 + 1 computed, then a number pushed before a drop.
    const font = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', -108, 1, 'add', 'callgsubr', -107, 0, 'drop', 'callgsubr', 'endchar'), { globals });
    const glyph = objectAt(font.table, font.layout.charStrings, 1)[0];
    const walks = cffGlyphWalks(font.table, font.layout, 1000);
    expect([walks.computedCall(1), walks.computedCall(0), walks.computedCall(2), walks.refusal(1)]).toStrictEqual([
      glyph + 10,
      undefined,
      undefined,
      undefined,
    ]);
    const literal = fontOf(program(0, 0, 'rmoveto', -107, 'callgsubr', 'endchar'), { globals });
    expect(cffGlyphWalks(literal.table, literal.layout, 1000).computedCall(1)).toBeUndefined();
    const refused = fontOf(program(0, 0, 'rmoveto', -108, 1, 'add', 'callgsubr', 1, 2, 3, 'rlineto', 'endchar'), { globals });
    expect(cffGlyphWalks(refused.table, refused.layout, 1000).computedCall(1)).toBeUndefined();
  });

  it('gives a box of 16 ems and nothing for one wider or taller', () => {
    expect(cffGlyphWalks(wide(16_000, 16_000).table, wide(16_000, 16_000).layout, 1000).bounds(1)).toStrictEqual([0, 0, 16, 16]);
    expect(cffGlyphWalks(wide(16_001, 0).table, wide(16_001, 0).layout, 1000).bounds(1)).toBeUndefined();
    expect(cffGlyphWalks(wide(0, 16_001).table, wide(0, 16_001).layout, 1000).bounds(1)).toBeUndefined();
  });

  it('gives a box whose edges lie within 16 ems of the origin and nothing for one with an edge one unit further, or wider or taller than 16 ems within them', () => {
    expect([
      boundsOf(15_000, 15_000, 1000, 1000),
      boundsOf(-16_000, -16_000, 1000, 1000),
      boundsOf(15_001, 0, 1000, 1000),
      boundsOf(0, 15_001, 1000, 1000),
      boundsOf(-16_001, 0, 1000, 1000),
      boundsOf(0, -16_001, 1000, 1000),
      boundsOf(-8000, -8000, 16_000, 16_000),
      boundsOf(-8000, 0, 16_001, 0),
      boundsOf(0, -8000, 0, 16_001),
    ]).toStrictEqual([[15, 15, 16, 16], [-16, -16, -15, -15], undefined, undefined, undefined, undefined, [-8, -8, 8, 8], undefined, undefined]);
  });

  it('gives nothing for a glyph that uses random', () => {
    const random = fontOf(program(0, 0, 'rmoveto', 'random', 0, 'rlineto', 'endchar'));
    expect(cffGlyphWalks(random.table, random.layout, 1000).bounds(1)).toBeUndefined();
  });
});
