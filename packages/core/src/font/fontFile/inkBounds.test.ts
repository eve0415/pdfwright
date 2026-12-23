import type { SyntheticCffGlyph } from '../../testing/syntheticCff.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { pt } from '../../length/length.ts';
import { renderPage } from '../../render/renderPage.ts';
import { dictNumber, syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { embedFont } from '../embed/embedFont.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// At 1,024 units to the em every box and advance below is a multiple of 1/32 em, so each edge and each mark offset is exact in binary and boxes compare exactly.
const UNITS_PER_EM = 1024;
const SHARED = [
  { advance: 512, box: [64, 0, 448, 768] },
  { advance: 704, box: [32, -64, 608, 704] },
  { advance: 576, box: [-32, 128, 512, 640] },
  { advance: 256 },
  // Two marks below (canonical combining class 220) that lie left of their own origins, so that drawing them unplaced or unstacked moves the box; the first advances, so that a placed mark that moved the pen would move the glyph after it.
  { advance: 64, box: [-192, 0, -64, 128] },
  { advance: 0, box: [-256, 32, -32, 96] },
] as const satisfies Array<SyntheticGlyph & SyntheticCffGlyph>;
const CHARACTERS = [
  [0x41, 1],
  [0x42, 2],
  [0x20, 3],
  [0x3_23, 4],
  [0x3_24, 5],
] as const;

// Type 2 integer operands (Adobe Technical Note #5177, 3.2): one byte to 107 and two bytes to 1131.
const operands = (...values: ReadonlyArray<number>): Array<number> =>
  values.flatMap(value => (Math.abs(value) <= 107 ? [value + 139] : [(value < 0 ? 251 : 247) + ((Math.abs(value) - 108) >> 8), (Math.abs(value) - 108) & 255]));
// From the origin through control points (0, 128) and (128, 128) to (128, 0): the curve's top is 96 at t = 0.5, below its control points.
const CURVE = [139, 139, 21, ...operands(0, 128, 128, 0, 0, -128), 8, 14];

const TRUE_TYPE = parseOpenTypeFont(
  syntheticTrueType({
    name: 'Ink-TrueType',
    unitsPerEm: UNITS_PER_EM,
    // A space stored as a glyph of no contours, whose header box is all zeros.
    glyphs: [...SHARED, { advance: 256, contours: [] }],
    characters: [...CHARACTERS, [0xa0, 6]],
  }),
);
const CFF = parseOpenTypeFont(
  syntheticCff({
    name: 'Ink-CFF',
    unitsPerEm: UNITS_PER_EM,
    glyphs: [...SHARED, { advance: 192, data: CURVE }],
    characters: [...CHARACTERS, [0x43, 6]],
  }),
);

// The class name and reason of the error a call throws; any other outcome fails the test.
const refusal = (call: () => void): readonly [string, string | undefined] => {
  try {
    call();
  } catch (error) {
    if (error instanceof Error) {
      return [error.name, 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined];
    }
    throw error;
  }
  throw new Error('the call did not throw');
};

describe('text ink boxes', () => {
  it.each([
    ['TrueType', TRUE_TYPE],
    ['CFF', CFF],
  ] as const)('unions the %s boxes of the glyphs at their pen positions, in the units of the size', (_, font) => {
    expect(font.inkBounds('BA', 12)).toStrictEqual([-0.375, -0.75, 13.875, 8.25]);
    // At a size equal to unitsPerEm the box is in font units.
    expect(font.inkBounds('BA', UNITS_PER_EM)).toStrictEqual([-32, -64, 1184, 704]);
    // A space moves the pen and adds no ink, before or after.
    expect(font.inkBounds(' A', UNITS_PER_EM)).toStrictEqual([288, -64, 864, 704]);
    expect(font.inkBounds('BA ', UNITS_PER_EM)).toStrictEqual([-32, -64, 1184, 704]);
    expect(Object.isFrozen(font.inkBounds('A', 12))).toBe(true);
  });

  it("takes a CFF glyph's box from its curve's extrema, not its control points", () => {
    expect(CFF.inkBounds('C', UNITS_PER_EM)).toStrictEqual([0, 0, 128, 96]);
    expect(CFF.inkBounds('CB', 16)).toStrictEqual([0, 0, 11, 10]);
  });

  it.each([
    ['TrueType', TRUE_TYPE],
    ['CFF', CFF],
  ] as const)('places %s marks below their base and below each other as show does, or after it with marks: leave', (_, font) => {
    // The base's ink centre is 320 units, so the first mark moves 448 units right and 256 down, under the base's bottom with a gap of 1/16 em; the second moves 464 right and 416 down, under the first.
    expect(font.inkBounds('A\u0323', UNITS_PER_EM)).toStrictEqual([32, -256, 608, 704]);
    expect(font.inkBounds('A\u0323\u0324', UNITS_PER_EM)).toStrictEqual([32, -384, 608, 704]);
    expect(font.inkBounds('A\u0323\u0324', UNITS_PER_EM, { marks: 'place' })).toStrictEqual([32, -384, 608, 704]);
    // A placed mark keeps the pen at its base's advance, and the glyph after it starts there.
    expect(font.inkBounds('A\u0323\u0324B', UNITS_PER_EM)).toStrictEqual([32, -384, 1216, 704]);
    // Left at their nominal advances, the marks are drawn at the pen after the base, the second 64 units after the first.
    expect(font.inkBounds('A\u0323\u0324', UNITS_PER_EM, { marks: 'leave' })).toStrictEqual([32, -64, 736, 704]);
  });

  it('draws .notdef for an unmapped character and nothing for an unmapped default-ignorable one', () => {
    for (const font of [TRUE_TYPE, CFF]) {
      expect(font.inkBounds('B\u4e00', UNITS_PER_EM)).toStrictEqual([-32, 0, 1024, 768]);
      expect(font.inkBounds('\u4e00', UNITS_PER_EM)).toStrictEqual([64, 0, 448, 768]);
      expect(font.inkBounds('B\u200bA', UNITS_PER_EM)).toStrictEqual([-32, -64, 1184, 704]);
    }
  });

  it('gives undefined for text without ink, a space stored as a glyph of no contours included', () => {
    for (const font of [TRUE_TYPE, CFF]) {
      expect(font.inkBounds('', 12)).toBeUndefined();
      expect(font.inkBounds('', 0)).toBeUndefined();
      expect(font.inkBounds('   ', 12)).toBeUndefined();
      expect(font.inkBounds('\u200b', 12)).toBeUndefined();
    }
    expect(TRUE_TYPE.glyphBounds(6)).toBeUndefined();
    expect(TRUE_TYPE.inkBounds('\u00a0', 12)).toBeUndefined();
    expect(TRUE_TYPE.inkBounds('A\u00a0\u00a0', UNITS_PER_EM)).toStrictEqual([32, -64, 608, 704]);
  });

  it('gives the zero box at size 0 and refuses a size below 0 or not finite and an unknown marks value, as textWidth does', () => {
    for (const font of [TRUE_TYPE, CFF]) {
      expect(font.inkBounds('BA\u0323', 0)).toStrictEqual([0, 0, 0, 0]);
      for (const size of [-0.000001, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => font.inkBounds('A', size)).toThrow(InvalidArgumentError);
        expect(refusal(() => font.inkBounds('A', size))).toStrictEqual(refusal(() => font.textWidth('A', size)));
      }
      const marks = { marks: 'place' } as const;
      Reflect.set(marks, 'marks', 'stack');
      expect(() => font.inkBounds('A', 12, marks)).toThrow(InvalidArgumentError);
      expect(() => font.inkBounds('A', 12, marks)).toThrow(expect.objectContaining({ reason: 'text-marks' }));
    }
  });

  it('refuses a combining cluster longer than 256 UTF-16 code units, as textWidth does', () => {
    const cluster = `A${'\u0323'.repeat(255)}`;
    expect(TRUE_TYPE.inkBounds(cluster, UNITS_PER_EM)?.[3]).toBe(704);
    expect(() => TRUE_TYPE.inkBounds(`${cluster}\u0323`, 12)).toThrow(ResourceLimitError);
    expect(() => TRUE_TYPE.inkBounds(`${cluster}\u0323`, 12)).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });

  it('throws as glyphBounds does for a glyph whose box cannot be read', () => {
    const scaled = parseOpenTypeFont(
      syntheticCff({
        name: 'Ink-Half',
        unitsPerEm: 1000,
        glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 100, 100] }],
        characters: [[0x41, 1]],
        extraDict: { top: [...[1 / 2000, 0, 0, 1 / 2000, 0, 0].flatMap(dictNumber), 12, 7] },
      }),
    );
    expect(scaled.inkBounds('', 12)).toBeUndefined();
    expect(() => scaled.inkBounds('A', 12)).toThrow(UnsupportedFeatureError);
    expect(() => scaled.inkBounds('A', 12)).toThrow(expect.objectContaining({ reason: 'font-cff-font-matrix' }));
  });
});

