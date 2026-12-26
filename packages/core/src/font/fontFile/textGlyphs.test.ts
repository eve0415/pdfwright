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
import { MissingGlyphError } from '../../error/validationError.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { pt } from '../../length/length.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { embedFont } from '../embed/embedFont.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// At 1,024 units to the em every box and advance below is a multiple of 1/32 em, so each position, mark offsets included, is exact in binary.
const UNITS_PER_EM = 1024;
const GLYPHS = [
  { advance: 512, box: [64, 0, 448, 768] },
  { advance: 704, box: [32, -64, 608, 704] },
  { advance: 576, box: [-32, 128, 512, 640] },
  { advance: 256 },
  // Two marks below (canonical combining class 220) that lie left of their own origins; the first advances, so that a placed mark that moved the pen would move the glyph after it.
  { advance: 64, box: [-192, 0, -64, 128] },
  { advance: 0, box: [-256, 32, -32, 96] },
  // A mark below whose ink lies right of A's ink centre, so that placing it under A moves it left of A's origin.
  { advance: 0, box: [608, -192, 800, -128] },
] as const satisfies Array<SyntheticGlyph & SyntheticCffGlyph>;
const CHARACTERS = [
  [0x41, 1],
  [0x42, 2],
  [0x20, 3],
  [0x3_23, 4],
  [0x3_24, 5],
  [0x3_25, 6],
] as const;

const TRUE_TYPE = parseOpenTypeFont(syntheticTrueType({ name: 'Glyphs-TrueType', unitsPerEm: UNITS_PER_EM, glyphs: GLYPHS, characters: CHARACTERS }));
const CFF = parseOpenTypeFont(syntheticCff({ name: 'Glyphs-CFF', unitsPerEm: UNITS_PER_EM, glyphs: GLYPHS, characters: CHARACTERS }));
const FONTS = [
  ['TrueType', TRUE_TYPE],
  ['CFF', CFF],
] as const;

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

