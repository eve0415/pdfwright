import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { pt } from '../../length/length.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { embedFont } from './embedFont.ts';
import { splitByFont } from './splitByFont.ts';

const GLYPHS = [{ advance: 500 }, { advance: 600 }, { advance: 700 }, { advance: 800 }, { advance: 900 }];

const countGlyphLookups = (font: ReturnType<typeof parseOpenTypeFont>, lookup: () => void): ReturnType<typeof parseOpenTypeFont> => {
  const cmap = openTypeInternalsOf(font)?.cmap;
  if (cmap !== undefined) {
    const glyph = cmap.glyph.bind(cmap);
    Object.defineProperty(cmap, 'glyph', {
      value: (codePoint: number): number | undefined => {
        lookup();
        return glyph(codePoint);
      },
    });
  }
  return font;
};

// The first font maps A and B and U+845B without variants; the second maps A, B, C and U+845B with a variant for VS17.
const FIRST = parseOpenTypeFont(
  syntheticTrueType({
    name: 'SplitFirst',
    glyphs: GLYPHS,
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x84_5b, 3],
    ],
  }),
);
const SECOND = parseOpenTypeFont(
  syntheticTrueType({
    name: 'SplitSecond',
    glyphs: GLYPHS,
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x43, 3],
      [0x84_5b, 3],
    ],
    variations: [{ selector: 0xe_01_00, defaults: [], glyphs: [[0x84_5b, 4]] }],
  }),
);

