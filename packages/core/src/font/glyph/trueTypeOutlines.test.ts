import type { ResourceLimitReason } from '../../error/resourceLimitError.ts';
import type { SyntheticComponent, SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { GlyphPath } from './glyphPath.ts';
import type { TrueTypeOutlines } from './trueTypeOutlines.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { syntheticTrueType, u16 } from '../../testing/syntheticTrueType.ts';
import { findTable } from '../trueType/sfnt.ts';

import { readTrueTypeOutlines } from './trueTypeOutlines.ts';

const M = 0;
const L = 1;
const Q = 2;
const Z = 4;

const pt = (x: number, y: number, onCurve = true): readonly [number, number, boolean] => [x, y, onCurve];

// The verbs and points of a path as plain arrays, so that a failure prints them.
const contents = (path: GlyphPath) => ({
  verbs: Array.from(path.verbs),
  points: Array.from(path.points),
});

// A table lookup over a program's own tables, with the given tables replaced; a table mapped to undefined is absent.
const tablesOf =
  (font: Uint8Array, replace: ReadonlyMap<string, Uint8Array | undefined> = new Map()): ((tag: string) => Uint8Array | undefined) =>
  tag =>
    replace.has(tag) ? replace.get(tag) : findTable(font, tag);

interface FontExtras {
  readonly shortLoca?: boolean;
  readonly longMetrics?: number;
  readonly unitsPerEm?: number;
}

const fontOf = (glyphs: ReadonlyArray<SyntheticGlyph>, extras: FontExtras = {}): Uint8Array =>
  syntheticTrueType({ name: 'Outlines', glyphs, characters: [], ...extras });

const outlinesOf = (glyphs: ReadonlyArray<SyntheticGlyph>, extras: FontExtras = {}): TrueTypeOutlines => readTrueTypeOutlines(tablesOf(fontOf(glyphs, extras)));

const shapeOf = (outlines: TrueTypeOutlines, glyph: number): { readonly verbs: Array<number>; readonly points: Array<number> } =>
  contents(outlines.outline(glyph).path);

const EMPTY: SyntheticGlyph = { advance: 500 };

// The glyph most composite tests place: an asymmetric triangle of on-curve points.
const A: SyntheticGlyph = { advance: 600, box: [10, 20, 50, 90], contours: [[pt(10, 20), pt(50, 30), pt(30, 90)]] };
const A_POINTS = [10, 20, 50, 30, 30, 90];
const B: SyntheticGlyph = { advance: 700, box: [5, 5, 25, 45], contours: [[pt(5, 5), pt(25, 15), pt(15, 45)]] };

// Points of A shifted by (dx, dy).
const shifted = (dx: number, dy: number): Array<number> => A_POINTS.map((value, index) => value + (index % 2 === 0 ? dx : dy));

// A simple glyph written byte by byte: one contour of four on-curve points (10, −5), (10, 295), (10, −105) and (−10, −105), two instruction bytes, the flags 0x17, 0x19 repeated once and 0x23, and the coordinates as short, same and word values.
// prettier-ignore
const RAW = [
  0x00, 0x01,
  0xff, 0xf6, 0xff, 0x97, 0x00, 0x0a, 0x01, 0x27,
  0x00, 0x03,
  0x00, 0x02, 0xaa, 0xbb,
  0x17, 0x19, 0x01, 0x23,
  0x0a, 0x14,
  0x05, 0x01, 0x2c, 0xfe, 0x70,
];

// The points of RAW as the outline gives them: the header's xMin is −10 (0xFFF6) and the hmtx entry the generator writes for a glyph with no box has the left side bearing 0, so the first phantom point is at −10 and the outline moves right by 10.
const RAW_PLACED = [20, -5, 20, 295, 20, -105, 0, -105];

// A composite glyph entry written byte by byte: the header, then each record as given.
const composite = (...records: ReadonlyArray<ReadonlyArray<number>>): Array<number> => [0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, ...records.flat()];
const record = (flags: number, glyph: number, ...rest: ReadonlyArray<number>): Array<number> => [...u16(flags, glyph), ...rest];

const zeros = (count: number): Array<number> => Array.from({ length: count }, () => 0);

const PAD: SyntheticGlyph = { advance: 0, data: [0, 0, 0, 0, 0, 0, 0, 0] };

const place = (glyph: number, offset: readonly [number, number] = [0, 0]): SyntheticComponent => ({ glyph, offset });

// A glyph with a contour of three on-curve points, for the advance width tests.
const metricGlyph = (advance: number): SyntheticGlyph => ({
  advance,
  box: [advance % 40, 0, 50, 50],
  contours: [[pt(advance % 40, 0), pt(50, 50), pt(0, 50)]],
});

// A glyph of `count` contours of two on-curve points each.
const contoursOf = (count: number): SyntheticGlyph => ({
  advance: 0,
  contours: Array.from({ length: count }, (_, index) => [pt(index, 0), pt(index, 1)]),
});

// A glyph of one contour of `count` on-curve points along the x axis.
const row = (count: number): SyntheticGlyph => ({ advance: 0, contours: [Array.from({ length: count }, (_, index) => pt(index, 0))] });

// A glyph entry of the header of `contours` contours alone.
const headerOf = (contours: number): SyntheticGlyph => ({ advance: 0, data: [...u16(contours), 0, 0, 0, 0, 0, 0, 0, 0] });

// A glyph entry of two contours that end at the given points, with the flags and coordinates left out.
const ends = (first: number, second: number): Array<number> => [0x00, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, ...u16(first, second), 0x00, 0x00];

// A glyph entry of one contour of two points whose flag 0x39 (on curve, repeated, both coordinates the same) is repeated `count` times.
const repeated = (count: number): Array<number> => [0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0x39, count];

// The matrix [0.375 0.75 0.5 1]: x′ = 0.375·x + 0.5·y and y′ = 0.75·x + y, whose rows have the lengths 0.625 and 1.25, with the offset (16, 32) and the flags given.
const transformed = (flags: number): TrueTypeOutlines =>
  outlinesOf([EMPTY, A, B, { advance: 0, components: [{ glyph: 1, offset: [16, 32], transform: 'two-by-two', values: [0.375, 0.75, 0.5, 1], flags }] }]);

// The outlines of a program whose hmtx table has the left side bearing of each glyph in `bearings` (by glyph index) written over the one the generator writes, which is the glyph's xMin; `hmtxLength` cuts the table to that many bytes.
const outlinesWithBearings = (
  glyphs: ReadonlyArray<SyntheticGlyph>,
  bearings: Readonly<Record<number, number>>,
  extras: FontExtras & { readonly hmtxLength?: number } = {},
): TrueTypeOutlines => {
  const font = fontOf(glyphs, extras);
  const longMetrics = extras.longMetrics ?? glyphs.length;
  const hmtx = Uint8Array.from(findTable(font, 'hmtx') ?? []);
  for (const [glyph, bearing] of Object.entries(bearings)) {
    const index = Number(glyph);
    // The OpenType hmtx layout: a 4-byte longHorMetric (advance, then left side bearing) for each of the first numberOfHMetrics glyphs, then 2 bytes of left side bearing for each glyph after them.
    hmtx.set(u16(bearing), index < longMetrics ? 4 * index + 2 : 4 * longMetrics + 2 * (index - longMetrics));
  }
  return readTrueTypeOutlines(tablesOf(font, new Map([['hmtx', hmtx.subarray(0, extras.hmtxLength ?? hmtx.length)]])));
};

// The outline of a glyph with the work it added, from a count of zero.
const workedOutline = (outlines: TrueTypeOutlines, glyph: number, keep?: (units: number) => boolean) => {
  const work = { points: 0, components: 0, steps: 0 };
  const { path, advance } = outlines.outline(glyph, work, keep);
  const { points, components } = work;
  return { work: { points, components }, shape: contents(path), advance };
};

// USE_MY_METRICS, the flag of a component record whose glyph places the composite and gives its advance.
const USE_MY_METRICS = 0x02_00;

// The path of glyph 2 when [EMPTY, an 8-byte entry, the given entry] is the program's glyphs, so that glyph 2 starts at byte 8 of the glyf table.
const outlineOf = (data: ReadonlyArray<number>) => (): GlyphPath => outlinesOf([EMPTY, PAD, { advance: 0, data }]).outline(2).path;

// The path of glyph 2, a composite of the given records, after the 27 bytes of RAW as glyph 1: the points (10, −5), (10, 295), (10, −105) and (−10, −105), with glyph 2 starting at byte 27, its first record at byte 37 and the arguments of that record at byte 41.
const matching =
  (...records: ReadonlyArray<ReadonlyArray<number>>) =>
  (): GlyphPath =>
    outlinesOf([EMPTY, { advance: 0, data: RAW }, { advance: 0, data: composite(...records) }]).outline(2).path;

// The loca table of [EMPTY, A, B] with the entries `entries` gives from the offset of B and the end of the glyf table, and the offset of B in the glyf table.
const locaOf = (shortLoca: boolean, entries: (start: number, glyf: number) => ReadonlyArray<number>) => {
  const font = fontOf([EMPTY, A, B], { shortLoca });
  const original = findTable(font, 'loca') ?? new Uint8Array();
  const view = new DataView(original.buffer, original.byteOffset, original.byteLength);
  const at = (index: number): number => (shortLoca ? 2 * view.getUint16(2 * index) : view.getUint32(4 * index));
  const values = entries(at(2), at(3));
  const loca = Uint8Array.from(
    shortLoca ? values.flatMap(value => u16(value / 2)) : values.flatMap(value => [...u16(Math.floor(value / 65_536)), ...u16(value % 65_536)]),
  );
  return { font, loca, start: at(2) };
};

describe('simple glyphs', () => {
  it('reports the units per em and the glyph count', () => {
    const outlines = outlinesOf([EMPTY, A, B], { unitsPerEm: 2048 });
    expect(outlines.unitsPerEm).toBe(2048);
    expect(outlines.glyphCount).toBe(3);
  });

  it('starts a contour at its first point when that is on the curve, whatever its last point is', () => {
    const outlines = outlinesOf([
      EMPTY,
      { advance: 0, contours: [[pt(5, 7), pt(105, 7), pt(95, 207)]] },
      { advance: 0, contours: [[pt(0, 0), pt(60, 40), pt(100, 100, false)]] },
    ]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: [5, 7, 105, 7, 95, 207] });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [M, L, Q, Z], points: [0, 0, 60, 40, 100, 100, 0, 0] });
  });

  it('starts a contour at its last point when its first point is off the curve and the last is on it', () => {
    const outlines = outlinesOf([EMPTY, { advance: 0, contours: [[pt(10, 20, false), pt(60, 70), pt(90, 30, false), pt(30, 0)]] }]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, Q, Q, Z], points: [30, 0, 10, 20, 60, 70, 90, 30, 30, 0] });
  });

  it('starts a contour midway between its first and last points when both are off the curve', () => {
    const outlines = outlinesOf([EMPTY, { advance: 0, contours: [[pt(0, 10, false), pt(40, 80), pt(100, 100, false)]] }]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, Q, Q, Z], points: [50, 55, 0, 10, 40, 80, 100, 100, 50, 55] });
  });

  it('implies an on-curve point midway between consecutive off-curve points', () => {
    const outlines = outlinesOf([
      EMPTY,
      { advance: 0, contours: [[pt(0, 0), pt(10, 10, false), pt(30, 50, false), pt(70, 10, false), pt(90, 0)]] },
      { advance: 0, contours: [[pt(0, 100, false), pt(100, 0, false), pt(0, -100, false), pt(-100, 0, false)]] },
    ]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, Q, Q, Q, Z], points: [0, 0, 10, 10, 20, 30, 30, 50, 50, 30, 70, 10, 90, 0] });
    expect(shapeOf(outlines, 2)).toEqual({
      verbs: [M, Q, Q, Q, Q, Z],
      points: [-50, 50, 0, 100, 50, 50, 100, 0, 50, -50, 0, -100, -50, -50, -100, 0, -50, 50],
    });
  });

  it('places the subpaths of several contours in order and draws nothing for a contour of one point', () => {
    const triangle = [pt(5, 7), pt(105, 7), pt(95, 207)];
    const bothOff = [pt(0, 10, false), pt(40, 80), pt(100, 100, false)];
    const outlines = outlinesOf([EMPTY, { advance: 0, contours: [[pt(500, 500)], triangle, [pt(600, 600)], bothOff, [pt(700, 700)]] }]);
    expect(shapeOf(outlines, 1)).toEqual({
      verbs: [M, L, L, Z, M, Q, Q, Z],
      points: [5, 7, 105, 7, 95, 207, 50, 55, 0, 10, 40, 80, 100, 100, 50, 55],
    });
  });

  it('reads coordinates written as short deltas of either sign, repeated values and words', () => {
    const outlines = outlinesOf([
      EMPTY,
      { advance: 0, contours: [[pt(5, 7), pt(105, 7), pt(95, 207)]] },
      { advance: 0, contours: [[pt(1000, -2000), pt(-1500, 3000), pt(300, -300)]] },
      { advance: 0, contours: [[pt(255, 256), pt(0, 0), pt(256, 255)]] },
    ]);
    expect(shapeOf(outlines, 1).points).toEqual([5, 7, 105, 7, 95, 207]);
    expect(shapeOf(outlines, 2).points).toEqual([1000, -2000, -1500, 3000, 300, -300]);
    expect(shapeOf(outlines, 3).points).toEqual([255, 256, 0, 0, 256, 255]);
  });

  it('reads a flag repeated across a run longer than a repeat count holds', () => {
    const points = Array.from({ length: 300 }, (_, index) => pt(index + 1, 2 * (index + 1)));
    const outlines = outlinesOf([EMPTY, { advance: 0, contours: [points] }]);
    expect(shapeOf(outlines, 1)).toEqual({
      verbs: [M, ...Array.from({ length: 299 }, () => L), Z],
      points: Array.from({ length: 300 }, (_, index) => [index + 1, 2 * (index + 1)]).flat(),
    });
  });

  it('reads a glyph whose flags, coordinates and instructions are written byte by byte', () => {
    const outlines = outlinesOf([EMPTY, { advance: 0, data: RAW }]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, L, Z], points: RAW_PLACED });
  });

  it('gives an empty path for a glyph with no contours', () => {
    const outlines = outlinesOf([EMPTY, { advance: 0, data: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }]);
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [], points: [] });
  });

  it('gives an empty path for a glyph whose loca entry has no data', () => {
    const outlines = outlinesOf([EMPTY, A, { advance: 0 }, B]);
    expect(shapeOf(outlines, 0)).toEqual({ verbs: [], points: [] });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [], points: [] });
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [5, 5, 25, 15, 15, 45] });
  });
});

