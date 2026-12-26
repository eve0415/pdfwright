import type { AffineMatrix } from '../convert/convertPageToItems.ts';
import type { Fill, Group, Item, PathItem, Point, Segment } from '../model/illustratorDocument.ts';
import type { OutlineTextOptions } from './outlineText.ts';
import type { OpenTypeFont } from '@pdfwright/core';

import {
  InvalidArgumentError,
  MissingGlyphError,
  ResourceLimitError,
  UnsupportedFeatureError,
  cmyk,
  createDocument,
  embedFont,
  loadDocument,
  parseOpenTypeFont,
  pdfDate,
  pt,
  rect,
} from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../../core/src/testing/syntheticTrueType.ts';
import { readIllustratorPdf } from '../read/readIllustratorPdf.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import { labelCff, labelTrueType } from '../testing/labelFonts.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { outlineText } from './outlineText.ts';

const TRUE_TYPE = labelTrueType();
const CFF = labelCff();
const BLACK = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const satisfies Fill;
const LAST_MODIFIED = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });

const line = (x: number, y: number): Segment => ({ kind: 'line', to: [x, y] });
const quadratic = (control: Point, to: Point): Segment => ({ kind: 'quadratic', control, to });
const filled = (...subpaths: ReadonlyArray<readonly [Point, ReadonlyArray<Segment>]>): PathItem => ({
  kind: 'path',
  geometry: { subpaths: subpaths.map(([start, segments]) => ({ start, segments })), fillRule: 'nonzero' },
  fill: BLACK,
});

// The segments `readIllustratorPdf` gives back.
const curve = (control1: Point, control2: Point, to: Point): Segment => ({ kind: 'curve', control1, control2, to, anchor: 'corner' });
const corner = (x: number, y: number): Segment => ({ kind: 'line', to: [x, y], anchor: 'corner' });

// The visible page at 150 dpi.
const render = (bytes: Uint8Array): Uint8ClampedArray => renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 150 } }).rgba;

const write = (items: ReadonlyArray<Item>, size: readonly [number, number] = [50, 50], fractionDigits?: number): Uint8Array =>
  writeIllustratorPdf(
    { artboards: [{ width: size[0], height: size[1] }], layers: [{ name: 'Labels', items }], lastModified: LAST_MODIFIED },
    fractionDigits === undefined ? undefined : { fractionDigits },
  );

// The label, which must have a glyph with an outline.
const outlined = (font: OpenTypeFont, text: string, options: OutlineTextOptions) => {
  const group = outlineText(font, text, options);
  if (group === undefined) {
    throw new Error('the label has no outline');
  }
  return group;
};

// A hairline whose pen no matrix distorts, dashed by `array`, under a matrix that scales x twice as much as y.
const dashedHairline = (array: ReadonlyArray<number>) =>
  outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [2, 0, 0, 1, 10, 10], stroke: { paint: BLACK.paint, width: 0, dash: { array, phase: 0 } } });

// The l stroked with miter joins up to just past a right angle's ratio of √2.
const mitered = (matrix: AffineMatrix) => outlineText(TRUE_TYPE, 'l', { fontSize: 16, matrix, stroke: { paint: BLACK.paint, width: 4, miterLimit: 1.4143 } });

// The points of a group's paths as the model holds them: each subpath's start, and the end and control points of each segment.
const pathPoints = ({ items }: Group): number =>
  items.reduce(
    (total, item) =>
      total +
      (item.kind === 'path'
        ? item.geometry.subpaths.reduce(
            (sum, { segments }) => sum + 1 + segments.reduce((count, { kind }) => count + (kind === 'curve' ? 3 : kind === 'quadratic' ? 2 : 1), 0),
            0,
          )
        : 0),
    0,
  );

const throwsItemPoints = (call: () => Group | undefined): void => {
  expect(call).toThrow(ResourceLimitError);
  expect(call).toThrow(expect.objectContaining({ illustratorReason: 'max-item-points' }));
  expect(call).toThrow(/^outlineText: /u);
};

const throwsMaxItemPointsArgument = (maxItemPoints: number): void => {
  const call = () => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, maxItemPoints });
  expect(call).toThrow(InvalidArgumentError);
  expect(call).toThrow(expect.objectContaining({ argument: 'options.maxItemPoints' }));
  expect(call).toThrow(/^outlineText: /u);
};