describe('splitByFont', () => {
  it('keeps a character in the font of the run before it when that font maps it, and otherwise takes the first font that does', () => {
    expect(splitByFont('ABCAB', [FIRST, SECOND])).toStrictEqual([
      { font: 0, text: 'AB' },
      { font: 1, text: 'CAB' },
    ]);
    expect(splitByFont('CAB', [SECOND, FIRST])).toStrictEqual([{ font: 0, text: 'CAB' }]);
  });

  it('gives characters no font maps, unpaired surrogates included, a run without a font', () => {
    expect(splitByFont('AZ\u{1F600}B\u{D800}', [FIRST, SECOND])).toStrictEqual([
      { font: 0, text: 'A' },
      { font: undefined, text: 'Z\u{1F600}' },
      { font: 0, text: 'B' },
      { font: undefined, text: '\u{D800}' },
    ]);
  });

  it('takes the font that maps a variation sequence, and the base character alone where no font maps the sequence', () => {
    expect(splitByFont('\u{845B}\u{845B}\u{E0100}', [FIRST, SECOND])).toStrictEqual([
      { font: 0, text: '\u{845B}' },
      { font: 1, text: '\u{845B}\u{E0100}' },
    ]);
    expect(splitByFont('\u{845B}\u{845B}\u{E0101}', [FIRST, SECOND])).toStrictEqual([{ font: 0, text: '\u{845B}\u{845B}\u{E0101}' }]);
  });

  it('leaves the preceding font when another font maps the exact variation sequence', () => {
    const exact = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitExact',
        glyphs: GLYPHS,
        characters: [[0x41, 1]],
        variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0x41, 2]] }],
      }),
    );
    expect(splitByFont('BA\ufe0f', [exact, FIRST])).toStrictEqual([
      { font: 1, text: 'B' },
      { font: 0, text: 'A\ufe0f' },
    ]);
  });

  it('takes a font whose format 14 subtable alone maps a variation sequence, as show draws it, and no font for an unpaired surrogate with a selector', () => {
    // U+6821 is in no Unicode subtable of this font, but its sequence with VS17 maps to glyph 2.
    const variantOnly = parseOpenTypeFont(
      syntheticTrueType({
        name: 'VariantOnly',
        glyphs: GLYPHS,
        characters: [[0x41, 1]],
        variations: [
          { selector: 0xe_01_00, defaults: [], glyphs: [[0x68_21, 2]] },
          { selector: 0xfe_0f, defaults: [], glyphs: [[0xd8_00, 3]] },
        ],
      }),
    );
    expect(splitByFont('\u{6821}\u{E0100}\u{6821}', [FIRST, variantOnly])).toStrictEqual([
      { font: 1, text: '\u{6821}\u{E0100}' },
      { font: undefined, text: '\u{6821}' },
    ]);
    expect(splitByFont('\u{D800}\u{FE0F}', [variantOnly])).toStrictEqual([{ font: undefined, text: '\u{D800}\u{FE0F}' }]);
  });

  it('keeps each base and its marks together, with a preceding font preferred when it covers the entire cluster', () => {
    const decomposed = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitDecomposed',
        glyphs: GLYPHS,
        characters: [
          [0x53, 1],
          [0x3_01, 2],
          [0x51, 3],
        ],
      }),
    );
    const composed = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitComposed',
        glyphs: GLYPHS,
        characters: [
          [0x1_5a, 1],
          [0x43, 2],
        ],
      }),
    );
    const base = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitBase',
        glyphs: GLYPHS,
        characters: [
          [0x53, 1],
          [0x42, 2],
          [0x51, 3],
          [0x3_08, 4],
        ],
      }),
    );
    expect(splitByFont('BS\u0301CS\u0301Q\u0301S\u0301Q\u0301\u0308', [base, decomposed, composed])).toStrictEqual([
      { font: 0, text: 'B' },
      { font: 1, text: 'S\u0301' },
      { font: 2, text: 'CS\u0301' },
      { font: 1, text: 'Q\u0301S\u0301' },
      { font: undefined, text: 'Q\u0301\u0308' },
    ]);
  });

  it('prefers a complete variation sequence and its marks before falling back to an unvaried base', () => {
    const fallback = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitPlainBase',
        glyphs: GLYPHS,
        characters: [
          [0x53, 1],
          [0x3_01, 2],
          [0x42, 3],
        ],
      }),
    );
    const variant = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitVariantBase',
        glyphs: GLYPHS,
        characters: [[0x3_01, 2]],
        variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0x53, 4]] }],
      }),
    );
    const variantOnly = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitVariantOnly',
        glyphs: GLYPHS,
        characters: [[0x53, 1]],
        variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0x53, 4]] }],
      }),
    );
    expect(splitByFont('BS\ufe0f\u0301', [fallback, variantOnly, variant])).toStrictEqual([
      { font: 0, text: 'B' },
      { font: 2, text: 'S\ufe0f\u0301' },
    ]);
  });

  it('returns one run without a font when the base and its mark are covered separately', () => {
    const base = parseOpenTypeFont(syntheticTrueType({ name: 'Base-Only', glyphs: GLYPHS, characters: [[0x51, 1]] }));
    const mark = parseOpenTypeFont(syntheticTrueType({ name: 'Mark-Only', glyphs: GLYPHS, characters: [[0x3_01, 1]] }));
    expect(splitByFont('Q\u0301', [base, mark], { marks: 'place' })).toStrictEqual([{ font: undefined, text: 'Q\u0301' }]);
  });

  it.each([
    {
      name: 'SplitOnlyAcute',
      characters: [[0x3_01, 2]] as const,
      expected: [
        { font: 0, text: 'Q' },
        { font: 1, text: '\u0301' },
        { font: undefined, text: 'a' },
      ],
      hash: '275c43016be545ddc7f7e5117340bc254ee849cdb7d0091392eadfccfefec1b2',
    },
    {
      name: 'SplitAcuteAndA',
      characters: [
        [0x3_01, 2],
        [0x61, 3],
      ] as const,
      expected: [
        { font: 0, text: 'Q' },
        { font: 1, text: '\u0301a' },
      ],
      hash: '420737e1fa3a80ba699e72020c02a0c8807118cca5b7a2cb28c278a6e2962329',
    },
    {
      name: 'SplitComplete',
      characters: [
        [0x51, 4],
        [0x3_01, 2],
        [0x61, 3],
      ] as const,
      expected: [
        { font: 0, text: 'Q' },
        { font: 1, text: '\u0301a' },
      ],
      hash: 'fee80f125e6d5feec928d95c0e882abd6e0302c6f9278e2ca81ffd7d4c21840e',
    },
  ])('splits and draws nominal advances per glyph with $name as fallback', async ({ name, characters, expected, hash }) => {
    const base = parseOpenTypeFont(syntheticTrueType({ name: 'SplitOnlyQ', glyphs: GLYPHS, characters: [[0x51, 1]] }));
    const fallback = parseOpenTypeFont(syntheticTrueType({ name, glyphs: GLYPHS, characters }));
    const fonts = [base, fallback];
    const options = { marks: 'leave' } as const;
    const runs = splitByFont('Q\u0301a', fonts, options);
    expect.soft(runs).toStrictEqual(expected);

    const document = createDocument();
    const handles = fonts.map(font => embedFont(document, font));
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.text(builder => {
        for (const run of runs) {
          const font = run.font === undefined ? undefined : handles[run.font];
          if (font !== undefined) {
            builder.font(font, 20);
            builder.show(run.text, options);
          }
        }
      });
    });
    expect(new Uint8Array(await crypto.subtle.digest('SHA-256', document.save().toBytes())).toHex()).toBe(hash);
  });

  it('splits a composable pair across fonts when leaving marks at their nominal advances', () => {
    const base = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitComposable',
        glyphs: GLYPHS,
        characters: [
          [0x65, 1],
          [0xe9, 2],
        ],
      }),
    );
    const mark = parseOpenTypeFont(syntheticTrueType({ name: 'SplitOnlyAcute', glyphs: GLYPHS, characters: [[0x3_01, 2]] }));
    expect(splitByFont('e\u0301', [base, mark], { marks: 'leave' })).toStrictEqual([
      { font: 0, text: 'e' },
      { font: 1, text: '\u0301' },
    ]);
  });

  it('selects fonts per glyph for spacing marks and preserves their decomposed PDF bytes', async () => {
    const base = parseOpenTypeFont(syntheticTrueType({ name: 'SplitSpacingBase', glyphs: GLYPHS, characters: [[0x0b_92, 1]] }));
    const mark = parseOpenTypeFont(syntheticTrueType({ name: 'SplitSpacingMark', glyphs: GLYPHS, characters: [[0x0b_d7, 2]] }));
    const complete = parseOpenTypeFont(
      syntheticTrueType({
        name: 'SplitSpacing',
        glyphs: GLYPHS,
        characters: [
          [0x0b_92, 1],
          [0x0b_d7, 2],
          [0x0b_94, 3],
        ],
      }),
    );
    const input = '\u0b92\u0bd7';
    expect(splitByFont(input, [base, mark])).toStrictEqual([
      { font: 0, text: '\u0b92' },
      { font: 1, text: '\u0bd7' },
    ]);
    expect(splitByFont('\u0b92\ufe0f\ufe0e\u0bd7', [base, mark])).toStrictEqual([
      { font: 0, text: '\u0b92\ufe0f\ufe0e' },
      { font: 1, text: '\u0bd7' },
    ]);
    const runs = splitByFont(input, [complete]);
    expect(runs).toStrictEqual([{ font: 0, text: input }]);
    const document = createDocument();
    const font = embedFont(document, complete);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.text(text => {
        text.font(font, 20);
        for (const run of runs) {
          text.show(run.text);
        }
      });
    });
    const bytes = document.save().toBytes();
    expect(complete.textWidth(input, 20)).toBe(26);
    expect(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()).toBe('898d3d19562c8e6e656747d57feb022f6133292800b2ab308346cb17020fb6ad');
  });

  it('keeps a variation selector with nothing before it in the run that follows, losing no character', () => {
    expect(splitByFont('\u{E0100}A', [FIRST])).toStrictEqual([{ font: 0, text: '\u{E0100}A' }]);
    expect(splitByFont('A\u{E0100}\u{FE00}C', [FIRST, SECOND])).toStrictEqual([
      { font: 0, text: 'A\u{E0100}\u{FE00}' },
      { font: 1, text: 'C' },
    ]);
    expect(splitByFont('', [FIRST])).toStrictEqual([]);
  });

  // The first font maps A, B and an acute; the second maps A, B, C, the acute and U+2060, which the first leaves unmapped.
  const plain = parseOpenTypeFont(
    syntheticTrueType({
      name: 'SplitPlain',
      glyphs: GLYPHS,
      characters: [
        [0x41, 1],
        [0x42, 2],
        [0x3_01, 3],
      ],
    }),
  );
  const joiner = parseOpenTypeFont(
    syntheticTrueType({
      name: 'SplitJoiner',
      glyphs: GLYPHS,
      characters: [
        [0x41, 1],
        [0x42, 2],
        [0x43, 3],
        [0x3_01, 4],
        [0x20_60, 4],
      ],
    }),
  );

  // B with an acute has no composed form, so it takes the split by clusters.
  it.each([
    { label: 'without marks', after: 'B' },
    { label: 'with marks', after: 'B\u0301' },
  ])('returns to the font of the last visible character after a default-ignorable one shown in another font, $label', ({ after }) => {
    expect(splitByFont(`A\u2060\u2060${after}`, [plain, joiner])).toStrictEqual([
      { font: 0, text: 'A' },
      { font: 1, text: '\u2060\u2060' },
      { font: 0, text: after },
    ]);
    expect(splitByFont(`\u2060${after}`, [plain, joiner])).toStrictEqual([
      { font: 1, text: '\u2060' },
      { font: 0, text: after },
    ]);
    // The second font shows C, so the joiner and the text after it stay there.
    expect(splitByFont(`C\u2060${after}`, [plain, joiner])).toStrictEqual([{ font: 1, text: `C\u2060${after}` }]);
    // No font maps U+FEFF.
    expect(splitByFont(`C\uFEFF${after}`, [plain, joiner])).toStrictEqual([
      { font: 1, text: 'C' },
      { font: undefined, text: '\uFEFF' },
      { font: 1, text: after },
    ]);
  });

  it('stays in the font of a cluster that holds a default-ignorable character and a visible one', () => {
    // Only the second font covers the whole cluster, and B is in both fonts.
    expect(splitByFont('A\u2060\u0301B', [plain, joiner], { marks: 'place' })).toStrictEqual([{ font: 1, text: 'A\u2060\u0301B' }]);
  });

  it('looks each distinct character up in each font once, however often the text repeats it', () => {
    let lookups = 0;
    const fonts = Array.from({ length: 40 }, (_, index) =>
      countGlyphLookups(parseOpenTypeFont(syntheticTrueType({ name: `Count${String(index)}`, glyphs: GLYPHS, characters: [[0x41 + index, 1]] })), () => {
        lookups++;
      }),
    );
    // No font maps ?, so the cluster is looked up in all 40 fonts, once.
    expect(splitByFont('?'.repeat(10_000), fonts)).toStrictEqual([{ font: undefined, text: '?'.repeat(10_000) }]);
    expect(lookups).toBe(40);
  });

  it('stays within 5,999 lookups for 2,000 different characters covered by the first of ten fonts', () => {
    let lookups = 0;
    const points = Array.from({ length: 2000 }, (_, index) => 0x4e_00 + index);
    const fonts = Array.from({ length: 10 }, (_, index) =>
      countGlyphLookups(
        parseOpenTypeFont(
          syntheticTrueType({
            name: `Kanji${String(index)}`,
            glyphs: GLYPHS,
            characters: index === 0 ? points.map(codePoint => [codePoint, 1]) : [[0x41 + index, 1]],
          }),
        ),
        () => {
          lookups++;
        },
      ),
    );
    const text = String.fromCodePoint(...points);
    expect(splitByFont(text, fonts)).toStrictEqual([{ font: 0, text }]);
    expect(lookups).toBeLessThanOrEqual(5999);
    expect(lookups).toBe(2000);
  });

  it('refuses a font this library did not read', () => {
    expect(() => splitByFont('A', [{ ...FIRST }])).toThrow(InvalidArgumentError);
  });

  describe('properties', () => {
    it('splits text into runs that join back to it and that each run font shows without a missing glyph', async () => {
      const characters = ['A', 'B', 'C', 'Z', '\u{845B}', '\u{E0100}', '\u{FE00}', '\u{D800}', '\u{1F600}'];
      await fc.assert(
        fc.property(fc.array(fc.constantFrom(...characters), { maxLength: 30 }), units => {
          const text = units.join('');
          const fonts = [FIRST, SECOND];
          const runs = splitByFont(text, fonts);
          expect(runs.map(run => run.text).join('')).toBe(text);
          const document = createDocument();
          const handles = fonts.map(font => embedFont(document, font));
          document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
            content.text(builder => {
              for (const run of runs) {
                const handle = run.font === undefined ? undefined : handles[run.font];
                if (handle !== undefined) {
                  builder.font(handle, 9);
                  builder.show(run.text);
                }
              }
            });
          });
          // Neighbouring runs differ in font.
          expect(runs.slice(1).every((run, index) => run.font !== runs[index]?.font)).toBe(true);
        }),
      );
    });
  });
});