// The union of each character's glyphBounds moved by the advance widths before it, an independent computation for text without marks.
const expectedInk = (font: OpenTypeFont, text: string, size: number): ReadonlyArray<number> | undefined => {
  let pen = 0;
  let box: Array<number> | undefined;
  for (const character of text) {
    const glyph = font.glyphId(character.codePointAt(0) ?? 0);
    const ink = font.glyphBounds(glyph);
    if (ink !== undefined) {
      const edges = [
        ((pen + ink[0]) / UNITS_PER_EM) * size,
        (ink[1] / UNITS_PER_EM) * size,
        ((pen + ink[2]) / UNITS_PER_EM) * size,
        (ink[3] / UNITS_PER_EM) * size,
      ];
      box =
        box === undefined
          ? edges
          : [
              Math.min(box[0] ?? 0, edges[0] ?? 0),
              Math.min(box[1] ?? 0, edges[1] ?? 0),
              Math.max(box[2] ?? 0, edges[2] ?? 0),
              Math.max(box[3] ?? 0, edges[3] ?? 0),
            ];
    }
    pen += font.advanceWidth(glyph);
  }
  return box?.map(edge => edge + 0);
};

describe('properties', () => {
  it('equals the union of glyphBounds moved by the cumulative advance widths for text without marks', async () => {
    const alphabet = fc.constantFrom('A', 'B', ' ', '\u4e00', '\u00a0', 'C');
    await fc.assert(
      fc.property(
        fc.constantFrom(TRUE_TYPE, CFF),
        fc.array(alphabet, { maxLength: 12 }).map(characters => characters.join('')),
        fc.double({ min: 0, max: 1000, noNaN: true }),
        (font, text, size) => {
          expect(font.inkBounds(text, size)).toStrictEqual(expectedInk(font, text, size));
        },
      ),
    );
  });
});