describe('composite glyphs', () => {
  it.each([
    ['byte offsets', false, [-5, 7], [5, 27, 45, 37, 25, 97]],
    ['byte offsets at the signed limits', false, [127, -128], [137, -108, 177, -98, 157, -38]],
    ['word offsets that fit a byte', true, [3, -4], [13, 16, 53, 26, 33, 86]],
    ['word offsets', true, [-300, 500], [-290, 520, -250, 530, -270, 590]],
    ['word offsets at the signed limits', true, [32_767, -32_768], [32_777, -32_748, 32_817, -32_738, 32_797, -32_678]],
  ] as const)('places a component by signed %s', (_name, words, offset, points) => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [{ glyph: 1, offset, words }] }]);
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points });
  });

  it('scales a component by one scale, with the offset unscaled', () => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [{ glyph: 1, offset: [100, 120], transform: 'scale', values: [0.5] }] }]);
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [105, 130, 125, 135, 115, 165] });
  });

  it('scales a component by separate x and y scales', () => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [{ glyph: 1, transform: 'xy-scale', values: [0.5, -1.5] }] }]);
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [5, -30, 25, -45, 15, -135] });
  });

  it('transforms a component by the 2 × 2 matrix xscale, scale01, scale10, yscale as x′ = xscale·x + scale10·y and y′ = scale01·x + yscale·y', () => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [{ glyph: 1, transform: 'two-by-two', values: [0.5, 0.25, -0.5, 0.75] }] }]);
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [-5, 17.5, 10, 35, -30, 75] });
  });

  describe('component offsets under a transform whose columns differ in length', () => {
    it('leaves the offset unscaled by default', () => {
      expect(shapeOf(transformed(0), 3).points).toEqual([29.75, 59.5, 49.75, 99.5, 72.25, 144.5]);
    });

    it('scales the offset by the lengths of the matrix rows with SCALED_COMPONENT_OFFSET', () => {
      expect(shapeOf(transformed(0x08_00), 3).points).toEqual([23.75, 67.5, 43.75, 107.5, 66.25, 152.5]);
    });

    it('leaves the offset unscaled with UNSCALED_COMPONENT_OFFSET, alone or together with SCALED_COMPONENT_OFFSET', () => {
      expect(shapeOf(transformed(0x10_00), 3).points).toEqual([29.75, 59.5, 49.75, 99.5, 72.25, 144.5]);
      expect(shapeOf(transformed(0x18_00), 3).points).toEqual([29.75, 59.5, 49.75, 99.5, 72.25, 144.5]);
    });
  });

  it('moves a component so that its point lands on a point of the glyph assembled so far, after the component is transformed', () => {
    const outlines = outlinesOf([
      EMPTY,
      A,
      B,
      {
        advance: 0,
        components: [
          { glyph: 1, offset: [100, 0] },
          { glyph: 2, transform: 'scale', values: [0.5], points: [1, 2] },
          { glyph: 2, points: [4, 0] },
        ],
      },
    ]);
    expect(shapeOf(outlines, 3)).toEqual({
      verbs: [M, L, L, Z, M, L, L, Z, M, L, L, Z],
      points: [110, 20, 150, 30, 130, 90, 145, 10, 155, 15, 150, 30, 155, 15, 175, 25, 165, 55],
    });
  });

  it('reads point numbers written as words', () => {
    const outlines = outlinesOf([
      EMPTY,
      A,
      B,
      {
        advance: 0,
        components: [
          { glyph: 1, offset: [100, 0] },
          { glyph: 2, transform: 'scale', values: [0.5], points: [1, 2], words: true },
        ],
      },
    ]);
    expect(shapeOf(outlines, 3).points).toEqual([110, 20, 150, 30, 130, 90, 145, 10, 155, 15, 150, 30]);
  });

  it('reads a point number written as one byte as unsigned', () => {
    const wide: SyntheticGlyph = { advance: 0, contours: [Array.from({ length: 130 }, (_, index) => pt(3 * index, index + 1000))] };
    const outlines = outlinesOf([EMPTY, wide, B, { advance: 0, components: [{ glyph: 1 }, { glyph: 2, points: [129, 0] }] }]);
    expect(shapeOf(outlines, 3)).toEqual({
      verbs: [M, ...Array.from({ length: 129 }, () => L), Z, M, L, L, Z],
      points: [...Array.from({ length: 130 }, (_, index) => [3 * index, index + 1000]).flat(), 387, 1129, 407, 1139, 397, 1169],
    });
  });

  it('applies a nested composite glyph its own transform and offset, then the transform and offset of the composite that places it', () => {
    const outlines = outlinesOf([
      EMPTY,
      A,
      B,
      { advance: 0, components: [place(1, [100, 50])] },
      { advance: 0, components: [{ glyph: 3, offset: [8, 16], transform: 'scale', values: [0.5] }] },
    ]);
    expect(shapeOf(outlines, 3).points).toEqual([110, 70, 150, 80, 130, 140]);
    expect(shapeOf(outlines, 4)).toEqual({ verbs: [M, L, L, Z], points: [63, 51, 83, 56, 73, 86] });
  });

  it('keeps the contours of every component apart and the off-curve points off the curve', () => {
    const bothOff: SyntheticGlyph = { advance: 0, contours: [[pt(0, 10, false), pt(40, 80), pt(100, 100, false)]] };
    const twoContours: SyntheticGlyph = {
      advance: 0,
      contours: [
        [pt(0, 0), pt(10, 0), pt(10, 10)],
        [pt(20, 20), pt(30, 20), pt(30, 30)],
      ],
    };
    const outlines = outlinesOf([EMPTY, A, bothOff, twoContours, { advance: 0, components: [place(2), place(3, [100, 0]), place(1, [0, 100])] }]);
    expect(shapeOf(outlines, 4)).toEqual({
      verbs: [M, Q, Q, Z, M, L, L, Z, M, L, L, Z, M, L, L, Z],
      points: [50, 55, 0, 10, 40, 80, 100, 100, 50, 55, 100, 0, 110, 0, 110, 10, 120, 20, 130, 20, 130, 30, 10, 120, 50, 130, 30, 190],
    });
  });

  it('places nothing for an empty component and ignores instructions after the records', () => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [place(0), place(1, [1, 2])], instructions: [0xaa, 0xbb] }]);
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [11, 22, 51, 32, 31, 92] });
  });

  it('places the same glyph twice', () => {
    const outlines = outlinesOf([EMPTY, A, B, { advance: 0, components: [place(1), place(1, [100, 0])] }]);
    expect(shapeOf(outlines, 3).points).toEqual([...A_POINTS, ...shifted(100, 0)]);
  });
});