describe('the glyphs show draws for a string', () => {
  it.each(FONTS)('places each %s glyph at the sum of the advance widths before it, in the units of the size', (_, font) => {
    // B advances 576 units and the space 256, so at 12 points A starts at 832 / 1024 × 12 = 9.75.
    expect(font.textGlyphs('B A', 12)).toStrictEqual([
      { glyphId: 2, x: 0, y: 0 },
      { glyphId: 3, x: 6.75, y: 0 },
      { glyphId: 1, x: 9.75, y: 0 },
    ]);
    expect(font.textGlyphs('', 12)).toStrictEqual([]);
    const glyphs = font.textGlyphs('AB', 12);
    expect(Object.isFrozen(glyphs)).toBe(true);
    expect(glyphs.map(glyph => Object.isFrozen(glyph))).toStrictEqual([true, true]);
  });

  it.each(FONTS)('draws placed %s marks first, at their base origin moved by the offsets show writes, stacked below each other', (_, font) => {
    // The base's ink centre is 312.5 thousandths of an em; the first mark's is −125 and the second's −140.625, so they move 437.5 and 453.125 thousandths right. The first mark sits 1/16 em under the base's bottom, at −250 thousandths, and the second 1/16 em under the first, at −406.25, not under the base, where it would sit at −218.75.
    const placed = [
      { glyphId: 4, x: 5.25, y: -3 },
      { glyphId: 5, x: 5.4375, y: -4.875 },
      { glyphId: 1, x: 0, y: 0 },
      // A placed mark keeps the pen at its base's advance.
      { glyphId: 2, x: 8.25, y: 0 },
    ];
    expect(font.textGlyphs('Ạ̤B', 12)).toStrictEqual(placed);
    expect(font.textGlyphs('Ạ̤B', 12, { marks: 'place' })).toStrictEqual(placed);
    // At a size equal to unitsPerEm the positions are in font units, and a mark placed after a glyph of the run is placed from that glyph's origin.
    expect(font.textGlyphs('BẠ', UNITS_PER_EM)).toStrictEqual([
      { glyphId: 2, x: 0, y: 0 },
      { glyphId: 4, x: 1024, y: -256 },
      { glyphId: 1, x: 576, y: 0 },
    ]);
    // A's ink centre is 312.5 thousandths of an em and the mark's 687.5, so the mark moves 375 thousandths left of A's origin.
    expect(font.textGlyphs('A\u0325', 12)).toStrictEqual([
      { glyphId: 6, x: -4.5, y: 0 },
      { glyphId: 1, x: 0, y: 0 },
    ]);
  });

  it.each(FONTS)('draws %s marks after their base at their nominal advances with marks: leave', (_, font) => {
    expect(font.textGlyphs('Ạ̤B', UNITS_PER_EM, { marks: 'leave' })).toStrictEqual([
      { glyphId: 1, x: 0, y: 0 },
      { glyphId: 4, x: 704, y: 0 },
      { glyphId: 5, x: 768, y: 0 },
      { glyphId: 2, x: 768, y: 0 },
    ]);
  });

  it('composes a base across a mark that Unicode 17.0 assigned', () => {
    // U+1ADD, new in Unicode 17.0, has canonical combining class 220, so it does not keep A from composing with the acute accent, of class 230, after it (UAX #15, 1.3).
    const font = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Glyphs-Unicode17',
        unitsPerEm: UNITS_PER_EM,
        glyphs: GLYPHS.slice(0, 5),
        characters: [
          [0x41, 1],
          [0xc1, 2],
          [0x3_01, 3],
          [0x1a_dd, 4],
        ],
      }),
    );
    expect(font.textGlyphs('A\u1ADD\u0301', UNITS_PER_EM, { marks: 'leave' }).map(glyph => glyph.glyphId)).toStrictEqual([2, 4]);
  });

  it('throws MissingGlyphError for an unmapped character by default, as show does, and draws .notdef for it with missingGlyph: notdef', () => {
    for (const [, font] of FONTS) {
      expect(() => font.textGlyphs('B一', 12)).toThrow(MissingGlyphError);
      expect(() => font.textGlyphs('B一', 12)).toThrow(expect.objectContaining({ codePoint: 0x4e_00, index: 1 }));
      expect(() => font.textGlyphs('B一', 12, { missingGlyph: 'throw' })).toThrow(expect.objectContaining({ codePoint: 0x4e_00, index: 1 }));
      expect(font.textGlyphs('B一A', UNITS_PER_EM, { missingGlyph: 'notdef' })).toStrictEqual([
        { glyphId: 2, x: 0, y: 0 },
        { glyphId: 0, x: 576, y: 0 },
        { glyphId: 1, x: 1088, y: 0 },
      ]);
    }
  });

  it('gives no entry for an unmapped default-ignorable character with missingGlyph: notdef, and throws for it by default', () => {
    for (const [, font] of FONTS) {
      expect(font.textGlyphs('B​A', UNITS_PER_EM, { missingGlyph: 'notdef' })).toStrictEqual([
        { glyphId: 2, x: 0, y: 0 },
        { glyphId: 1, x: 576, y: 0 },
      ]);
      expect(() => font.textGlyphs('B​A', 12)).toThrow(MissingGlyphError);
      expect(() => font.textGlyphs('B​A', 12)).toThrow(expect.objectContaining({ codePoint: 0x20_0b, index: 1 }));
    }
  });

  it('places every glyph at 0 at size 0 and refuses a size below 0 or not finite and an unknown marks value, as textWidth does', () => {
    for (const [, font] of FONTS) {
      expect(font.textGlyphs('BẠ', 0)).toStrictEqual([
        { glyphId: 2, x: 0, y: 0 },
        { glyphId: 4, x: 0, y: 0 },
        { glyphId: 1, x: 0, y: 0 },
      ]);
      // A mark placed left of its base's origin, whose x would be −0 at size 0.
      expect(font.textGlyphs('A\u0325', 0)).toStrictEqual([
        { glyphId: 6, x: 0, y: 0 },
        { glyphId: 1, x: 0, y: 0 },
      ]);
      for (const size of [-0.000001, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => font.textGlyphs('A', size)).toThrow(InvalidArgumentError);
        expect(refusal(() => font.textGlyphs('A', size))).toStrictEqual(refusal(() => font.textWidth('A', size)));
      }
      const marks = { marks: 'place' } as const;
      Reflect.set(marks, 'marks', 'stack');
      expect(() => font.textGlyphs('A', 12, marks)).toThrow(InvalidArgumentError);
      expect(() => font.textGlyphs('A', 12, marks)).toThrow(expect.objectContaining({ reason: 'text-marks' }));
    }
  });

  it('refuses an unknown missingGlyph value as show does', () => {
    const missing = { missingGlyph: 'notdef' } as const;
    Reflect.set(missing, 'missingGlyph', 'skip');
    expect(() => TRUE_TYPE.textGlyphs('A', 12, missing)).toThrow(InvalidArgumentError);
    expect(() => TRUE_TYPE.textGlyphs('A', 12, missing)).toThrow(expect.objectContaining({ reason: 'text-missing-glyph' }));
  });

  it('refuses a combining cluster longer than 256 UTF-16 code units, as textWidth does', () => {
    const cluster = `A${'̣'.repeat(255)}`;
    expect(TRUE_TYPE.textGlyphs(cluster, 12)).toHaveLength(256);
    expect(() => TRUE_TYPE.textGlyphs(`${cluster}̣`, 12)).toThrow(ResourceLimitError);
    expect(() => TRUE_TYPE.textGlyphs(`${cluster}̣`, 12)).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });
});

