import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';
import { sourceClusters, textUnits } from './textUnits.ts';

// U+845B maps to glyph 1 and, with VS17, to glyph 2 of its own; U+8FBB keeps its glyph with VS17; U+20BB7 is astral; U+0020 and U+00A0 share glyph 4.
const FONT = parseOpenTypeFont(
  syntheticTrueType({
    name: 'UnitTest',
    glyphs: [{ advance: 500 }, { advance: 1000 }, { advance: 900 }, { advance: 800 }, { advance: 250 }, { advance: 700 }],
    characters: [
      [0x84_5b, 1],
      [0x8f_bb, 3],
      [0x20, 4],
      [0xa0, 4],
      [0x2_0b_b7, 5],
    ],
    variations: [{ selector: 0xe_01_00, defaults: [0x8f_bb], glyphs: [[0x84_5b, 2]] }],
  }),
);

describe('textUnits', () => {
  it('splits text into code points, each with its glyph and UTF-16 offset', () => {
    expect(textUnits('\u{845B} \u{20BB7}\u{A0}', FONT)).toStrictEqual([
      { text: '\u{845B}', codePoint: 0x84_5b, glyph: 1, index: 0 },
      { text: ' ', codePoint: 0x20, glyph: 4, index: 1 },
      { text: '\u{20BB7}', codePoint: 0x2_0b_b7, glyph: 5, index: 2 },
      { text: '\u{A0}', codePoint: 0xa0, glyph: 4, index: 4 },
    ]);
  });

  it('joins a variation selector to the code point before it, taking the format 14 variant when the font has one', () => {
    expect(textUnits('\u{845B}\u{E0100}\u{8FBB}\u{E0100}\u{8FBB}\u{FE00}', FONT)).toStrictEqual([
      { text: '\u{845B}\u{E0100}', codePoint: 0x84_5b, glyph: 2, index: 0 },
      { text: '\u{8FBB}\u{E0100}', codePoint: 0x8f_bb, glyph: 3, index: 3 },
      { text: '\u{8FBB}\u{FE00}', codePoint: 0x8f_bb, glyph: 3, index: 6 },
    ]);
  });

  it('drops a variation selector with no code point before it, or after another selector', () => {
    expect(textUnits('\u{E0100}\u{845B}\u{E0100}\u{FE00}', FONT)).toStrictEqual([{ text: '\u{845B}\u{E0100}', codePoint: 0x84_5b, glyph: 2, index: 2 }]);
  });

  it('gives a variation sequence of an unpaired surrogate glyph 0, whatever format 14 maps it to', () => {
    const font = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SurrogateVariant',
        glyphs: [{ advance: 500 }, { advance: 600 }, { advance: 700 }],
        characters: [[0x41, 1]],
        variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0xd8_00, 2]] }],
      }),
    );
    expect(textUnits('\u{D800}\u{FE0F}', font)).toStrictEqual([{ text: '\u{D800}\u{FE0F}', codePoint: 0xd8_00, glyph: 0, index: 0 }]);
  });

  it('gives glyph 0 to an unmapped code point and to an unpaired surrogate', () => {
    expect(textUnits('A\u{D800}', FONT)).toStrictEqual([
      { text: 'A', codePoint: 0x41, glyph: 0, index: 0 },
      { text: '\u{D800}', codePoint: 0xd8_00, glyph: 0, index: 1 },
    ]);
  });
});

describe('sourceClusters', () => {
  it('ignores selectors in lookahead for an attached mark', () => {
    expect(Array.from(sourceClusters('Q\u200d\ufe0fb'), cluster => cluster.text)).toStrictEqual(['Q', '\u200d\ufe0f', 'b']);
  });

  it('keeps each leading mark separate until there is a base', () => {
    expect(Array.from(sourceClusters('\u0301\u0308A\u0301'), cluster => cluster.text)).toStrictEqual(['\u0301', '\u0308', 'A\u0301']);
  });

  it('checks the cluster limit before yielding a cluster followed by another base', () => {
    const atLimit = 'Q' + '\u0301'.repeat(255);
    expect(Array.from(sourceClusters(atLimit + 'a'), cluster => cluster.text)).toStrictEqual([atLimit, 'a']);
    const past = () => sourceClusters(atLimit + '\u0301a').next();
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });
});