describe('advance widths', () => {
  it('reads each glyph its own long metric', () => {
    const outlines = outlinesOf([metricGlyph(500), metricGlyph(610), metricGlyph(720), metricGlyph(830)]);
    expect([0, 1, 2, 3].map(index => outlines.outline(index).advance)).toEqual([500, 610, 720, 830]);
  });

  it('gives a glyph past numberOfHMetrics the advance of the last long metric', () => {
    const outlines = outlinesOf([metricGlyph(500), metricGlyph(777), metricGlyph(777), metricGlyph(777)], { longMetrics: 2 });
    expect([0, 1, 2, 3].map(index => outlines.outline(index).advance)).toEqual([500, 777, 777, 777]);
  });

  it('gives every glyph the one long metric when there is only one', () => {
    const outlines = outlinesOf([metricGlyph(640), metricGlyph(640), metricGlyph(640)], { longMetrics: 1 });
    expect([0, 1, 2].map(index => outlines.outline(index).advance)).toEqual([640, 640, 640]);
  });

  it('gives the advance of an empty glyph and of a composite glyph', () => {
    const outlines = outlinesOf([metricGlyph(500), EMPTY, { advance: 910, components: [place(0)] }]);
    expect(outlines.outline(1).advance).toBe(500);
    expect(outlines.outline(2).advance).toBe(910);
  });

  it('gives no advance when the program has no hhea or no hmtx table', () => {
    const font = fontOf([metricGlyph(500), metricGlyph(610)]);
    expect(readTrueTypeOutlines(tablesOf(font, new Map([['hhea', undefined]]))).outline(1).advance).toBeUndefined();
    expect(readTrueTypeOutlines(tablesOf(font, new Map([['hmtx', undefined]]))).outline(1).advance).toBeUndefined();
  });

  it('gives no advance when hhea is shorter than 36 bytes, and reads it at 36', () => {
    const font = fontOf([metricGlyph(500), metricGlyph(610)]);
    const hhea = findTable(font, 'hhea');
    expect(hhea?.length).toBe(36);
    const short = readTrueTypeOutlines(tablesOf(font, new Map([['hhea', hhea?.subarray(0, 35)]])));
    expect(short.outline(1).advance).toBeUndefined();
    expect(readTrueTypeOutlines(tablesOf(font)).outline(1).advance).toBe(610);
  });

  it('gives no advance when numberOfHMetrics is 0', () => {
    const font = fontOf([metricGlyph(500), metricGlyph(610)]);
    const hhea = Uint8Array.from(findTable(font, 'hhea') ?? []);
    hhea.set([0, 0], 34);
    expect(readTrueTypeOutlines(tablesOf(font, new Map([['hhea', hhea]]))).outline(1).advance).toBeUndefined();
  });

  it('gives no advance for a glyph whose long metric the hmtx table does not hold, and reads it when it does', () => {
    const font = fontOf([metricGlyph(500), metricGlyph(610), metricGlyph(720)]);
    const hmtx = findTable(font, 'hmtx');
    expect(hmtx?.length).toBe(12);
    const cut = (length: number): TrueTypeOutlines => readTrueTypeOutlines(tablesOf(font, new Map([['hmtx', hmtx?.subarray(0, length)]])));
    expect([0, 1, 2].map(index => cut(5).outline(index).advance)).toEqual([500, undefined, undefined]);
    expect([0, 1, 2].map(index => cut(6).outline(index).advance)).toEqual([500, 610, undefined]);
    expect([0, 1, 2].map(index => cut(9).outline(index).advance)).toEqual([500, 610, undefined]);
    expect([0, 1, 2].map(index => cut(10).outline(index).advance)).toEqual([500, 610, 720]);
  });
});

// A glyph with the advance 600 of the given glyph.
const sameAdvance = (glyph: SyntheticGlyph): SyntheticGlyph => ({ ...glyph, advance: 600 });

// A triangle of three on-curve points whose leftmost point is at x = xMin and whose apex is at y = top, with the header's xMin the same.
const triangle = (xMin: number, top = 100): SyntheticGlyph => ({
  advance: 600,
  box: [xMin, 0, xMin + 100, top],
  contours: [[pt(xMin, 0), pt(xMin + 100, 0), pt(xMin + 50, top)]],
});

