import type { SyntheticCffGlyph, SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { dictNumber, syntheticCff } from '../../testing/syntheticCff.ts';
import { i16, syntheticTrueType, u16 } from '../../testing/syntheticTrueType.ts';
import { readCffOutlines } from '../glyph/cffOutlines.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// Adobe Technical Note #5177, Appendix A: the Type 2 operators these charstrings use.
const OPERATORS = {
  rlineto: [5],
  rrcurveto: [8],
  endchar: [14],
  hstemhm: [18],
  hintmask: [19],
  rmoveto: [21],
  random: [12, 23],
  flex: [12, 35],
} as const;

// A Type 2 charstring of integer operands, named operators and, after `hintmask`, the mask bytes given as one-element arrays; dictNumber writes an integer within ±32767 in the encoding Type 2 shares with CFF DICTs.
const charstring = (...tokens: ReadonlyArray<number | keyof typeof OPERATORS | readonly [number]>): Array<number> =>
  tokens.flatMap(token => (typeof token === 'number' ? dictNumber(token) : typeof token === 'string' ? [...OPERATORS[token]] : [...token]));

const trueTypeOf = (glyphs: ReadonlyArray<SyntheticGlyph>): OpenTypeFont =>
  parseOpenTypeFont(syntheticTrueType({ name: 'Outlines', unitsPerEm: 1000, glyphs, characters: [[0x41, 1]] }));

const cffOf = (glyphs: ReadonlyArray<SyntheticCffGlyph>, options: Partial<SyntheticCffOptions> = {}): OpenTypeFont =>
  parseOpenTypeFont(syntheticCff({ name: 'Outlines', unitsPerEm: 1000, glyphs, characters: [[0x41, 1]], ...options }));

// The class and reason of the error a glyphOutline call throws, the class compared by identity; any other outcome fails the test.
const refusal = (font: OpenTypeFont, glyph: number): readonly [unknown, unknown] => {
  try {
    font.glyphOutline(glyph);
  } catch (error) {
    if (error instanceof Error && 'reason' in error) {
      return [error.constructor, error.reason];
    }
    throw error;
  }
  throw new Error('the call did not throw');
};

const SQUARE = charstring(0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', -100, 0, 'rlineto', 'endchar');

describe('glyph outlines of TrueType outlines', () => {
  it('draws a simple glyph with the on-curve point implied between consecutive off-curve points, and a composite with its offset and scale', () => {
    const font = trueTypeOf([
      { advance: 500 },
      // The off-curve points (100, 200) and (300, 260) imply the on-curve point (200, 230) between them.
      {
        advance: 700,
        box: [0, 0, 600, 260],
        contours: [
          [
            [0, 0, true],
            [100, 200, false],
            [300, 260, false],
            [400, 0, true],
          ],
          [
            [500, 0, true],
            [600, 0, true],
            [600, 100, true],
          ],
        ],
      },
      // Glyph 3 scaled by 0.5 and moved by (50, −20), whose header states the box of the placed points, so that its left side bearing equals its xMin.
      { advance: 300, box: [100, -20, 200, 180], components: [{ glyph: 3, offset: [50, -20], transform: 'scale', values: [0.5] }] },
      {
        advance: 400,
        box: [100, 0, 300, 400],
        contours: [
          [
            [100, 0, true],
            [300, 0, true],
            [300, 400, true],
          ],
        ],
      },
    ]);
    expect([1, 2].map(glyph => font.glyphOutline(glyph))).toStrictEqual([
      { segments: 'mqqhmllh', points: [0, 0, 100, 200, 200, 230, 300, 260, 400, 0, 500, 0, 600, 0, 600, 100] },
      { segments: 'mllh', points: [100, -20, 200, -20, 200, 180] },
    ]);
  });

  it("moves the outline by the left side bearing less the header's xMin, which glyphBounds leaves out", () => {
    // The glyf entry is written as bytes: one contour of three on-curve points, (0, 0), (200, 0) and (200, 100), with an xMin of 0, while the box writes a left side bearing of −50 to hmtx.
    const data = [...i16(1, 0, 0, 200, 100), ...u16(2, 0), 0x01, 0x01, 0x01, ...i16(0, 200, 0), ...i16(0, 0, 100)];
    const font = trueTypeOf([{ advance: 500 }, { advance: 300, box: [-50, 0, 150, 100], data }]);
    expect(font.glyphOutline(1)).toStrictEqual({ segments: 'mllh', points: [-50, 0, 150, 0, 150, 100] });
    expect(font.glyphBounds(1)).toStrictEqual([0, 0, 200, 100]);
  });

  it('refuses a glyph whose header minimum exceeds its maximum, as glyphBounds does, although its points draw an outline', () => {
    // The header stores an xMin of 200 and an xMax of 100 over the points (0, 0), (200, 0) and (200, 100).
    const data = [...i16(1, 200, 0, 100, 100), ...u16(2, 0), 0x01, 0x01, 0x01, ...i16(0, 200, 0), ...i16(0, 0, 100)];
    const font = trueTypeOf([{ advance: 500 }, { advance: 300, box: [200, 0, 300, 100], data }]);
    expect(() => font.glyphBounds(1)).toThrow(ParseError);
    expect(() => font.glyphBounds(1)).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
    expect(() => font.glyphOutline(1)).toThrow(ParseError);
    expect(() => font.glyphOutline(1)).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
  });

  it('returns undefined for an empty loca entry and a glyph of no contours', () => {
    const font = trueTypeOf([{ advance: 500, box: [0, 0, 10, 10] }, { advance: 300 }, { advance: 300, contours: [], box: [10, 20, 30, 40] }]);
    expect([1, 2].map(glyph => font.glyphOutline(glyph))).toStrictEqual([undefined, undefined]);
  });

  it('returns undefined for a glyph whose contours and components draw no segment, where glyphBounds gives its stored box', () => {
    const font = trueTypeOf([
      { advance: 500, box: [0, 0, 10, 10] },
      { advance: 300 },
      { advance: 300, components: [{ glyph: 1, offset: [5, 5] }], box: [5, 6, 70, 80] },
      // Two contours of one on-curve point each.
      { advance: 300, contours: [[[10, 20, true]], [[30, 40, true]]], box: [10, 20, 30, 40] },
    ]);
    expect([2, 3].map(glyph => [font.glyphBounds(glyph), font.glyphOutline(glyph)])).toStrictEqual([
      [[5, 6, 70, 80], undefined],
      [[10, 20, 30, 40], undefined],
    ]);
  });
});

describe('glyph outlines of CFF outlines', () => {
  it('draws lines, curves and a flex, skipping the mask bytes of a hintmask', () => {
    // One stem, so one mask byte, 0x80, which read as an operand would be −11.
    const data = [
      ...charstring(0, 10, 'hstemhm', 'hintmask', [0x80]),
      ...charstring(100, 50, 'rmoveto', 200, 0, 'rlineto'),
      ...charstring(10, 100, -60, 40, -150, 0, 'rrcurveto'),
      ...charstring(-20, -10, -20, -30, -10, -40, 10, -40, 20, -30, 20, -10, 50, 'flex', 'endchar'),
    ];
    const font = cffOf([
      { advance: 500, data: SQUARE },
      { advance: 500, data },
    ]);
    expect(font.glyphOutline(1)).toStrictEqual({
      segments: 'mlccch',
      points: [100, 50, 300, 50, 310, 150, 250, 190, 100, 190, 80, 180, 60, 150, 50, 110, 60, 70, 80, 40, 100, 30],
    });
  });

  it('returns undefined for a charstring that draws nothing', () => {
    const font = cffOf([
      { advance: 500, data: SQUARE },
      { advance: 500, data: charstring('endchar') },
    ]);
    expect(font.glyphOutline(1)).toBeUndefined();
  });

  it('refuses a glyph as glyphBounds does, before the reader that draws seac reads it, and a charstring that uses random', () => {
    // StandardEncoding gives code 65 to A (SID 34) and code 194 to acute (SID 125), which the font has, so the reader draws the seac.
    const base = { advance: 600, sid: 34, data: charstring(0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 200, 'rlineto', 'endchar') };
    const accent = { advance: 300, sid: 125, data: charstring(10, 300, 'rmoveto', 40, 50, 'rlineto', 'endchar') };
    const seac = { advance: 700, sid: 171, data: charstring(5, 5, 'rmoveto', 1, 0, 'rlineto', 20, 30, 65, 194, 'endchar') };
    // Six bytes, so 4,480 steps, calling global subroutine 0 (−107 plus the bias of 107) of 1,500 lines of three steps each.
    const steps = { advance: 500, data: [...charstring(0, 0, 'rmoveto', -107), 29, 14] };
    const random = { advance: 500, data: charstring('random', 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', 'endchar') };
    // Three calls of global subroutine 1 (−106 plus the bias), which pushes and drops 0 a thousand times, 2,001 steps a walk, against a limit of 4,096 plus 64 for each of the glyph's 16 bytes: the checked walk reuses the second and third calls' effect and stays under it, and the reader, which walks each call, passes it.
    const reused = {
      advance: 500,
      data: [...charstring(0, 0, 'rmoveto'), 33, 29, 33, 29, 33, 29, ...charstring(100, 0, 'rlineto', 0, 100, 'rlineto', 'endchar')],
    };
    const glyphs = [{ advance: 500, data: SQUARE }, base, accent, seac, steps, random, reused];
    const globalSubrs = [
      [...Array.from({ length: 1500 }, () => [140, 140, 5]).flat(), 11],
      [...Array.from({ length: 1000 }, () => [139, 12, 18]).flat(), 11],
    ];
    const font = cffOf(glyphs, { globalSubrs });
    const table = font.table('CFF ') ?? new Uint8Array();
    expect([3, 5].map(glyph => readCffOutlines(table).outline(glyph).path.verbs.length > 0)).toStrictEqual([true, true]);
    expect([font.glyphBounds(6), refusal(font, 4)]).toStrictEqual([
      [0, 0, 100, 100],
      [ResourceLimitError, 'font-charstring-steps'],
    ]);
    expect([3, 4, 5, 6].map(glyph => refusal(font, glyph))).toStrictEqual([
      [UnsupportedFeatureError, 'font-cff-seac'],
      [ResourceLimitError, 'font-charstring-steps'],
      [UnsupportedFeatureError, 'font-glyph-outline'],
      [ResourceLimitError, 'font-charstring-steps'],
    ]);
    const cidKeyed = cffOf(glyphs, { globalSubrs, keying: { kind: 'cid', fontDicts: [{}] } });
    expect([3, 4, 5, 6].map(glyph => refusal(cidKeyed, glyph))).toStrictEqual([
      [ParseError, 'font-invalid'],
      [ResourceLimitError, 'font-charstring-steps'],
      [UnsupportedFeatureError, 'font-glyph-outline'],
      [ResourceLimitError, 'font-charstring-steps'],
    ]);
    expect(font.glyphOutline(1)).toStrictEqual({ segments: 'mllh', points: [0, 0, 100, 0, 100, 200] });
  });

  it('refuses a CFF font whose FontMatrix does not scale by unitsPerEm', () => {
    const font = cffOf(
      [
        { advance: 500, data: SQUARE },
        { advance: 500, data: SQUARE },
      ],
      { extraDict: { top: [...[1 / 2000, 0, 0, 1 / 2000, 0, 0].flatMap(dictNumber), 12, 7] } },
    );
    expect(refusal(font, 1)).toStrictEqual([UnsupportedFeatureError, 'font-cff-font-matrix']);
  });
});

describe('glyph outline values', () => {
  it('accepts glyph IDs from 0 to glyphCount − 1 only', () => {
    for (const font of [
      trueTypeOf([
        { advance: 500, box: [0, 0, 10, 10] },
        { advance: 500, box: [0, 0, 20, 20] },
      ]),
      cffOf([
        { advance: 500, data: SQUARE },
        { advance: 500, data: charstring(0, 0, 'rmoveto', 20, 0, 'rlineto', 0, 20, 'rlineto', -20, 0, 'rlineto', 'endchar') },
      ]),
    ]) {
      // The generated TrueType rectangle runs up the left edge first, and the charstring along the bottom edge first.
      expect(font.glyphOutline(1)).toStrictEqual({
        segments: 'mlllh',
        points: font.outlines === 'truetype' ? [0, 0, 0, 20, 20, 20, 20, 0] : [0, 0, 20, 0, 20, 20, 0, 20],
      });
      for (const glyph of [2, -1, 0.5, Number.NaN]) {
        expect(() => font.glyphOutline(glyph)).toThrow(InvalidArgumentError);
        expect(() => font.glyphOutline(glyph)).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
      }
    }
  });

  it('returns a fresh frozen value on each call', () => {
    const font = trueTypeOf([
      { advance: 500, box: [0, 0, 10, 10] },
      { advance: 500, box: [0, 0, 20, 20] },
    ]);
    const [first, second] = [font.glyphOutline(1), font.glyphOutline(1)];
    expect(second).toStrictEqual(first);
    expect(second).not.toBe(first);
    expect(second?.points).not.toBe(first?.points);
    expect([Object.isFrozen(first), Object.isFrozen(first?.points)]).toStrictEqual([true, true]);
  });
});

describe('properties', () => {
  const contour = fc.array(fc.tuple(fc.integer({ min: -2000, max: 2000 }), fc.integer({ min: -2000, max: 2000 }), fc.boolean()), {
    minLength: 2,
    maxLength: 8,
  });
  // Simple glyphs whose header box is the extremes of their points, which the generator also writes as each glyph's left side bearing, so that it equals xMin; contours of at least two points, since one of a single point draws nothing.
  const glyph = fc.array(contour, { maxLength: 3 }).map((contours): SyntheticGlyph => {
    const points = contours.flat();
    if (points.length === 0) {
      return { advance: 500, contours };
    }
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    return { advance: 500, contours, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  });

  it('gives the box of the outline points as glyphBounds gives it', async () => {
    await fc.assert(
      fc.property(fc.array(glyph, { minLength: 2, maxLength: 6 }), glyphs => {
        const font = trueTypeOf(glyphs);
        for (let index = 0; index < font.glyphCount; index++) {
          const outline = font.glyphOutline(index);
          const xs = outline?.points.filter((_, at) => at % 2 === 0) ?? [];
          const ys = outline?.points.filter((_, at) => at % 2 === 1) ?? [];
          const box = outline === undefined ? undefined : [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          expect(box).toStrictEqual(font.glyphBounds(index));
        }
      }),
    );
  });
});
