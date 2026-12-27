import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { isVariationSelector, openTypeInternalsOf } from './openTypeInternals.ts';
import { parseOpenTypeFont } from './parseOpenTypeFont.ts';
import { hasMarkCodePoints, mapCluster, sourceClusterStarts, sourceClusters, textUnits } from './textUnits.ts';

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

  it('gives glyph 0 to an unmapped code point and to an unpaired surrogate', () => {
    expect(textUnits('A\u{D800}', FONT)).toStrictEqual([
      { text: 'A', codePoint: 0x41, glyph: 0, index: 0 },
      { text: '\u{D800}', codePoint: 0xd8_00, glyph: 0, index: 1 },
    ]);
  });
});

// The glyphs mapCluster gives the groups of a text.
const mapped = (text: string, font: OpenTypeFont) => {
  const internals = openTypeInternalsOf(font);
  if (internals === undefined) {
    throw new Error('the font has no internals');
  }
  return Array.from(sourceClusters(text), cluster => mapCluster(cluster.units, font, internals).glyphs).flat();
};

describe('hasMarkCodePoints', () => {
  it('is true of each variation selector, so a text for which it is false holds none', () => {
    const selectors = Array.from({ length: 0x11_00_00 }, (_, codePoint) => codePoint).filter(codePoint => isVariationSelector(codePoint));
    // VS1 to VS256 and the four Mongolian free variation selectors.
    expect([selectors.length, selectors.filter(codePoint => !hasMarkCodePoints(String.fromCodePoint(codePoint)))]).toStrictEqual([260, []]);
  });
});

describe('mapCluster', () => {
  it('joins a variation selector to the code point before it, taking the format 14 variant when the font has one', () => {
    expect(mapped('\u{845B}\u{E0100}\u{8FBB}\u{E0100}\u{8FBB}\u{FE00}', FONT)).toStrictEqual([
      { text: '\u{845B}\u{E0100}', codePoint: 0x84_5b, glyph: 2, index: 0, mark: false },
      { text: '\u{8FBB}\u{E0100}', codePoint: 0x8f_bb, glyph: 3, index: 3, mark: false },
      { text: '\u{8FBB}\u{FE00}', codePoint: 0x8f_bb, glyph: 3, index: 6, mark: false },
    ]);
  });

  it('drops a variation selector with no code point before it, or after another selector', () => {
    expect(mapped('\u{E0100}\u{845B}\u{E0100}\u{FE00}', FONT)).toStrictEqual([
      { text: '\u{845B}\u{E0100}', codePoint: 0x84_5b, glyph: 2, index: 2, mark: false },
    ]);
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
    expect(mapped('\u{D800}\u{FE0F}', font)).toStrictEqual([{ text: '\u{D800}\u{FE0F}', codePoint: 0xd8_00, glyph: 0, index: 0, mark: false }]);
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

// The offsets inside the text where sourceClusterStarts says a group starts, asked at every code point in increasing order.
const starts = (text: string): Array<number> => {
  const startsAt = sourceClusterStarts(text);
  const offsets: Array<number> = [];
  for (let offset = 1; offset < text.length; offset += (text.codePointAt(offset) ?? 0) > 0xff_ff ? 2 : 1) {
    if (startsAt(offset)) {
      offsets.push(offset);
    }
  }
  return offsets;
};

// The same offsets from the groups sourceClusters yields.
const groupStarts = (text: string): Array<number> => {
  let end = 0;
  return Array.from(sourceClusters(text), cluster => (end += cluster.text.length)).filter(offset => offset < text.length);
};

describe('sourceClusterStarts', () => {
  it('starts no group at a variation selector, and one at an ignorable not followed by a mark', () => {
    expect(starts('\uFE0Fa\u200D\uFE0Fb')).toStrictEqual([1, 2, 4]);
    expect(starts('a\u200B\u0301b\u2060\u2060\u0301\u0302')).toStrictEqual([3]);
    expect(starts('\u0301\u0308A\u0301\u1000\u102C')).toStrictEqual([1, 2, 4]);
  });

  describe('properties', () => {
    it('agrees with the groups of sourceClusters', async () => {
      const texts = fc.string({
        unit: fc.constantFrom(
          'a',
          '\u{20BB7}',
          ' ',
          '\u0301',
          '\u034F',
          '\u200B',
          '\u200D',
          '\u2060',
          '\uFEFF',
          '\u00AD',
          '\uFE0F',
          '\u{E0100}',
          '\u1000',
          '\u102C',
          '\u0E33',
        ),
        maxLength: 40,
      });
      await fc.assert(
        fc.property(texts, text => {
          expect(starts(text)).toStrictEqual(groupStarts(text));
        }),
      );
    });
  });
});