describe('the first phantom point', () => {
  it.each([
    ['100 for xMin 300', 300, 100, [100, 0, 200, 0, 150, 100]],
    ['299 for xMin 300', 300, 299, [299, 0, 399, 0, 349, 100]],
    ['301 for xMin 300', 300, 301, [301, 0, 401, 0, 351, 100]],
    ['500 for xMin 300', 300, 500, [500, 0, 600, 0, 550, 100]],
    ['−20 for xMin 30', 30, -20, [-20, 0, 80, 0, 30, 100]],
    ['20 for xMin −50', -50, 20, [20, 0, 120, 0, 70, 100]],
  ] as const)('moves the whole outline by lsb − xMin, the left side bearing %s', (_name, xMin, bearing, points) => {
    const outlines = outlinesWithBearings([EMPTY, triangle(xMin)], { 1: bearing });
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points });
  });

  it('leaves the outline where it is when the left side bearing is the glyph xMin', () => {
    const outlines = outlinesWithBearings([EMPTY, triangle(300)], { 1: 300 });
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: [300, 0, 400, 0, 350, 100] });
  });

  it('moves the curve points of a contour with off-curve points by the same amount', () => {
    const curved: SyntheticGlyph = { advance: 600, box: [20, 0, 100, 100], contours: [[pt(20, 0), pt(60, 100, false), pt(100, 0)]] };
    const outlines = outlinesWithBearings([EMPTY, curved], { 1: 5 });
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, Q, Z], points: [5, 0, 45, 100, 85, 0] });
  });

  it('reads the left side bearing of a glyph past numberOfHMetrics from leftSideBearings, one for each glyph', () => {
    // Glyphs 0 and 1 have a longHorMetric; glyphs 2 and 3 take the advance 600 of the last one and a left side bearing of their own at bytes 8 and 10 of hmtx.
    const outlines = outlinesWithBearings([EMPTY, sameAdvance(A), sameAdvance(B), sameAdvance(A)], { 1: 15, 2: 35, 3: 4 }, { longMetrics: 2 });
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: [15, 20, 55, 30, 35, 90] });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [M, L, L, Z], points: [35, 5, 55, 15, 45, 45] });
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [4, 20, 44, 30, 24, 90] });
  });

  describe('for a glyph whose left side bearing hmtx does not hold', () => {
    // hmtx is 12 bytes: the longHorMetrics of glyphs 0 and 1 at 0 and 4, and the leftSideBearings of glyphs 2 and 3 at 8 and 10.
    // The xMins 400, 450 and 500 are far from 0 and from the bearings 97, 98 and 99, and the apexes 100, 200 and 300 tell the glyphs apart when each moves to the origin.
    const glyphs = [EMPTY, triangle(400, 100), triangle(450, 200), triangle(500, 300)];
    const bearings = { 1: 97, 2: 98, 3: 99 };
    const cut = (hmtxLength: number): TrueTypeOutlines => outlinesWithBearings(glyphs, bearings, { longMetrics: 2, hmtxLength });

    it('takes the bearing as 0 when hmtx ends inside the long metric of the glyph, and reads it when the table holds it', () => {
      // The advance of glyph 1 is at bytes 4 and 5 and its bearing at bytes 6 and 7.
      expect(shapeOf(cut(7), 1).points).toEqual([0, 0, 100, 0, 50, 100]);
      expect(shapeOf(cut(8), 1).points).toEqual([97, 0, 197, 0, 147, 100]);
    });

    it('takes the bearing as 0 when hmtx ends before the leftSideBearings entry of the glyph, and reads it when the table holds it', () => {
      // The bearing of glyph 2 is at bytes 8 and 9, and that of glyph 3 at bytes 10 and 11.
      expect(shapeOf(cut(9), 2).points).toEqual([0, 0, 100, 0, 50, 200]);
      expect(shapeOf(cut(10), 2).points).toEqual([98, 0, 198, 0, 148, 200]);
      expect(shapeOf(cut(11), 3).points).toEqual([0, 0, 100, 0, 50, 300]);
      expect(shapeOf(cut(12), 3).points).toEqual([99, 0, 199, 0, 149, 300]);
    });

    it('takes the bearing as 0 when numberOfHMetrics is 0, whatever hmtx holds', () => {
      // With no long metrics, a reader that ignored the count would find the bearing of glyph 1 at bytes 2 and 3, where 77 is written; its own entry holds 97.
      const font = fontOf([EMPTY, triangle(400)]);
      const hmtx = Uint8Array.from(findTable(font, 'hmtx') ?? []);
      hmtx.set(u16(77), 2);
      hmtx.set(u16(97), 6);
      const hhea = Uint8Array.from(findTable(font, 'hhea') ?? []);
      hhea.set([0, 0], 34);
      const outlines = readTrueTypeOutlines(
        tablesOf(
          font,
          new Map([
            ['hmtx', hmtx],
            ['hhea', hhea],
          ]),
        ),
      );
      expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: [0, 0, 100, 0, 50, 100] });
    });
  });

  describe('for a glyph of a program with no horizontal metrics', () => {
    // The bearing 99 is far from the xMin 400, so that a bearing taken as 0, or read anyway, moves the outline.
    const font = fontOf([EMPTY, triangle(400)]);
    const hmtx = Uint8Array.from(findTable(font, 'hmtx') ?? []);
    hmtx.set(u16(99), 6);
    const hhea = Uint8Array.from(findTable(font, 'hhea') ?? []);
    const read = (replace: ReadonlyMap<string, Uint8Array | undefined>): TrueTypeOutlines => readTrueTypeOutlines(tablesOf(font, replace));
    const stored = [400, 0, 500, 0, 450, 100];

    it('places the outline as it is stored when there is no hmtx table', () => {
      expect(shapeOf(read(new Map([['hmtx', undefined]])), 1).points).toEqual(stored);
    });

    it('places the outline as it is stored when there is no hhea table', () => {
      expect(
        shapeOf(
          read(
            new Map([
              ['hmtx', hmtx],
              ['hhea', undefined],
            ]),
          ),
          1,
        ).points,
      ).toEqual(stored);
    });

    it('places the outline as it is stored when hhea is shorter than 36 bytes, and moves it at 36', () => {
      expect(
        shapeOf(
          read(
            new Map([
              ['hmtx', hmtx],
              ['hhea', hhea.subarray(0, 35)],
            ]),
          ),
          1,
        ).points,
      ).toEqual(stored);
      expect(
        shapeOf(
          read(
            new Map([
              ['hmtx', hmtx],
              ['hhea', hhea],
            ]),
          ),
          1,
        ).points,
      ).toEqual([99, 0, 199, 0, 149, 100]);
    });
  });

  it('gives an empty path for a glyph with no data whatever its left side bearing', () => {
    const outlines = outlinesWithBearings([EMPTY, A, { advance: 0 }], { 1: 15, 2: 99 });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [], points: [] });
  });
});

describe('composite glyphs and the first phantom point', () => {
  // The glyph a composite is made of: A has the xMin 10 and B the xMin 5, with the advances 600 and 700.
  const parts: ReadonlyArray<SyntheticGlyph> = [EMPTY, A, B];

  it('places a composite by its own xMin and left side bearing, whatever the bearings of its components', () => {
    // A composite whose header xMin is 110 and left side bearing 130 moves 20; its component A has the bearing 50, which would move it 40.
    const outlines = outlinesWithBearings([...parts, { advance: 910, box: [110, 20, 150, 90], components: [place(1, [100, 0])] }], { 1: 50, 3: 130 });
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [130, 20, 170, 30, 150, 90] });
    expect(outlines.outline(3).advance).toBe(910);
  });

  it('places a composite by a component with USE_MY_METRICS, and gives that glyph advance', () => {
    // A has the xMin 10 and the bearing 50, so that it moves 40; the composite's own bearing 160 for the xMin 110 would move it 50.
    const outlines = outlinesWithBearings(
      [...parts, { advance: 910, box: [110, 20, 150, 90], components: [{ glyph: 1, offset: [100, 0], flags: USE_MY_METRICS }] }],
      {
        1: 50,
        3: 160,
      },
    );
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [150, 20, 190, 30, 170, 90] });
    expect(outlines.outline(3).advance).toBe(600);
  });

  it('takes the metrics of the last component that sets USE_MY_METRICS', () => {
    const outlines = outlinesWithBearings(
      [
        ...parts,
        // Glyph 3: A, then B at 100 with the flag on both.
        {
          advance: 910,
          box: [110, 20, 150, 90],
          components: [
            { glyph: 1, flags: USE_MY_METRICS },
            { glyph: 2, offset: [100, 0], flags: USE_MY_METRICS },
          ],
        },
        // Glyph 4: B, then A at 100 with the flag on both.
        {
          advance: 920,
          box: [110, 20, 150, 90],
          components: [
            { glyph: 2, flags: USE_MY_METRICS },
            { glyph: 1, offset: [100, 0], flags: USE_MY_METRICS },
          ],
        },
        // Glyph 5: A with the flag, then B at 100 without it.
        {
          advance: 930,
          box: [110, 20, 150, 90],
          components: [
            { glyph: 1, flags: USE_MY_METRICS },
            { glyph: 2, offset: [100, 0] },
          ],
        },
      ],
      // A moves 40 and B moves 20; the composites' own bearings would move them 50.
      { 1: 50, 2: 25, 3: 160, 4: 160, 5: 160 },
    );
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [30, 20, 70, 30, 50, 90, 125, 5, 145, 15, 135, 45] });
    expect(outlines.outline(3).advance).toBe(700);
    expect(shapeOf(outlines, 4)).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [45, 5, 65, 15, 55, 45, 150, 20, 190, 30, 170, 90] });
    expect(outlines.outline(4).advance).toBe(600);
    expect(shapeOf(outlines, 5)).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [50, 20, 90, 30, 70, 90, 145, 5, 165, 15, 155, 45] });
    expect(outlines.outline(5).advance).toBe(600);
  });

  describe('through nested composites', () => {
    // Glyph 3 places A with the flag, so that it takes A's metrics (the shift 40 and the advance 600).
    // Glyph 4 places glyph 3 at 10 with the flag, so that it takes the metrics glyph 3 took, A's.
    // Glyph 5 places glyph 6 with the flag, and glyph 6, which sets no flag itself, places B: glyph 5 takes glyph 6's own metrics (the shift 30 and the advance 940), not B's (20 and 700).
    // Glyph 7 places glyph 3 at 10 without the flag, so that it keeps its own metrics (the shift 60 and the advance 950).
    // Glyph 8 places glyph 3 once and is read before glyph 4 where a test needs glyph 3 read before.
    const glyphs: ReadonlyArray<SyntheticGlyph> = [
      EMPTY,
      A,
      B,
      { advance: 910, box: [110, 20, 150, 90], components: [{ glyph: 1, offset: [100, 0], flags: USE_MY_METRICS }] },
      { advance: 920, box: [200, 0, 300, 50], components: [{ glyph: 3, offset: [10, 0], flags: USE_MY_METRICS }] },
      { advance: 930, box: [200, 0, 300, 50], components: [{ glyph: 6, flags: USE_MY_METRICS }] },
      { advance: 940, box: [60, 0, 100, 50], components: [place(2)] },
      { advance: 950, box: [200, 0, 300, 50], components: [place(3, [10, 0])] },
      { advance: 960, box: [200, 0, 300, 50], components: [place(3)] },
    ];
    const bearings = { 1: 50, 2: 25, 3: 160, 4: 230, 5: 300, 6: 90, 7: 260, 8: 400 };
    const expected = {
      4: { points: [160, 20, 200, 30, 180, 90], advance: 600 },
      5: { points: [35, 5, 55, 15, 45, 45], advance: 940 },
      7: { points: [180, 20, 220, 30, 200, 90], advance: 950 },
    } as const;

    it.each([4, 5, 7] as const)('gives glyph %i the metrics of the glyph its flags lead to', glyph => {
      const outlines = outlinesWithBearings(glyphs, bearings);
      const { points, advance } = expected[glyph];
      expect(shapeOf(outlines, glyph).points).toEqual(points);
      expect(outlines.outline(glyph).advance).toBe(advance);
    });

    it('gives the same metrics to a component read before as to one read now', () => {
      const outlines = outlinesWithBearings(glyphs, bearings);
      expect(shapeOf(outlines, 8).points).toEqual([310, 20, 350, 30, 330, 90]);
      for (const glyph of [4, 5, 7] as const) {
        expect(shapeOf(outlines, glyph).points).toEqual(expected[glyph].points);
        expect(outlines.outline(glyph).advance).toBe(expected[glyph].advance);
      }
    });
  });
});