describe('the glyphs show draws against what it writes', () => {
  it.each(FONTS)('gives the %s glyph origins, in order, that extractText reads from the content show writes', (_, parsed) => {
    // A base with two stacked marks after another glyph, and a space, so that the order, the marks' offsets and the pen all show.
    const text = 'BA\u0323\u0324 B';
    const document = createDocument();
    const font = embedFont(document, parsed);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(120)) }).draw(content => {
      content.text(builder => {
        builder.font(font, 12);
        builder.matrix(1, 0, 0, 1, 0, 0);
        builder.show(text);
      });
    });
    const page = extractText(loadDocument(document.save().toBytes()), 0);
    const origins = [
      [0, 0],
      [12, -3],
      [12.1875, -4.875],
      [6.75, 0],
      [15, 0],
      [18, 0],
    ];
    expect(page.glyphs.map(glyph => glyph.origin)).toStrictEqual(origins);
    expect(parsed.textGlyphs(text, 12).map(glyph => [glyph.x, glyph.y])).toStrictEqual(origins);
  });
});

// Each character's glyph at the sum of the advance widths before it, an independent computation for text without marks.
const expectedGlyphs = (font: OpenTypeFont, text: string, size: number): ReadonlyArray<{ glyphId: number; x: number; y: number }> => {
  let pen = 0;
  return Array.from(text, character => {
    const glyphId = font.glyphId(character.codePointAt(0) ?? 0);
    const x = (pen / font.unitsPerEm) * size;
    pen += font.advanceWidth(glyphId);
    return { glyphId, x, y: 0 };
  });
};

describe('properties', () => {
  it('places each glyph of text without marks at the cumulative advance width in the units of the size, on the baseline', async () => {
    const alphabet = fc.constantFrom('A', 'B', ' ', '一');
    await fc.assert(
      fc.property(
        fc.constantFrom(TRUE_TYPE, CFF),
        fc.array(alphabet, { maxLength: 12 }).map(characters => characters.join('')),
        fc.double({ min: 0, max: 1000, noNaN: true }),
        (font, text, size) => {
          expect(font.textGlyphs(text, size, { missingGlyph: 'notdef' })).toStrictEqual(expectedGlyphs(font, text, size));
        },
      ),
    );
  });
});