// The label `oo` dashed by a hairline under a matrix that scales x twice as much as y, which refuses the stroke once a glyph's path is built and checked against the matrix, so that a label refused for its points has built none.
const dashedLabel = (maxItemPoints: number) =>
  outlineText(TRUE_TYPE, 'oo', {
    fontSize: 16,
    matrix: [2, 0, 0, 1, 10, 10],
    stroke: { paint: BLACK.paint, width: 0, dash: { array: [3], phase: 0 } },
    maxItemPoints,
  });

// One contour of `length` points on the curve, 1,024 to a row.
const pointRow = (length: number) => Array.from({ length }, (_, index) => [index % 1024, Math.floor(index / 1024), true] as const);

describe('outlineText', () => {
  it("places each glyph's outline at its origin and the matrix, marks before their base, quadratic curves kept, one path for each glyph", () => {
    // At 16 points and 1,024 units to the em a font unit is 1/64 pt. `o` is at 0, `=` at 448 units (7 pt) and `x` at 960 units (15 pt); the marks are centred on x's ink, 512 units (8 pt) right of their own origins, the mark above 64 units (1 pt) below its own origin, and drawn before it. The matrix moves the run's origin to (10, 20).
    expect(outlined(TRUE_TYPE, 'o=x̣́', { fontSize: 16, matrix: [1, 0, 0, 1, 10, 20], fill: BLACK })).toStrictEqual({
      kind: 'group',
      items: [
        filled(
          [
            [13, 20],
            [quadratic([10, 20], [10, 23]), quadratic([10, 26], [13, 26]), quadratic([16, 26], [16, 23]), quadratic([16, 20], [13, 20])],
          ],
          [
            [13, 21.5],
            [
              quadratic([14.5, 21.5], [14.5, 23]),
              quadratic([14.5, 24.5], [13, 24.5]),
              quadratic([11.5, 24.5], [11.5, 23]),
              quadratic([11.5, 21.5], [13, 21.5]),
            ],
          ],
        ),
        // The composite's second component is 256 units (4 pt) above its first.
        filled(
          [
            [18, 21],
            [line(18, 23), line(24, 23), line(24, 21)],
          ],
          [
            [18, 25],
            [line(18, 27), line(24, 27), line(24, 25)],
          ],
        ),
        filled([
          [28, 17],
          [line(28, 19), line(30, 19), line(30, 17)],
        ]),
        filled([
          [28, 31],
          [line(28, 33), line(30, 33), line(30, 31)],
        ]),
        filled([
          [26, 20],
          [line(26, 30), line(32, 30), line(32, 20)],
        ]),
      ],
    });
  });

  it("keeps a CFF glyph's cubic curve as a cubic segment, its two control points in order", () => {
    // The counter's bottom side runs from (448, 128) through (384, 48) and (240, 112) to (192, 128) in font units, 1/64 pt each at 16 points.
    expect(outlined(CFF, 'あ', { fontSize: 16, matrix: [1, 0, 0, 1, 10, 20], fill: BLACK })).toStrictEqual({
      kind: 'group',
      items: [
        filled(
          [
            [11, 20],
            [line(19, 20), line(19, 28), line(11, 28)],
          ],
          [
            [13, 22],
            [line(13, 26), line(17, 26), line(17, 22), { kind: 'curve', control1: [16, 20.75], control2: [13.75, 21.75], to: [13, 22] }],
          ],
        ),
      ],
    });
  });

  it('writes the label as a group of paths, a glyph of several contours a compound path, that reads back as cubic curves at the same points in the same order', () => {
    const bytes = write([outlined(TRUE_TYPE, 'o=x̣́', { fontSize: 16, matrix: [1, 0, 0, 1, 10, 20], fill: BLACK })]);
    const read = readIllustratorPdf(bytes, { zstandard: decodeZstandard });
    const written = (...subpaths: ReadonlyArray<readonly [Point, ReadonlyArray<Segment>]>): PathItem => ({
      kind: 'path',
      locked: false,
      geometry: { subpaths: subpaths.map(([start, segments]) => ({ start, segments, closed: true })), fillRule: 'nonzero' },
      fill: { ...BLACK, overprint: false },
    });
    // A quadratic curve from P0 through C to P1 is the cubic curve through P0 + 2/3·(C − P0) and P1 + 2/3·(C − P1).
    expect([read.skipped, read.document.layers.map(({ items }) => items)]).toStrictEqual([
      [],
      [
        [
          {
            kind: 'group',
            locked: false,
            opacity: 1,
            isolated: false,
            blendMode: 'Normal',
            items: [
              written(
                [
                  [13, 20],
                  [
                    curve([11, 20], [10, 21], [10, 23]),
                    curve([10, 25], [11, 26], [13, 26]),
                    curve([15, 26], [16, 25], [16, 23]),
                    curve([16, 21], [15, 20], [13, 20]),
                  ],
                ],
                [
                  [13, 21.5],
                  [
                    curve([14, 21.5], [14.5, 22], [14.5, 23]),
                    curve([14.5, 24], [14, 24.5], [13, 24.5]),
                    curve([12, 24.5], [11.5, 24], [11.5, 23]),
                    curve([11.5, 22], [12, 21.5], [13, 21.5]),
                  ],
                ],
              ),
              // The writer adds the line back to the start of a closed subpath that does not end there.
              written(
                [
                  [18, 21],
                  [corner(18, 23), corner(24, 23), corner(24, 21), corner(18, 21)],
                ],
                [
                  [18, 25],
                  [corner(18, 27), corner(24, 27), corner(24, 25), corner(18, 25)],
                ],
              ),
              written([
                [28, 17],
                [corner(28, 19), corner(30, 19), corner(30, 17), corner(28, 17)],
              ]),
              written([
                [28, 31],
                [corner(28, 33), corner(30, 33), corner(30, 31), corner(28, 31)],
              ]),
              written([
                [26, 20],
                [corner(26, 30), corner(32, 30), corner(32, 20), corner(26, 20)],
              ]),
            ],
          },
        ],
      ],
    ]);
  });

  it('adds each glyph origin before the matrix maps the run, here a quarter turn anticlockwise', () => {
    // (x, y) in the run maps to (100 − y, 50 + x); `=` starts 7 pt along the run, so its bars lie 7 pt further up than a matrix applied before the origin would put them.
    expect(outlined(TRUE_TYPE, 'o=', { fontSize: 16, matrix: [0, 1, -1, 0, 100, 50], fill: BLACK }).items).toStrictEqual([
      filled(
        [
          [100, 53],
          [quadratic([100, 50], [97, 50]), quadratic([94, 50], [94, 53]), quadratic([94, 56], [97, 56]), quadratic([100, 56], [100, 53])],
        ],
        [
          [98.5, 53],
          [quadratic([98.5, 54.5], [97, 54.5]), quadratic([95.5, 54.5], [95.5, 53]), quadratic([95.5, 51.5], [97, 51.5]), quadratic([98.5, 51.5], [98.5, 53])],
        ],
      ),
      filled(
        [
          [99, 58],
          [line(97, 58), line(97, 64), line(99, 64)],
        ],
        [
          [95, 58],
          [line(93, 58), line(93, 64), line(95, 64)],
        ],
      ),
    ]);
  });

  it('draws marks after their base at their nominal advances with marks: leave', () => {
    const items = outlined(TRUE_TYPE, 'x̣́', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, marks: 'leave' }).items;
    // The base is drawn first, and both marks at its advance, 8 pt, which their ink lies 5 pt left of; the mark above is not moved down, so it lies 1 pt higher than when placed.
    expect(items.map(item => (item.kind === 'path' ? item.geometry.subpaths.map(({ start }) => start) : []))).toStrictEqual([[[1, 0]], [[3, -3]], [[3, 12]]]);
  });

  it('gives a stroke and a fill to every glyph, the stroke at its width times the scale of a matrix that scales both axes alike', () => {
    const stroke = { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 0.25 } as const;
    const group = outlined(TRUE_TYPE, 'o=', { fontSize: 16, matrix: [0, 2, -2, 0, 0, 0], fill: BLACK, stroke });
    expect(group.items.map(item => (item.kind === 'path' ? [item.fill, item.stroke] : []))).toStrictEqual([
      [BLACK, { ...stroke, width: 0.5 }],
      [BLACK, { ...stroke, width: 0.5 }],
    ]);
    const strokedOnly = outlined(TRUE_TYPE, 'o', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], stroke });
    expect(strokedOnly.items.map(item => (item.kind === 'path' ? [item.fill, item.stroke] : []))).toStrictEqual([[undefined, stroke]]);
    expect(readIllustratorPdf(write([strokedOnly]), { zstandard: decodeZstandard }).document.layers[0]?.items).toMatchObject([
      { kind: 'group', items: [{ kind: 'path', stroke: { paint: stroke.paint, width: 0.25 } }] },
    ]);
  });

  it("converts a stroke whose pen the matrix moves by 0.01 pt between its axes, and refuses one it moves further, by the converter's rule", () => {
    // [2 0 0 1] has the singular values 2 and 1, so a pen of width w moves w · (2 − 1) / 4 between its axes and is written at w · (2 + 1) / 2; 0.04 moves exactly 0.01, and the next double above it, 0.04 + 2⁻⁵⁷, moves further.
    const paint = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
    const label = (width: number) => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [2, 0, 0, 1, 10, 10], stroke: { paint, width } });
    expect(label(0.04)?.items).toMatchObject([{ stroke: { paint, width: (0.04 * 3) / 2 } }]);
    const past = 0.04 + 2 ** -57;
    expect(past).toBeGreaterThan(0.04);
    expect(() => label(past)).toThrow(UnsupportedFeatureError);
    expect(() => label(past)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
    expect(() => label(1)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
    // A fill alone is not refused under the same matrix.
    expect(outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [2, 0, 0, 1, 10, 10], fill: BLACK })?.items).toHaveLength(1);
  });

  // The dash is measured in the run's space as the width is, and the miter limit is a ratio (ISO 32000-1:2008, 8.4.3.5 and 8.4.3.6).
  it('writes a stroke style with its dash times the scale of the matrix and its miter limit as given', () => {
    const style = { cap: 'round', join: 'bevel', miterLimit: 4 } as const;
    const stroke = { paint: BLACK.paint, width: 0.25, ...style, dash: { array: [3, { numerator: 1n, denominator: 2n }], phase: 0.75 } } as const;
    const group = outlined(TRUE_TYPE, 'o', { fontSize: 16, matrix: [0, 2, -2, 0, 50, 10], stroke });
    const written = { paint: BLACK.paint, width: 0.5, ...style, dash: { array: [6, 1], phase: 1.5 } };
    expect(group.items.map(item => (item.kind === 'path' ? item.stroke : undefined))).toStrictEqual([written]);
    expect(readIllustratorPdf(write([group]), { zstandard: decodeZstandard }).document.layers[0]?.items).toMatchObject([
      { kind: 'group', items: [{ kind: 'path', stroke: written }] },
    ]);
  });

  it('refuses a dashed stroke whose dashes the matrix scales unevenly, and not the same stroke solid', () => {
    expect(() => dashedHairline([3])).toThrow(UnsupportedFeatureError);
    expect(() => dashedHairline([3])).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
    expect(dashedHairline([])?.items).toHaveLength(1);
  });

  // The l is a rectangle, whose corners are right angles in the run's space, of a miter length √2 times the width (ISO 32000-1:2008, 8.4.3.5), which the matrix narrows and widens.
  it('refuses a stroke whose corners the matrix turns from miters into bevels, and not one a mirror draws', () => {
    const skewed: AffineMatrix = [1, 0.001, 0.001, 1, 10, 10];
    expect(() => mitered(skewed)).toThrow(UnsupportedFeatureError);
    expect(() => mitered(skewed)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
    expect(mitered([-2, 0, 0, 2, 50, 10])?.items).toMatchObject([{ stroke: { width: 8 } }]);
  });

  it('returns undefined for a label whose glyphs have no outline, which the writer would refuse as an empty group', () => {
    expect(outlineText(TRUE_TYPE, '  ', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toBeUndefined();
    expect(outlineText(TRUE_TYPE, '', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toBeUndefined();
    // A space between glyphs moves the next one, 384 + 256 units on, and adds no path; `l` is drawn 128 units right of its first point, (64, 0).
    expect(
      outlined(TRUE_TYPE, 'l l', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK }).items.map(item =>
        item.kind === 'path' ? item.geometry.subpaths[0]?.start : undefined,
      ),
    ).toStrictEqual([
      [3, 0],
      [13, 0],
    ]);
  });

  it('requires a fill or a stroke, and a matrix of six finite numbers whose determinant is finite and not 0', () => {
    expect(() => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0] })).toThrow(InvalidArgumentError);
    expect(() => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0] })).toThrow(expect.objectContaining({ argument: 'options' }));
    for (const matrix of [
      [1, 0, 2, 0, 0, 0],
      [1, 0, 0, 1, Number.NaN, 0],
      [1, 0, 0, Number.POSITIVE_INFINITY, 0, 0],
      [1e200, 0, 0, 1e200, 0, 0],
    ] as const) {
      expect(() => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix, fill: BLACK })).toThrow(InvalidArgumentError);
      expect(() => outlineText(TRUE_TYPE, 'o', { fontSize: 16, matrix, fill: BLACK })).toThrow(expect.objectContaining({ argument: 'options.matrix' }));
    }
  });

  it('takes a font size as textWidth does, 0 included, and passes the font errors on', () => {
    expect(outlined(TRUE_TYPE, 'l', { fontSize: 0, matrix: [1, 0, 0, 1, 7, 9], fill: BLACK }).items).toStrictEqual([
      filled([
        [7, 9],
        [line(7, 9), line(7, 9), line(7, 9)],
      ]),
    ]);
    expect(() => outlineText(TRUE_TYPE, 'l', { fontSize: -0.000001, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toThrow(InvalidArgumentError);
    expect(() => outlineText(TRUE_TYPE, 'l', { fontSize: Number.NaN, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toThrow(InvalidArgumentError);
    expect(() => outlineText(TRUE_TYPE, 'o一', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toThrow(MissingGlyphError);
    expect(() => outlineText(TRUE_TYPE, 'o一', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK })).toThrow(
      expect.objectContaining({ codePoint: 0x4e_00, index: 1 }),
    );
    // With missingGlyph: notdef the unmapped character is .notdef, a rectangle 7 pt along the run.
    expect(
      outlined(TRUE_TYPE, 'o一', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, missingGlyph: 'notdef' }).items.map(item =>
        item.kind === 'path' ? item.geometry.subpaths.map(({ start }) => start) : [],
      ),
    ).toStrictEqual([
      [
        [3, 0],
        [3, 1.5],
      ],
      [[8, 0]],
    ]);
  });

  it('draws the same pixels on the visible page as show draws the same text, for TrueType and CFF glyphs, a composite, placed marks and a glyph whose left side bearing is not its xMin', () => {
    const [width, height] = [300, 140];
    const size = 64;
    // The CFF run is at 171 60, not 170 60: there the upper right corner of its counter, at 198 84, falls exactly half a pixel across at 150 dpi, which the show page reaches as 412.5 through glyph space × Trm × the device matrix and the label page as 412.50000000000006 through 198 × the device matrix, and that one ulp rounds the coverage of the pixel at the corner one level apart.
    const runs = [
      { font: TRUE_TYPE, text: 'o=x̣́', x: 20, y: 60 },
      { font: CFF, text: 'あ', x: 171, y: 60 },
      { font: TRUE_TYPE, text: 'l', x: 240, y: 60 },
    ] as const;
    const document = createDocument({ fractionDigits: 10 });
    const handles = new Map(runs.map(({ font }) => [font, embedFont(document, font)]));
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(width), pt(height)) }).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 1));
      for (const { font, text, x, y } of runs) {
        const handle = handles.get(font);
        if (handle === undefined) {
          throw new Error('the font is not embedded');
        }
        content.text(builder => {
          builder.font(handle, size);
          builder.matrix(1, 0, 0, 1, x, y);
          builder.show(text);
        });
      }
    });
    const shown = render(document.save().toBytes());
    // `shift` moves the last label left by that much, as a reading that ignored its glyph's left side bearing would.
    const labels = (shift: number) =>
      render(
        write(
          runs.map(({ font, text, x, y }, index) =>
            outlined(font, text, { fontSize: size, matrix: [1, 0, 0, 1, index === 2 ? x - shift : x, y], fill: BLACK }),
          ),
          [width, height],
          10,
        ),
      );
    const differing = (pixels: Uint8ClampedArray) => pixels.filter((value, index) => value !== shown[index]).length;
    expect(differing(labels(0))).toBe(0);
    // (192 − 64) units at 64 points and 1,024 units to the em is 8 pt.
    expect(differing(labels(8))).toBeGreaterThan(0);
  });

  describe('maxItemPoints', () => {
    // `o` is two contours of a start and four quadratic curves, 2 × (1 + 4 × 2) = 18 points; `l` a start and three lines, 4; `=` two bars of 4; a space none.
    it.each([
      { text: 'o l=o', points: 48 },
      { text: 'ooo', points: 54 },
    ])("counts each glyph's points each time the label shows it: $text holds $points", ({ text, points }) => {
      const options = { fontSize: 16, matrix: [1, 0, 0, 1, 10, 20], fill: BLACK } as const;
      const group = outlined(TRUE_TYPE, text, { ...options, maxItemPoints: points });
      expect(group).toStrictEqual(outlined(TRUE_TYPE, text, options));
      expect(pathPoints(group)).toBe(points);
      throwsItemPoints(() => outlineText(TRUE_TYPE, text, { ...options, maxItemPoints: points - 1 }));
    });

    it('refuses the label whole before it builds the path of any glyph', () => {
      throwsItemPoints(() => dashedLabel(35));
      expect(() => dashedLabel(36)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
    });

    it('takes a positive safe integer, checked before the label is laid out', () => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
        throwsMaxItemPointsArgument(value);
      }
      // 一 is mapped to no glyph, which a limit that is refused does not reach.
      expect(() => outlineText(TRUE_TYPE, '一', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, maxItemPoints: 0 })).toThrow(
        expect.objectContaining({ argument: 'options.maxItemPoints' }),
      );
      expect(outlineText(TRUE_TYPE, ' ', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, maxItemPoints: 1 })).toBeUndefined();
      expect(outlined(TRUE_TYPE, 'o', { fontSize: 16, matrix: [1, 0, 0, 1, 0, 0], fill: BLACK, maxItemPoints: Number.MAX_SAFE_INTEGER }).items).toHaveLength(1);
    });

    it('is 2,097,152 by default, which 32 glyphs of 65,535 points and one of 32 reach and one of 33 pass by one point', () => {
      // `a` is one contour of 65,535 points on the curve, `b` one of 33 and `c` one of 32.
      const font = parseOpenTypeFont(
        syntheticTrueType({
          name: 'Points',
          glyphs: [
            { advance: 512, box: [0, 0, 512, 512] },
            { advance: 0, contours: [pointRow(65_535)] },
            { advance: 0, contours: [pointRow(33)] },
            { advance: 0, contours: [pointRow(32)] },
          ],
          characters: [
            [0x61, 1],
            [0x62, 2],
            [0x63, 3],
          ],
        }),
      );
      expect([1, 2, 3].map(glyph => font.glyphOutline(glyph)?.points.length)).toStrictEqual([2 * 65_535, 2 * 33, 2 * 32]);
      const filledLabel = { fontSize: 12, matrix: [1, 0, 0, 1, 100, 100], fill: BLACK } as const;
      throwsItemPoints(() => outlineText(font, `${'a'.repeat(32)}b`, filledLabel));
      // A label within the limit is built, glyph by glyph, which a dashed hairline under a matrix that scales x twice as much as y refuses at the first `a`, before the other 2,031,617 points are built.
      const dashed = { fontSize: 12, matrix: [2, 0, 0, 1, 100, 100], stroke: { paint: BLACK.paint, width: 0, dash: { array: [3], phase: 0 } } } as const;
      expect(() => outlineText(font, `${'a'.repeat(32)}c`, dashed)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-stroke-transform' }));
      throwsItemPoints(() => outlineText(font, `${'a'.repeat(32)}b`, dashed));
    });
  });
});