// A `keep` for TrueTypeOutlines `outline` that admits every component asked about, and the units they count together.
const keptUnits = () => {
  let units = 0;
  return {
    keep: (count: number): boolean => {
      units += count;
      return true;
    },
    units: (): number => units,
  };
};

// Glyph 1 has 65,501 points, so that keeping it counts 16 + 65,501 = 65,517 units, and glyph 2 is the component under test; glyph 3 places glyph 1, which a first call reads, and glyph 4 places glyph 2 twice.
const readingWithComponent = (points: number) => {
  const outlines = outlinesOf([
    EMPTY,
    row(65_501),
    row(points),
    { advance: 0, components: [place(1)] },
    { advance: 0, components: [place(2), place(2, [100, 0])] },
  ]);
  const kept = keptUnits();
  outlines.outline(3, undefined, kept.keep);
  const before = kept.units();
  return { before, ...workedOutline(outlines, 4, kept.keep), after: kept.units() };
};

// Glyphs 1 to `count` have no data; glyph count + 1 places glyphs 1 to `kept` once each, and glyph count + 2 places glyphs kept + 1 to count.
const emptyComponents = (count: number, kept: number): TrueTypeOutlines =>
  outlinesOf([
    EMPTY,
    ...Array.from({ length: count }, () => EMPTY),
    { advance: 0, components: Array.from({ length: kept }, (_, index) => place(index + 1)) },
    { advance: 0, components: Array.from({ length: count - kept }, (_, index) => place(kept + index + 1)) },
  ]);

// Glyph 2 is 2,047 placements of A, so that each placement of it adds 1 + 2,047 = 2,048 records.
const placementsOf = (...records: ReadonlyArray<SyntheticComponent>): ReadonlyArray<SyntheticGlyph> => [
  EMPTY,
  A,
  { advance: 0, components: Array.from({ length: 2047 }, () => place(1)) },
  { advance: 0, components: records },
];

// Glyphs 2 to 16 are a chain of 15 composites, glyph k + 1 placing glyph k, and glyph 17 places A 4,000 times.
// Glyph 18, X, places the chain and glyph 17 in the order given, so that X walks 1 + 15 + 1 + 4,000 = 4,017 records and nests 16 levels of composites, itself included.
// Glyph 19, Q, places X, which reaches the 16th level below Q and keeps X for reuse; glyph 20 places A `before` times; glyph 21, P, places glyph 20 and then X; glyph 22, P2, places P.
// Below P2, X stands at level 2 and the lowest composite of the chain at level 17, which a reading with the chain first enters after 1 + 1 + before + 1 + 1 + 14 = before + 18 records; all of X would take P2 to before + 4,020 records.
const limitFixture = (chainFirst: boolean, before: number): Uint8Array => {
  const chain = Array.from({ length: 15 }, (_, index): SyntheticGlyph => ({ advance: 0, components: [place(index + 1)] }));
  return fontOf([
    EMPTY,
    A,
    ...chain,
    { advance: 0, components: Array.from({ length: 4000 }, () => place(1)) },
    { advance: 0, components: chainFirst ? [place(16), place(17)] : [place(17), place(16)] },
    { advance: 0, components: [place(18)] },
    { advance: 0, components: Array.from({ length: before }, () => place(1)) },
    { advance: 0, components: [place(20), place(18)] },
    { advance: 0, components: [place(21)] },
  ]);
};

// The limit the outline of `glyph`, P2 by default, is refused for, or 'drawn' when it is not refused.
const refusalOf = (outlines: TrueTypeOutlines, glyph = 22): ResourceLimitReason | 'drawn' => {
  try {
    outlines.outline(glyph);
  } catch (error) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return 'drawn';
};

// The limit P2 is refused for by a fresh value and by one that read Q first, with the records Q walked.
const refusals = (font: Uint8Array) => {
  const fresh = refusalOf(readTrueTypeOutlines(tablesOf(font)));
  const afterQ = readTrueTypeOutlines(tablesOf(font));
  const { work } = workedOutline(afterQ, 19);
  return { qRecords: work.components, fresh, reused: refusalOf(afterQ) };
};

// Glyphs 2 to 16 are a chain of 15 composites over A, glyph k + 1 placing glyph k, so that D, glyph 16, nests 15 levels of composites; Z, glyph 17, places A 100 times.
// X, glyph 18, places D, Z and D again: X walks 16 + 101 + 16 = 133 records, and first enters a composite at level 15 below itself after 15 records, last after 118 + 14 = 132.
// Y and V, glyphs 19 and 20, each place X; T, glyph 21, places A `before` times and then V, so that below T the lowest composite of the chain stands at level 17, which a reading enters after before + 1 + 1 + 15 records.
const reentryFixture = (before: number): Uint8Array => {
  const chain = Array.from({ length: 15 }, (_, index): SyntheticGlyph => ({ advance: 0, components: [place(index + 1)] }));
  return fontOf([
    EMPTY,
    A,
    ...chain,
    { advance: 0, components: Array.from({ length: 100 }, () => place(1)) },
    { advance: 0, components: [place(16), place(17), place(16, [100, 0])] },
    { advance: 0, components: [place(18)] },
    { advance: 0, components: [place(18)] },
    { advance: 0, components: [...Array.from({ length: before }, () => place(1)), place(20)] },
  ]);
};

// The limit T is refused for by a fresh value and by one that read Y first, which keeps X for reuse, with the records Y walked.
const reentryRefusals = (before: number) => {
  const font = reentryFixture(before);
  const fresh = refusalOf(readTrueTypeOutlines(tablesOf(font)), 21);
  const afterY = readTrueTypeOutlines(tablesOf(font));
  const { work } = workedOutline(afterY, 19);
  return { yRecords: work.components, fresh, reused: refusalOf(afterY, 21) };
};