describe('text ink boxes against the renderer', () => {
  it('agrees within one pixel with the ink renderPage draws for the same show call', () => {
    // At 64 points a unit is 1/16 point, so each edge of these rectangles lies on a pixel boundary at 72 pixels an inch.
    const size = 64;
    const [originX, originY] = [40, 60];
    const text = 'BA\u0323\u0324 \u4e00';
    const document = createDocument();
    const font = embedFont(document, TRUE_TYPE);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(120)) }).draw(content => {
      content.text(builder => {
        builder.font(font, size);
        builder.matrix(1, 0, 0, 1, originX, originY);
        builder.show(text, { missingGlyph: 'notdef' });
      });
    });
    const page = renderPage(loadDocument(document.save().toBytes()), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let row = 0; row < page.height; row++) {
      for (let column = 0; column < page.width; column++) {
        const at = 4 * (row * page.width + column);
        if (page.rgba[at] !== 255 || page.rgba[at + 1] !== 255 || page.rgba[at + 2] !== 255) {
          [left, right] = [Math.min(left, column), Math.max(right, column + 1)];
          // Rows run from the top, and y from the bottom.
          [bottom, top] = [Math.min(bottom, page.height - row - 1), Math.max(top, page.height - row)];
        }
      }
    }
    const ink = TRUE_TYPE.inkBounds(text, size);
    // B, then A with its two marks stacked below it, a space, and .notdef for U+4E00.
    expect(ink).toStrictEqual([-2, -24, 124, 48]);
    const drawn = [left - originX, bottom - originY, right - originX, top - originY];
    expect(drawn.map((edge, index) => Math.abs(edge - (ink?.[index] ?? Number.NaN)) <= 1)).toStrictEqual([true, true, true, true]);
  });
});
