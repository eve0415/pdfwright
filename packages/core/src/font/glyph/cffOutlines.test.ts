import type { SyntheticCffGlyph, SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { CffOutlines } from './cffOutlines.ts';
import type { GlyphPath } from './glyphPath.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { dictNumber, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { checkCffTable, objectAt } from '../cff/cffTable.ts';
import { CharstringRefusalError } from '../cff/charstring.ts';

import { readCffOutlines } from './cffOutlines.ts';
import { CLOSE, CUBIC, LINE, MOVE } from './glyphPath.ts';

// Adobe Technical Note #5177, Appendix A: the Type 2 operators these charstrings use.
const OPERATORS = { rlineto: [5], rrcurveto: [8], endchar: [14], rmoveto: [21] } as const;

// A Type 2 charstring of integer operands and named operators; dictNumber writes an integer within ±32767 in the encoding Type 2 shares with CFF DICTs.
const charstring = (...tokens: ReadonlyArray<number | keyof typeof OPERATORS>): Array<number> =>
  tokens.flatMap(token => (typeof token === 'number' ? dictNumber(token) : [...OPERATORS[token]]));

// The FontMatrix operator (12 7) of a DICT with its six operands.
const fontMatrix = (matrix: ReadonlyArray<number>): Array<number> => [...matrix.flatMap(dictNumber), 12, 7];

const path = (verbs: ReadonlyArray<number>, points: ReadonlyArray<number>): GlyphPath => ({ verbs: Uint8Array.from(verbs), points: Float64Array.from(points) });

// The rectangle syntheticCffTable draws for a box: a moveto to its lower left corner and four lines around it, counterclockwise.
const boxPath = (x0: number, y0: number, x1: number, y1: number): GlyphPath =>
  path([MOVE, LINE, LINE, LINE, LINE, CLOSE], [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]);

const outlinesOf = (options: Omit<SyntheticCffOptions, 'name' | 'characters'>): CffOutlines =>
  readCffOutlines(syntheticCffTable({ name: 'Test', characters: [], ...options }).bytes);

const NOTDEF = { advance: 300, box: [0, 0, 100, 200] } as const satisfies SyntheticCffGlyph;

// The offset in the CFF table of the endchar that closes a glyph's charstring, its last byte.
const endcharOf = (glyphs: ReadonlyArray<SyntheticCffGlyph>, glyph: number): number => {
  const { bytes } = syntheticCffTable({ name: 'Test', characters: [], glyphs });
  return objectAt(bytes, checkCffTable(bytes, glyphs.length).charStrings, glyph)[1] - 1;
};

// Two contours: a line and a cubic, then a moveto that closes the first contour, and a line closed by endchar.
const TWO_CONTOURS = charstring(500, 10, 20, 'rmoveto', 30, 0, 'rlineto', 10, 10, 20, 30, 0, 40, 'rrcurveto', 50, 60, 'rmoveto', 0, 70, 'rlineto', 'endchar');
const TWO_CONTOURS_PATH = path([MOVE, LINE, CUBIC, CLOSE, MOVE, LINE, CLOSE], [10, 20, 40, 20, 50, 30, 70, 60, 70, 100, 120, 160, 120, 230]);
const ONE_LINE = charstring(250, -5, 7, 'rmoveto', 100, -50, 'rlineto', 'endchar');
const ONE_LINE_PATH = path([MOVE, LINE, CLOSE], [-5, 7, 95, -43]);

describe('readCffOutlines', () => {
  it('draws the whole path and advance of each glyph of a name-keyed program', () => {
    const cff = outlinesOf({ glyphs: [NOTDEF, { advance: 500, data: TWO_CONTOURS }, { advance: 250, data: ONE_LINE }] });
    expect([0, 1, 2].map(glyph => cff.outline(glyph))).toStrictEqual([
      { path: boxPath(0, 0, 100, 200), advance: 300, matrix: [0.001, 0, 0, 0.001, 0, 0] },
      { path: TWO_CONTOURS_PATH, advance: 500, matrix: [0.001, 0, 0, 0.001, 0, 0] },
      { path: ONE_LINE_PATH, advance: 250, matrix: [0.001, 0, 0, 0.001, 0, 0] },
    ]);
    expect([cff.glyphCount, cff.layout.keying]).toStrictEqual([3, 'name']);
  });

  it('draws the whole path and advance of each glyph of a CID-keyed program', () => {
    const cff = outlinesOf({
      glyphs: [NOTDEF, { advance: 250, cid: 40, data: ONE_LINE }, { advance: 500, cid: 7, data: TWO_CONTOURS }],
      keying: { kind: 'cid', fontDicts: [{}] },
    });
    expect([0, 1, 2].map(glyph => cff.outline(glyph))).toStrictEqual([
      { path: boxPath(0, 0, 100, 200), advance: 300, matrix: [0.001, 0, 0, 0.001, 0, 0] },
      { path: ONE_LINE_PATH, advance: 250, matrix: [0.001, 0, 0, 0.001, 0, 0] },
      { path: TWO_CONTOURS_PATH, advance: 500, matrix: [0.001, 0, 0, 0.001, 0, 0] },
    ]);
    expect([cff.layout.keying, cff.charset.kind === 'charset' ? [cff.charset.glyphOf(40), cff.charset.glyphOf(7)] : cff.charset.kind]).toStrictEqual([
      'cid',
      [1, 2],
    ]);
  });

  it('accepts a glyph index from 0 to glyphCount − 1 and refuses one past either end or a fraction', () => {
    const cff = outlinesOf({ glyphs: [NOTDEF, { advance: 500, data: TWO_CONTOURS }, { advance: 250, data: ONE_LINE }] });
    expect([cff.outline(0).path, cff.outline(2).path]).toStrictEqual([boxPath(0, 0, 100, 200), ONE_LINE_PATH]);
    for (const glyph of [-1, 3, 1.5]) {
      expect(() => cff.outline(glyph)).toThrow(CharstringRefusalError);
      expect(() => cff.outline(glyph)).toThrow(expect.objectContaining({ kind: 'invalid', steps: 0 }));
    }
  });
});

describe('a program with a fault no outline depends on', () => {
  it('is drawn as the program without it', () => {
    const glyphs = [NOTDEF, { advance: 500, data: TWO_CONTOURS }, { advance: 250, data: ONE_LINE }] as const satisfies Array<SyntheticCffGlyph>;
    const { bytes, layout } = syntheticCffTable({ name: 'Test', characters: [], glyphs, extraDict: { top: [139, 12, 5, 139, 139, 5], private: [22] } });
    // The header offSize is 0 and the SID of glyph 2 is past the last string, beside a FontBBox of two operands and a reserved byte in the Private DICT.
    bytes[3] = 0;
    bytes.set([0xff, 0xff], layout.charset + 3);
    const cff = readCffOutlines(bytes);
    const clean = outlinesOf({ glyphs });
    expect([0, 1, 2].map(glyph => cff.outline(glyph))).toStrictEqual([0, 1, 2].map(glyph => clean.outline(glyph)));
  });
});

describe('the FontMatrix', () => {
  const glyphs = [NOTDEF, { advance: 500, box: [10, 20, 30, 40] }] as const satisfies Array<SyntheticCffGlyph>;
  const top = [0.5, 0, 0.25, 2, 5, -3] as const;

  it('is the Top DICT matrix of a name-keyed program, its only Font DICT not applied twice', () => {
    expect(outlinesOf({ glyphs, extraDict: { top: fontMatrix(top) } }).outline(1).matrix).toStrictEqual([0.5, 0, 0.25, 2, 5, -3]);
  });

  it('is the Top DICT matrix of a CID-keyed program whose Font DICT has none', () => {
    const cff = outlinesOf({ glyphs, keying: { kind: 'cid', fontDicts: [{}] }, extraDict: { top: fontMatrix(top) } });
    expect(cff.outline(1).matrix).toStrictEqual([0.5, 0, 0.25, 2, 5, -3]);
  });

  it('is the Font DICT matrix alone when the Top DICT has none', () => {
    const cff = outlinesOf({ glyphs, keying: { kind: 'cid', fontDicts: [{ fontMatrix: [2, 0, 1, 4, 0, 0] }] } });
    expect(cff.outline(1).matrix).toStrictEqual([2, 0, 1, 4, 0, 0]);
  });

  it('is the Font DICT matrix followed by the Top DICT matrix when both are present', () => {
    // [2 0 1 2 8 4] × [0.5 0 0 0.25 1 3] = [1 0 0.5 0.5 5 4]; the product in the other order is [1 0 0.25 0.5 13 10].
    const cff = outlinesOf({
      glyphs,
      keying: { kind: 'cid', fontDicts: [{ fontMatrix: [2, 0, 1, 2, 8, 4] }] },
      extraDict: { top: fontMatrix([0.5, 0, 0, 0.25, 1, 3]) },
    });
    expect(cff.outline(1).matrix).toStrictEqual([1, 0, 0.5, 0.5, 5, 4]);
  });

  it('is [0.001 0 0 0.001 0 0] when neither DICT has one', () => {
    expect([outlinesOf({ glyphs }).outline(1).matrix, outlinesOf({ glyphs, keying: { kind: 'cid', fontDicts: [{}] } }).outline(1).matrix]).toStrictEqual([
      [0.001, 0, 0, 0.001, 0, 0],
      [0.001, 0, 0, 0.001, 0, 0],
    ]);
  });

  it.each([0, 3] as const)('is the matrix of the Font DICT that FDSelect format %i selects for the glyph', fdSelect => {
    const cff = outlinesOf({
      glyphs: [NOTDEF, { advance: 500, box: [10, 20, 30, 40] }, { advance: 500, box: [10, 20, 30, 40], fd: 1 }, { advance: 500, box: [10, 20, 30, 40] }],
      keying: { kind: 'cid', fontDicts: [{ fontMatrix: [2, 0, 0, 4, 0, 0] }, { fontMatrix: [1, 0, 0.5, 1, 0, 0] }], fdSelect },
    });
    expect([1, 2, 3].map(glyph => cff.outline(glyph).matrix)).toStrictEqual([
      [2, 0, 0, 4, 0, 0],
      [1, 0, 0.5, 1, 0, 0],
      [2, 0, 0, 4, 0, 0],
    ]);
  });
});

describe('seac', () => {
  // StandardEncoding gives code 65 to A (SID 34) and code 194 to acute (SID 125); code 200 names dieresis, and code 1 names nothing.
  const base = { advance: 600, sid: 34, data: charstring(600, 0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 200, 'rlineto', 'endchar') } as const;
  const accent = {
    advance: 300,
    sid: 125,
    data: charstring(300, 10, 300, 'rmoveto', 40, 50, 'rlineto', 0, 10, 10, 10, 10, 0, 'rrcurveto', 'endchar'),
  } as const;
  const composite = (bchar: number, achar: number): SyntheticCffGlyph => ({
    advance: 700,
    sid: 171,
    data: charstring(700, 5, 5, 'rmoveto', 1, 0, 'rlineto', 20, 30, bchar, achar, 'endchar'),
  });

  it("draws the glyph's own path, then the accent moved by (adx, ady), then the base", () => {
    const cff = outlinesOf({ glyphs: [NOTDEF, base, accent, composite(65, 194)] });
    expect(cff.outline(3)).toStrictEqual({
      path: path(
        [MOVE, LINE, CLOSE, MOVE, LINE, CUBIC, CLOSE, MOVE, LINE, LINE, CLOSE],
        [5, 5, 6, 5, 30, 330, 70, 380, 70, 390, 80, 400, 90, 400, 0, 0, 100, 0, 100, 200],
      ),
      advance: 700,
      matrix: [0.001, 0, 0, 0.001, 0, 0],
    });
  });

  it.each([
    ['an accent', 65, 200],
    ['a base', 200, 194],
    ['an accent code StandardEncoding leaves undefined', 65, 1],
    ['a base code StandardEncoding leaves undefined', 1, 194],
  ])('refuses a seac naming %s the font lacks', (_, bchar, achar) => {
    const glyphs = [NOTDEF, base, accent, composite(bchar, achar)];
    const cff = outlinesOf({ glyphs });
    expect(() => cff.outline(3)).toThrow(CharstringRefusalError);
    // The composite's walk takes 12 steps and stops at its endchar.
    expect(() => cff.outline(3)).toThrow(expect.objectContaining({ kind: 'seac', offset: endcharOf(glyphs, 3), steps: 12 }));
  });

  it('refuses a seac inside a seac accent, whose own characters the font has', () => {
    const nested = { advance: 300, sid: 125, data: charstring(300, 0, 0, 65, 65, 'endchar') };
    const glyphs = [NOTDEF, base, nested, composite(65, 194)];
    const cff = outlinesOf({ glyphs });
    expect(cff.outline(2).path).toStrictEqual(path([MOVE, LINE, LINE, CLOSE, MOVE, LINE, LINE, CLOSE], [0, 0, 100, 0, 100, 200, 0, 0, 100, 0, 100, 200]));
    expect(() => cff.outline(3)).toThrow(CharstringRefusalError);
    // The accent's walk of 6 steps follows the composite's 12, and the refusal is at the accent's endchar.
    expect(() => cff.outline(3)).toThrow(expect.objectContaining({ kind: 'seac', offset: endcharOf(glyphs, 2), steps: 18 }));
  });

  it('refuses a seac inside a seac base, whose own characters the font has', () => {
    const nested = { advance: 600, sid: 34, data: charstring(600, 0, 0, 194, 194, 'endchar') };
    const cff = outlinesOf({ glyphs: [NOTDEF, nested, accent, composite(65, 194)] });
    expect(cff.outline(1).path).toStrictEqual(
      path([MOVE, LINE, CUBIC, CLOSE, MOVE, LINE, CUBIC, CLOSE], [10, 300, 50, 350, 50, 360, 60, 370, 70, 370, 10, 300, 50, 350, 50, 360, 60, 370, 70, 370]),
    );
    expect(() => cff.outline(3)).toThrow(CharstringRefusalError);
    expect(() => cff.outline(3)).toThrow(expect.objectContaining({ kind: 'seac' }));
  });

  it('refuses a seac in a CID-keyed program', () => {
    const cff = outlinesOf({ glyphs: [NOTDEF, { advance: 600, data: base.data }, composite(1, 2)], keying: { kind: 'cid', fontDicts: [{}] } });
    expect(() => cff.outline(2)).toThrow(CharstringRefusalError);
    expect(() => cff.outline(2)).toThrow(expect.objectContaining({ kind: 'seac' }));
  });
});

describe('the steps of an outline', () => {
  // Glyph 1 draws a line in 8 steps, its width, a rmoveto and a rlineto of two numbers each and an endchar; glyph 2 pushes and drops 1,000 numbers after the line, 2,007 steps; glyphs 3 and 4 are seacs of 5 steps of their own, of both and of a character the font lacks.
  const line = charstring(0, 0, 'rmoveto', 100, 0, 'rlineto');
  const cff = outlinesOf({
    glyphs: [
      NOTDEF,
      { advance: 0, sid: 34, data: [...charstring(0), ...line, ...charstring('endchar')] },
      { advance: 0, sid: 125, data: [...line, ...Array.from({ length: 1000 }, () => [139, 12, 18]).flat(), ...charstring('endchar')] },
      { advance: 0, sid: 171, data: charstring(0, 0, 65, 194, 'endchar') },
      { advance: 0, sid: 172, data: charstring(0, 0, 65, 200, 'endchar') },
    ],
  });
  const stepsOf = (glyph: number, budget?: number): { readonly steps: number; readonly refused?: unknown } => {
    const work = { points: 0, components: 0, steps: 0 };
    try {
      cff.outline(glyph, work, budget);
      return { steps: work.steps };
    } catch (error) {
      return { steps: work.steps, refused: error instanceof CharstringRefusalError ? error.kind : error };
    }
  };

  it('are added to the work, those of the glyphs a seac composes and of a glyph that is refused included', () => {
    expect([1, 2, 3, 4].map(glyph => stepsOf(glyph))).toStrictEqual([{ steps: 8 }, { steps: 2007 }, { steps: 2020 }, { steps: 5, refused: 'seac' }]);
  });

  it('stop at the step past the budget, which the glyphs a seac composes share', () => {
    expect([2020, 2019, 2012, 5, 4].map(budget => stepsOf(3, budget))).toStrictEqual([
      { steps: 2020 },
      { steps: 2020, refused: 'steps' },
      { steps: 2013, refused: 'steps' },
      { steps: 6, refused: 'steps' },
      { steps: 5, refused: 'steps' },
    ]);
  });

  it('are added when the path passes a limit of its own', () => {
    // Each call draws 8 curves, 24 points, in 52 steps: the call's two, the 48 numbers, the rrcurveto and the return. After the moveto's point and 2,730 calls the path holds 65,521 points, and the sixth curve of the next call passes 65,536.
    const curves = [...Array.from({ length: 48 }, () => 140), 8, 11];
    const many = outlinesOf({
      glyphs: [NOTDEF, { advance: 0, data: [...charstring(0, 0, 'rmoveto'), ...Array.from({ length: 3000 }, () => [32, 29]).flat(), 14] }],
      globalSubrs: [curves],
    });
    const work = { points: 0, components: 0, steps: 0 };
    expect(() => many.outline(1, work)).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
    expect(work).toStrictEqual({ points: 0, components: 0, steps: 3 + 2730 * 52 + 51 });
  });
});

describe('the built-in encoding', () => {
  it('maps each code of a name-keyed program to its glyph, supplements included, and reads it once', () => {
    const cff = outlinesOf({
      glyphs: [NOTDEF, { advance: 500, box: [0, 0, 10, 10], sid: 34 }, { advance: 500, box: [0, 0, 20, 20] }, { advance: 500, box: [0, 0, 30, 30] }],
      keying: { kind: 'name', encoding: [0x43, 0x41, 0x42], supplements: [[0x5a, 34]] },
    });
    const glyphs = new Uint16Array(256);
    glyphs[0x43] = 1;
    glyphs[0x41] = 2;
    glyphs[0x42] = 3;
    glyphs[0x5a] = 1;
    const encoding = cff.encoding();
    expect(encoding).toStrictEqual({ kind: 'encoding', glyphs });
    expect(cff.encoding()).toBe(encoding);
  });

  it('is undefined for a CID-keyed program', () => {
    expect(outlinesOf({ glyphs: [NOTDEF, { advance: 500, box: [0, 0, 10, 10] }], keying: { kind: 'cid', fontDicts: [{}] } }).encoding()).toBeUndefined();
  });

  it('is the refusal of a predefined Expert charset, and that of the predefined Expert encoding over a charset it reads', () => {
    const glyphs = [NOTDEF, { advance: 500, box: [0, 0, 10, 10] }] as const satisfies Array<SyntheticCffGlyph>;
    const expertCharset = outlinesOf({ glyphs, predefinedCharset: 1 });
    const expertEncoding = outlinesOf({ glyphs, keying: { kind: 'name', encoding: 'expert' } });
    expect(expertCharset.charset.kind).toBe('predefined-expert');
    expect(expertCharset.encoding()).toBe(expertCharset.charset);
    expect(expertEncoding.charset.kind).toBe('charset');
    expect(expertEncoding.encoding()).toMatchObject({ kind: 'predefined-expert' });
  });

  it('is the ParseError of a damaged Encoding, returned rather than thrown, the same one on every call', () => {
    const table = syntheticCffTable({
      name: 'Test',
      characters: [],
      glyphs: [NOTDEF, { advance: 500, box: [0, 0, 10, 10] }, { advance: 500, box: [0, 0, 20, 20] }],
      keying: { kind: 'name', encoding: [0x41, 0x42] },
    });
    // Format 2 is neither of the two formats an Encoding may have (Adobe Technical Note #5176, 12).
    const bytes = table.bytes.slice();
    bytes[table.layout.auxiliary] = 2;
    const cff = readCffOutlines(bytes);
    const encoding = cff.encoding();
    expect(encoding).toBeInstanceOf(ParseError);
    expect(encoding).toMatchObject({ reason: 'font-invalid', offset: table.layout.auxiliary });
    expect(cff.encoding()).toBe(encoding);
  });
});

describe('the lenient charstring walk', () => {
  it.each([
    ['a glyph charstring that ends without endchar, ending it there', charstring(250, -5, 7, 'rmoveto', 100, -50, 'rlineto'), ONE_LINE_PATH, 250],
    [
      'a line drawn before the first moveto, starting its contour at the origin',
      charstring(100, -50, 'rlineto', 'endchar'),
      path([MOVE, LINE, CLOSE], [0, 0, 100, -50]),
      0,
    ],
    [
      'a moveto of three arguments before the width is read, by its last two and the width',
      charstring(250, 99, -5, 7, 'rmoveto', 100, -50, 'rlineto', 'endchar'),
      ONE_LINE_PATH,
      250,
    ],
    [
      'movetos with an argument to spare after the width is read, by their last ones',
      charstring(250, 0, 0, 'rmoveto', 99, -5, 7, 'rmoveto', 100, -50, 'rlineto', 'endchar'),
      ONE_LINE_PATH,
      250,
    ],
    [
      // The hstem (1) declares seven stems and the hintmask (19) an eighth beside the spare 9, so its mask is one byte, the 5; a ninth stem would make it two.
      'stem hints with an argument to spare, by the pairs after it',
      [
        ...charstring(250),
        ...charstring(...Array.from({ length: 14 }, () => 1)),
        1,
        ...charstring(9, 1, 1),
        19,
        5,
        ...charstring(-5, 7, 'rmoveto', 100, -50, 'rlineto', 'endchar'),
      ],
      ONE_LINE_PATH,
      250,
    ],
    [
      'an hvcurveto of 4n + 3 arguments, by four after the first two',
      [...charstring(0, 0, 'rmoveto', 98, 99, 1, 2, 3, 4, 97), 31, 14],
      path([MOVE, CUBIC, CLOSE], [0, 0, 1, 0, 3, 3, 3, 7]),
      0,
    ],
    [
      'an rrcurveto of 6n + 1 arguments, by the first six',
      [...charstring(0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 97, 'rrcurveto', 'endchar')],
      path([MOVE, CUBIC, CLOSE], [0, 0, 1, 2, 4, 6, 9, 12]),
      0,
    ],
    [
      'an hmoveto and a vmoveto with an argument to spare, by their last one',
      [...charstring(250, 0, 0, 'rmoveto', 99, -5), 22, ...charstring(98, 7), 4, ...charstring(100, -50, 'rlineto', 'endchar')],
      ONE_LINE_PATH,
      250,
    ],
    [
      'an hhcurveto of 4n + 2 arguments, by the last four',
      [...charstring(0, 0, 'rmoveto', 98, 99, 1, 2, 3, 4), 27, 14],
      path([MOVE, CUBIC, CLOSE], [0, 0, 1, 0, 3, 3, 7, 3]),
      0,
    ],
    [
      // The first of the five it uses, 5, moves the first control point across the curve.
      'a vvcurveto of 4n + 3 arguments, by the last five',
      [...charstring(0, 0, 'rmoveto', 98, 99, 5, 1, 2, 3, 4), 26, 14],
      path([MOVE, CUBIC, CLOSE], [0, 0, 5, 1, 7, 4, 7, 8]),
      0,
    ],
    [
      'an rcurveline of 6n + 3 arguments, by all but the last',
      [...charstring(0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 7, 8, 97), 24, 14],
      path([MOVE, CUBIC, LINE, CLOSE], [0, 0, 1, 2, 4, 6, 9, 12, 16, 20]),
      0,
    ],
    [
      'an hflex of eight arguments, by the first seven',
      [...charstring(0, 0, 'rmoveto', 1, 2, 3, 4, 5, 6, 7, 97), 12, 34, 14],
      path([MOVE, CUBIC, CUBIC, CLOSE], [0, 0, 1, 0, 3, 3, 7, 3, 12, 3, 18, 0, 25, 0]),
      0,
    ],
    [
      // hstem (1), then rlineto, hlineto (6), rrcurveto, hhcurveto (27) and hvcurveto (31).
      'nothing for a stem hint, line or curve operator with too few arguments for one stem, line or curve',
      [
        ...charstring(250),
        1,
        ...charstring(-5, 7, 'rmoveto', 'rlineto'),
        6,
        ...charstring(1, 2, 3, 4, 5, 'rrcurveto', 1, 2, 3),
        27,
        ...charstring(1, 2, 3),
        31,
        ...charstring(100, -50, 'rlineto', 'endchar'),
      ],
      ONE_LINE_PATH,
      250,
    ],
  ] as const)('draws %s', (_, data, expected, advance) => {
    const cff = outlinesOf({ glyphs: [NOTDEF, { advance, data }] });
    expect(cff.outline(1)).toStrictEqual({ path: expected, advance, matrix: [0.001, 0, 0, 0.001, 0, 0] });
  });
});