describe('component glyphs read before', () => {
  // Glyph 2 places A twice, glyph 3 places A once and glyph 4 places glyph 3 twice; glyph 5 places A at 5.
  const glyphs: ReadonlyArray<SyntheticGlyph> = [
    EMPTY,
    A,
    { advance: 0, components: [place(1), place(1, [100, 0])] },
    { advance: 0, components: [place(1)] },
    { advance: 0, components: [place(3), place(3, [100, 0])] },
    { advance: 0, components: [place(1, [5, 0])] },
  ];

  it('adds the points a simple glyph reads and the points of its outline to the work', () => {
    expect(workedOutline(outlinesOf(glyphs), 1)).toMatchObject({ work: { points: 6, components: 0 } });
  });

  it('copies a component placed twice instead of reading it again', () => {
    // Reading A costs 3 points once, each placement copies 3, and the outline has 6: 3 + 3 + 3 + 6; reading A twice would cost 18.
    const { work, shape } = workedOutline(outlinesOf(glyphs), 2);
    expect(shape).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [...A_POINTS, ...shifted(100, 0)] });
    expect(work).toEqual({ points: 15, components: 2 });
  });

  it('copies a component that an earlier outline of the same program read', () => {
    const outlines = outlinesOf(glyphs);
    outlines.outline(2);
    // The component is copied (3) and the outline has 3 points; reading it again would add 3 more.
    const composite = workedOutline(outlines, 5);
    expect(composite.shape).toEqual({ verbs: [M, L, L, Z], points: shifted(5, 0) });
    expect(composite.work).toEqual({ points: 6, components: 1 });
  });

  it('copies a glyph asked for as an outline that an earlier outline read as a component', () => {
    const outlines = outlinesOf(glyphs);
    outlines.outline(2);
    const simple = workedOutline(outlines, 1);
    expect(simple.shape).toEqual({ verbs: [M, L, L, Z], points: A_POINTS });
    expect(simple.work).toEqual({ points: 3, components: 0 });
  });

  it('adds the component records of a composite component placed again, as if it were read again', () => {
    // Glyph 4 has 2 records, and glyph 3 has 1 that the second placement adds again: 3 + 1 = 4 records.
    // Points: A read 3, copied into glyph 3 3, glyph 3 copied twice 3 + 3, the outline 6: 18; reading glyph 3 again would add a copy of A, 21.
    const { work, shape } = workedOutline(outlinesOf(glyphs), 4);
    expect(shape).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [...A_POINTS, ...shifted(100, 0)] });
    expect(work).toEqual({ points: 18, components: 4 });
  });

  describe('up to MAX_REUSED_POINTS units, each kept component counting 16 and its points', () => {
    it('keeps a component that brings the total to 65,536 units', () => {
      // 65,517 + 16 + 3 = 65,536. Read once: 3, copied 3 and 3, the outline 6.
      const { before, work, shape, after } = readingWithComponent(3);
      expect(shape).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [0, 0, 1, 0, 2, 0, 100, 0, 101, 0, 102, 0] });
      expect(work).toEqual({ points: 15, components: 2 });
      expect([before, after]).toEqual([65_517, 65_536]);
    });

    it('does not keep a component that brings the total to 65,537 units, and reads it again', () => {
      // 65,517 + 16 + 4 = 65,537. Read twice: 4 and 4, copied 4 and 4, the outline 8; keeping it would give 20.
      const { before, work, shape, after } = readingWithComponent(4);
      expect(shape).toEqual({ verbs: [M, L, L, L, Z, M, L, L, L, Z], points: [0, 0, 1, 0, 2, 0, 3, 0, 100, 0, 101, 0, 102, 0, 103, 0] });
      expect(work).toEqual({ points: 24, components: 2 });
      expect([before, after]).toEqual([65_517, 65_517]);
    });

    it('keeps 4,096 components with no points, which count 16 units each, and not one more', () => {
      const outlines = emptyComponents(4097, 4096);
      const kept = keptUnits();
      expect(workedOutline(outlines, 4098, kept.keep)).toEqual({ work: { points: 0, components: 4096 }, shape: { verbs: [], points: [] }, advance: 0 });
      expect(kept.units()).toBe(65_536);
      expect(workedOutline(outlines, 4099, kept.keep)).toEqual({ work: { points: 0, components: 1 }, shape: { verbs: [], points: [] }, advance: 0 });
      expect(kept.units()).toBe(65_536);
    });

    it('keeps a component with no points that brings the total to 65,536 units after 4,095 others', () => {
      // 4,095 × 16 = 65,520, and the last of the 4,096 brings 16 more.
      const outlines = emptyComponents(4096, 4095);
      const kept = keptUnits();
      outlines.outline(4097, undefined, kept.keep);
      expect(kept.units()).toBe(65_520);
      outlines.outline(4098, undefined, kept.keep);
      expect(kept.units()).toBe(65_536);
    });
  });

  describe('against the limits of one outline', () => {
    it('places 4,096 component records with a component that is placed again, and refuses 4,097', () => {
      const outlines = outlinesOf([...placementsOf(place(2), place(2, [100, 0])), { advance: 0, components: [place(1), place(2), place(2, [100, 0])] }]);
      const { work, shape } = workedOutline(outlines, 3);
      expect(shape.verbs).toEqual(Array.from({ length: 2 * 2047 }, () => [M, L, L, Z]).flat());
      expect(shape.points).toEqual([...Array.from({ length: 2047 }, () => A_POINTS).flat(), ...Array.from({ length: 2047 }, () => shifted(100, 0)).flat()]);
      // A read 3, 2,047 copies into glyph 2 of 3, glyph 2 copied twice 6,141 each, and the outline 12,282.
      expect(work).toEqual({ points: 30_708, components: 4096 });
      expect(() => outlines.outline(4)).toThrow(ResourceLimitError);
      expect(() => outlines.outline(4)).toThrow(expect.objectContaining({ reason: 'glyph-outline-components' }));
    });

    it('refuses the 4,097th record when it comes from the reuse of a component, not from a record read', () => {
      const outlines = outlinesOf([...placementsOf(place(1), place(2), place(2, [100, 0]))]);
      expect(() => outlines.outline(3)).toThrow(ResourceLimitError);
      expect(() => outlines.outline(3)).toThrow(expect.objectContaining({ reason: 'glyph-outline-components' }));
    });
  });

  describe('against the nesting limit', () => {
    // Glyph k + 1, from 2 to 17, places glyph k at the offset (1, 0), so that glyph k + 1 is a composite with k levels of composite glyphs including itself.
    // Glyph 18 places glyph 17, which reads it and every one below it; glyph 19 places glyph 16 and glyph 20 places glyph 17; glyph 21 places 19 and glyph 22 places 20.
    const chain = Array.from({ length: 16 }, (_, index): SyntheticGlyph => ({ advance: 0, components: [place(index + 1, [1, 0])] }));
    const outlinesRead = (): TrueTypeOutlines => {
      const outlines = outlinesOf([
        EMPTY,
        A,
        ...chain,
        { advance: 0, components: [place(17)] },
        { advance: 0, components: [place(16)] },
        { advance: 0, components: [place(17)] },
        { advance: 0, components: [place(19)] },
        { advance: 0, components: [place(20)] },
      ]);
      outlines.outline(18);
      return outlines;
    };

    it('places a component read before whose levels reach the 16th', () => {
      const { work, shape } = workedOutline(outlinesRead(), 21);
      expect(shape).toEqual({ verbs: [M, L, L, Z], points: shifted(15, 0) });
      // Two records, and the 15 of glyph 16 that its second placement adds; one outline of 3 points copied twice and the outline.
      expect(work).toEqual({ points: 9, components: 17 });
    });

    it('refuses a component read before whose levels reach the 17th', () => {
      const outlines = outlinesRead();
      expect(() => outlines.outline(22)).toThrow(ResourceLimitError);
      expect(() => outlines.outline(22)).toThrow(expect.objectContaining({ reason: 'glyph-outline-depth' }));
    });
  });

  describe('against the limit a reading meets first', () => {
    it('refuses for depth after reuse when a fresh reading meets the depth limit before the record limit', () => {
      // The chain is entered at level 17 after 118 records, long before 4,096.
      expect(refusals(limitFixture(true, 100))).toEqual({ qRecords: 4018, fresh: 'glyph-outline-depth', reused: 'glyph-outline-depth' });
    });

    it('refuses for the records after reuse when a fresh reading meets the record limit before the depth limit', () => {
      // With glyph 17 placed first, the reading passes 4,096 records inside it, before it reaches the chain.
      expect(refusals(limitFixture(false, 100))).toEqual({ qRecords: 4018, fresh: 'glyph-outline-components', reused: 'glyph-outline-components' });
    });

    it('refuses for depth when the chain is entered at the 4,096th record, and for the records at the 4,097th', () => {
      // 4,078 + 18 = 4,096 records before the level-17 composite, and 4,079 + 18 = 4,097.
      expect(refusals(limitFixture(true, 4078))).toEqual({ qRecords: 4018, fresh: 'glyph-outline-depth', reused: 'glyph-outline-depth' });
      expect(refusals(limitFixture(true, 4079))).toEqual({ qRecords: 4018, fresh: 'glyph-outline-components', reused: 'glyph-outline-components' });
    });

    it('refuses for depth after reuse by where a component first enters its deepest level, not where it last does', () => {
      // After Y, T places X at its record before + 2; X first reaches the 17th level below T 15 records later, at or before the 4,096th record for each `before` here but 4,080, and last 132 records later, past the 4,096th for each.
      expect([4000, 4079, 4080].map(reentryRefusals)).toEqual([
        { yRecords: 134, fresh: 'glyph-outline-depth', reused: 'glyph-outline-depth' },
        { yRecords: 134, fresh: 'glyph-outline-depth', reused: 'glyph-outline-depth' },
        { yRecords: 134, fresh: 'glyph-outline-components', reused: 'glyph-outline-components' },
      ]);
    });
  });
});

describe('loca', () => {
  it.each([
    ['Offset32', false],
    ['Offset16', true],
  ] as const)('reads the glyphs of a %s loca table', (_name, shortLoca) => {
    const outlines = outlinesOf(
      [EMPTY, A, B, { advance: 0, components: [place(1, [100, 50]), { glyph: 2, offset: [-8, 4], transform: 'scale', values: [0.5] }] }],
      { shortLoca },
    );
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: A_POINTS });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [M, L, L, Z], points: [5, 5, 25, 15, 15, 45] });
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z, M, L, L, Z], points: [110, 70, 150, 80, 130, 140, -5.5, 6.5, 4.5, 11.5, -0.5, 26.5] });
  });

  it.each([
    ['Offset32', false],
    ['Offset16', true],
  ] as const)('reads a glyph that starts past 65,535 bytes in a %s loca table', (_name, shortLoca) => {
    const outlines = outlinesOf([EMPTY, { advance: 0, data: Array.from({ length: 70_000 }, () => 0) }, A, B], { shortLoca });
    expect(shapeOf(outlines, 1)).toEqual({ verbs: [], points: [] });
    expect(shapeOf(outlines, 2)).toEqual({ verbs: [M, L, L, Z], points: A_POINTS });
    expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: [5, 5, 25, 15, 15, 45] });
  });
});

describe('limits', () => {
  it('follows 16 levels of composite glyphs below a glyph and refuses 17', () => {
    // Glyph 1 is simple and glyph k + 1 places glyph k at the offset (1, 0), so that glyph 18 has 16 composite glyphs below it and glyph 19 has 17.
    const chain = Array.from({ length: 18 }, (_, index): SyntheticGlyph => ({ advance: 0, components: [place(index + 1, [1, 0])] }));
    const outlines = outlinesOf([EMPTY, A, ...chain]);
    expect(shapeOf(outlines, 18)).toEqual({ verbs: [M, L, L, Z], points: shifted(17, 0) });
    expect(() => outlines.outline(19)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(19)).toThrow(expect.objectContaining({ reason: 'glyph-outline-depth' }));
  });

  it('places 4,096 component records and refuses 4,097', () => {
    const outlines = outlinesOf([
      EMPTY,
      A,
      { advance: 0, components: Array.from({ length: 4096 }, () => place(1)) },
      { advance: 0, components: Array.from({ length: 4097 }, () => place(1)) },
    ]);
    const path = outlines.outline(2).path;
    expect(Array.from(path.verbs)).toEqual(Array.from({ length: 4096 }, () => [M, L, L, Z]).flat());
    expect(Array.from(path.points)).toEqual(Array.from({ length: 4096 }, () => A_POINTS).flat());
    expect(() => outlines.outline(3)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(3)).toThrow(expect.objectContaining({ reason: 'glyph-outline-components' }));
  });

  it('counts the component records of nested composite glyphs', () => {
    const outlines = outlinesOf([
      EMPTY,
      A,
      { advance: 0, components: [place(1)] },
      { advance: 0, components: Array.from({ length: 2048 }, () => place(2)) },
      { advance: 0, components: [...Array.from({ length: 2048 }, () => place(2)), place(1)] },
    ]);
    expect(outlines.outline(3).path.verbs.length).toBe(4 * 2048);
    expect(() => outlines.outline(4)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(4)).toThrow(expect.objectContaining({ reason: 'glyph-outline-components' }));
  });

  it('reads a glyph of 16,384 contours and refuses 16,385', () => {
    const outlines = outlinesOf([EMPTY, contoursOf(16_384), contoursOf(16_385)]);
    const path = outlines.outline(1).path;
    expect(path.verbs.length).toBe(3 * 16_384);
    expect(Array.from(path.verbs.subarray(-6))).toEqual([M, L, Z, M, L, Z]);
    expect(Array.from(path.points.subarray(-8))).toEqual([16_382, 0, 16_382, 1, 16_383, 0, 16_383, 1]);
    expect(() => outlines.outline(2)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'glyph-outline-contours' }));
  });

  it('counts a glyph header that claims 16,385 contours before it reads their ends', () => {
    const outlines = outlinesOf([EMPTY, headerOf(16_384), headerOf(16_385)]);
    expect(() => outlines.outline(1)).toThrow(ParseError);
    expect(() => outlines.outline(1)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 10 }));
    expect(() => outlines.outline(2)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'glyph-outline-contours' }));
  });

  it('counts the contours of every component', () => {
    const outlines = outlinesOf([
      EMPTY,
      contoursOf(8192),
      contoursOf(8193),
      { advance: 0, components: [place(1), place(1)] },
      { advance: 0, components: [place(1), place(2)] },
    ]);
    expect(outlines.outline(3).path.verbs.length).toBe(3 * 16_384);
    expect(() => outlines.outline(4)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(4)).toThrow(expect.objectContaining({ reason: 'glyph-outline-contours' }));
  });

  it('reads a glyph of 65,536 points', () => {
    const path = outlinesOf([EMPTY, row(65_536)]).outline(1).path;
    expect(path.verbs.length).toBe(65_537);
    expect(path.points.length).toBe(131_072);
    expect(Array.from(path.points.subarray(-4))).toEqual([65_534, 0, 65_535, 0]);
  });

  it('counts the points of every component, one that draws nothing included', () => {
    const outlines = outlinesOf([
      EMPTY,
      row(65_535),
      { advance: 0, contours: [[pt(0, 0)]] },
      { advance: 0, contours: [[pt(0, 0), pt(1, 0)]] },
      row(65_536),
      { advance: 0, data: composite(record(0x00_22, 1, 0, 0), record(0x00_02, 2, 0, 0)) },
      { advance: 0, data: composite(record(0x00_22, 1, 0, 0), record(0x00_02, 3, 0, 0)) },
      { advance: 0, data: composite(record(0x00_22, 4, 0, 0), record(0x00_02, 2, 0, 0)) },
      { advance: 0, data: composite(record(0x00_22, 1, 0, 0), record(0x00_22, 2, 0, 0), record(0x00_02, 2, 0, 0)) },
    ]);
    expect(outlines.outline(5).path.points.length).toBe(2 * 65_535);
    expect(() => outlines.outline(6)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(6)).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
    expect(() => outlines.outline(7)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(7)).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
    // Two contours of one point add nothing to the path, yet the 65,537 points the components store are one past the limit.
    expect(() => outlines.outline(8)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(8)).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
  });

  it('counts the points implied between consecutive off-curve points', () => {
    // 1 + 1 + 2 × 32,766 + 2 = 65,536 points for the first glyph and 1 + 2 × 32,767 + 2 = 65,537 for the second, from 32,770 stored points each.
    const atLimit: SyntheticGlyph = {
      advance: 0,
      contours: [[pt(0, 0), pt(1, 0), ...Array.from({ length: 32_767 }, (_, index) => pt(index + 2, 10, false)), pt(32_770, 0)]],
    };
    const pastLimit: SyntheticGlyph = {
      advance: 0,
      contours: [[pt(0, 0), ...Array.from({ length: 32_768 }, (_, index) => pt(index + 1, 10, false)), pt(32_770, 0)]],
    };
    const outlines = outlinesOf([EMPTY, atLimit, pastLimit]);
    const path = outlines.outline(1).path;
    expect(path.points.length).toBe(131_072);
    expect(path.verbs.length).toBe(1 + 1 + 32_767 + 1);
    expect(() => outlines.outline(2)).toThrow(ResourceLimitError);
    expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
  });
});

describe('damaged programs', () => {
  const base = fontOf([EMPTY, A, B]);

  const headWith = (edits: ReadonlyArray<readonly [number, number]>): Uint8Array => {
    const head = Uint8Array.from(findTable(base, 'head') ?? []);
    for (const [offset, value] of edits) {
      head.set(u16(value), offset);
    }
    return head;
  };

  const read = (replace: ReadonlyMap<string, Uint8Array | undefined>): TrueTypeOutlines => readTrueTypeOutlines(tablesOf(base, replace));

  it.each([
    ['head', 'font-missing-head'],
    ['maxp', 'font-missing-maxp'],
    ['loca', 'font-missing-loca'],
    ['glyf', 'font-missing-glyf'],
  ] as const)('refuses a program with no %s table', (tag, reason) => {
    expect(() => read(new Map([[tag, undefined]]))).toThrow(ParseError);
    expect(() => read(new Map([[tag, undefined]]))).toThrow(expect.objectContaining({ reason, offset: 0 }));
  });

  it('reads unitsPerEm from 16 to 16,384 and refuses a value outside them', () => {
    expect(read(new Map([['head', headWith([[18, 16]])]])).unitsPerEm).toBe(16);
    expect(read(new Map([['head', headWith([[18, 16_384]])]])).unitsPerEm).toBe(16_384);
    for (const value of [0, 15, 16_385, 65_535]) {
      expect(() => read(new Map([['head', headWith([[18, value]])]]))).toThrow(ParseError);
      expect(() => read(new Map([['head', headWith([[18, value]])]]))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 18 }));
    }
  });

  it('refuses an indexToLocFormat other than 0 and 1', () => {
    expect(() => read(new Map([['head', headWith([[50, 2]])]]))).toThrow(ParseError);
    expect(() => read(new Map([['head', headWith([[50, 2]])]]))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 50 }));
    expect(() => read(new Map([['head', headWith([[50, 0xff_ff]])]]))).toThrow(ParseError);
    expect(() => read(new Map([['head', headWith([[50, 0xff_ff]])]]))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 50 }));
  });

  it('refuses a head table that ends before unitsPerEm or indexToLocFormat, and a maxp table that ends before numGlyphs', () => {
    const head = findTable(base, 'head');
    const maxp = findTable(base, 'maxp');
    expect(() => read(new Map([['head', head?.subarray(0, 18)]]))).toThrow(ParseError);
    expect(() => read(new Map([['head', head?.subarray(0, 18)]]))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 18 }));
    expect(() => read(new Map([['head', head?.subarray(0, 51)]]))).toThrow(ParseError);
    expect(() => read(new Map([['head', head?.subarray(0, 51)]]))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 51 }));
    expect(() => read(new Map([['maxp', maxp?.subarray(0, 4)]]))).toThrow(ParseError);
    expect(() => read(new Map([['maxp', maxp?.subarray(0, 4)]]))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 4 }));
  });

  it.each([
    ['Offset32', false, 4],
    ['Offset16', true, 2],
  ] as const)('reads the glyphs whose offset a short %s loca table holds, the last one to the end of the glyf table', (_name, shortLoca, width) => {
    const font = fontOf([EMPTY, A, B], { shortLoca });
    const loca = findTable(font, 'loca');
    expect(loca?.length).toBe(4 * width);
    const whole = readTrueTypeOutlines(tablesOf(font));
    const cut = (length: number): TrueTypeOutlines => readTrueTypeOutlines(tablesOf(font, new Map([['loca', loca?.subarray(0, length)]])));
    // The offset after the last glyph is missing, whole or in its last byte.
    for (const length of [4 * width - 1, 3 * width]) {
      expect([0, 1, 2].map(glyph => cut(length).outline(glyph))).toStrictEqual([0, 1, 2].map(glyph => whole.outline(glyph)));
    }
    // The offset of glyph 2 is missing too.
    expect(shapeOf(cut(3 * width - 1), 0)).toStrictEqual(shapeOf(whole, 0));
    expect(() => cut(3 * width - 1).outline(2)).toThrow(ParseError);
    expect(() => cut(3 * width - 1).outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 2 * width }));
    // Two offsets give glyph 1 its start; fewer give no glyph but glyph 0, .notdef, and the program is refused whole.
    expect(shapeOf(cut(2 * width), 0)).toStrictEqual(shapeOf(whole, 0));
    for (const length of [0, width, 2 * width - 1]) {
      expect(() => cut(length)).toThrow(ParseError);
      expect(() => cut(length)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: length }));
    }
  });

  describe('loca entries', () => {
    it.each([
      ['Offset32', false],
      ['Offset16', true],
    ] as const)('refuses an entry that ends past the glyf table in a %s loca table', (_name, shortLoca) => {
      const { font, loca, start } = locaOf(shortLoca, (second, end) => [0, 0, second, end + (shortLoca ? 2 : 1)]);
      const outlines = readTrueTypeOutlines(tablesOf(font, new Map([['loca', loca]])));
      expect(shapeOf(outlines, 1)).toEqual({ verbs: [M, L, L, Z], points: A_POINTS });
      expect(() => outlines.outline(2)).toThrow(ParseError);
      expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: start }));
    });

    it.each([
      ['Offset32', false],
      ['Offset16', true],
    ] as const)('refuses an entry that ends before it starts in a %s loca table', (_name, shortLoca) => {
      const { font, loca, start } = locaOf(shortLoca, second => [0, 0, second, second - 2]);
      const outlines = readTrueTypeOutlines(tablesOf(font, new Map([['loca', loca]])));
      expect(() => outlines.outline(2)).toThrow(ParseError);
      expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: start }));
    });

    it.each([
      ['Offset32', false],
      ['Offset16', true],
    ] as const)('refuses an entry shorter than the glyph header in a %s loca table and reads the header at 10 bytes', (_name, shortLoca) => {
      const short = locaOf(shortLoca, second => [0, 0, second, second + 8]);
      const outlines = readTrueTypeOutlines(tablesOf(short.font, new Map([['loca', short.loca]])));
      expect(() => outlines.outline(2)).toThrow(ParseError);
      expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: short.start }));
      const exact = locaOf(shortLoca, second => [0, 0, second, second + 10]);
      const header = readTrueTypeOutlines(tablesOf(exact.font, new Map([['loca', exact.loca]])));
      expect(() => header.outline(2)).toThrow(ParseError);
      expect(() => header.outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: exact.start + 10 }));
    });
  });

  describe('glyph data', () => {
    it.each([
      [9, 0],
      [10, 10],
      [12, 10],
      [14, 16],
      [17, 17],
      [18, 18],
      [19, 19],
      [20, 20],
      [21, 21],
      [22, 22],
      [23, 23],
      [24, 23],
      [25, 25],
      [26, 25],
    ] as const)('refuses a glyph cut to %i bytes with its damage at byte %i of the entry', (length, offset) => {
      expect(outlineOf(RAW.slice(0, length))).toThrow(ParseError);
      expect(outlineOf(RAW.slice(0, length))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 8 + offset }));
    });

    it('reads the glyph whole', () => {
      expect(contents(outlineOf(RAW)())).toEqual({ verbs: [M, L, L, L, Z], points: RAW_PLACED });
    });

    it('refuses contour ends that do not increase and reads ends that do', () => {
      expect(outlineOf(ends(3, 2))).toThrow(ParseError);
      expect(outlineOf(ends(3, 2))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 12 }));
      expect(outlineOf(ends(3, 3))).toThrow(ParseError);
      expect(outlineOf(ends(3, 3))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 12 }));
      expect(outlineOf(ends(3, 4))).toThrow(ParseError);
      expect(outlineOf(ends(3, 4))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 8 + 16 }));
    });

    it('refuses a flag repeated past the last point and reads one repeated to it', () => {
      expect(contents(outlineOf(repeated(1))())).toEqual({ verbs: [M, L, Z], points: [0, 0, 0, 0] });
      expect(outlineOf(repeated(2))).toThrow(ParseError);
      expect(outlineOf(repeated(2))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 15 }));
    });

    it('does not read the glyphs it is not asked for', () => {
      const outlines = outlinesOf([EMPTY, PAD, { advance: 0, data: RAW.slice(0, 20) }, A]);
      expect(shapeOf(outlines, 3)).toEqual({ verbs: [M, L, L, Z], points: A_POINTS });
      expect(() => outlines.outline(2)).toThrow(ParseError);
      expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 8 + 20 }));
    });
  });

  describe('component records', () => {
    it.each([
      ['no record', composite(), 10],
      ['half a record', [...composite(), 0x00, 0x02], 10],
      ['no arguments', composite(record(0x00_02, 0)), 14],
      ['one argument byte', composite(record(0x00_02, 0, ...zeros(1))), 14],
      ['half the argument words', composite(record(0x00_03, 0, ...zeros(3))), 14],
      ['no scale', composite(record(0x00_0a, 0, ...zeros(2 + 1))), 14],
      ['half an x and y scale', composite(record(0x00_42, 0, ...zeros(2 + 3))), 14],
      ['half a 2 × 2 matrix', composite(record(0x00_82, 0, ...zeros(2 + 7))), 14],
      ['half a 2 × 2 matrix after words', composite(record(0x00_83, 0, ...zeros(4 + 7))), 14],
      ['a missing second record', composite(record(0x00_22, 0, ...zeros(2))), 16],
    ] as const)('refuses a composite glyph with %s', (_name, data, offset) => {
      expect(outlineOf(data)).toThrow(ParseError);
      expect(outlineOf(data)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 8 + offset }));
    });

    it.each([
      ['byte arguments', composite(record(0x00_02, 0, ...zeros(2)))],
      ['word arguments', composite(record(0x00_03, 0, ...zeros(4)))],
      ['a scale', composite(record(0x00_0a, 0, ...zeros(2 + 2)))],
      ['an x and y scale', composite(record(0x00_42, 0, ...zeros(2 + 4)))],
      ['a 2 × 2 matrix', composite(record(0x00_82, 0, ...zeros(2 + 8)))],
      ['word arguments and a 2 × 2 matrix', composite(record(0x00_83, 0, ...zeros(4 + 8)))],
    ] as const)('reads a composite glyph that ends with %s', (_name, data) => {
      expect(contents(outlineOf(data)())).toEqual({ verbs: [], points: [] });
    });

    it('refuses a component that names a glyph the program lacks, and one that names the glyph it is in', () => {
      expect(outlineOf(composite(record(0x00_02, 3, 0, 0)))).toThrow(ParseError);
      expect(outlineOf(composite(record(0x00_02, 3, 0, 0)))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 12 }));
      expect(outlineOf(composite(record(0x00_02, 2, 0, 0)))).toThrow(ParseError);
      expect(outlineOf(composite(record(0x00_02, 2, 0, 0)))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 12 }));
    });

    it('refuses components that name each other', () => {
      // Glyph 2 places glyph 3 and glyph 3 places glyph 2; glyph 3 starts at byte 24 of the glyf table, after the 8-byte entry and the 16 bytes of glyph 2.
      const outlines = outlinesOf([
        EMPTY,
        PAD,
        { advance: 0, data: composite(record(0x00_02, 3, 0, 0)) },
        { advance: 0, data: composite(record(0x00_02, 2, 0, 0)) },
      ]);
      expect(() => outlines.outline(2)).toThrow(ParseError);
      expect(() => outlines.outline(2)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 24 + 12 }));
      expect(() => outlines.outline(3)).toThrow(ParseError);
      expect(() => outlines.outline(3)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 8 + 12 }));
    });

    describe('point matching', () => {
      const placed = record(0x00_22, 1, 0, 0);

      it('refuses a first component that matches a point, since the glyph has none yet', () => {
        expect(matching(record(0x00_00, 1, 0, 0))).toThrow(ParseError);
        expect(matching(record(0x00_00, 1, 0, 0))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 41 }));
      });

      it.each([
        ['bytes', record(0x00_00, 1, 4, 0)],
        ['bytes and a scale', record(0x00_08, 1, 4, 0, 0x40, 0)],
        ['words', record(0x00_01, 1, 0, 4, 0, 0)],
        ['words and a 2 × 2 matrix', record(0x00_81, 1, 0, 4, 0, 0, 0x40, 0, 0, 0, 0, 0, 0x40, 0)],
      ] as const)('refuses a point of the glyph assembled so far that it lacks, as %s', (_name, second) => {
        expect(matching(placed, second)).toThrow(ParseError);
        expect(matching(placed, second)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 47 }));
      });

      it('refuses a point of the component that it lacks', () => {
        expect(matching(placed, record(0x00_00, 1, 0, 4))).toThrow(ParseError);
        expect(matching(placed, record(0x00_00, 1, 0, 4))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 47 }));
      });

      it('matches the last point of the glyph assembled so far, and the last point of the component', () => {
        expect(contents(matching(placed, record(0x00_00, 1, 3, 0))())).toEqual({
          verbs: [M, L, L, L, Z, M, L, L, L, Z],
          points: [10, -5, 10, 295, 10, -105, -10, -105, -10, -105, -10, 195, -10, -205, -30, -205],
        });
        expect(contents(matching(placed, record(0x00_00, 1, 0, 3))())).toEqual({
          verbs: [M, L, L, L, Z, M, L, L, L, Z],
          points: [10, -5, 10, 295, 10, -105, -10, -105, 30, 95, 30, 395, 30, -5, 10, -5],
        });
      });
    });
  });

  it('refuses a glyph index outside the program', () => {
    const outlines = outlinesOf([EMPTY, A, B]);
    expect(shapeOf(outlines, 2).points).toEqual([5, 5, 25, 15, 15, 45]);
    for (const glyph of [-1, 3, 1.5, Number.NaN]) {
      expect(() => outlines.outline(glyph)).toThrow(ParseError);
      expect(() => outlines.outline(glyph)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 0 }));
    }
  });
});
