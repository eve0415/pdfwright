import type { PageText } from '../inspect/text/extractText.ts';
import type { TextBuilder } from './textObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { MissingGlyphError } from '../error/validationError.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { splitByFont } from '../font/embed/splitByFont.ts';
import { openTypeInternalsOf } from '../font/fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { charstringAt, syntheticCff } from '../testing/syntheticCff.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const PAGE = { mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) };

const FRACTIONAL_FACE = parseOpenTypeFont(
  syntheticTrueType({
    name: 'Fractional-Marks',
    unitsPerEm: 2048,
    glyphs: [{ advance: 500 }, { advance: 1024, box: [0, 0, 800, 1000] }, { advance: 683, box: [100, 300, 200, 600] }, { advance: 1025 }],
    characters: [
      [0x51, 1],
      [0x3_01, 2],
      [0x61, 3],
    ],
  }),
);

const FONT = parseOpenTypeFont(
  syntheticTrueType({
    name: 'Combining-Marks',
    glyphs: [
      { advance: 500 },
      { advance: 720, box: [100, -100, 580, 620] },
      { advance: 840, box: [80, 0, 680, 780] },
      { advance: 1000, box: [110, 400, 310, 500] },
      { advance: 0, box: [-280, 80, -160, 200] },
      { advance: 490, box: [10, 0, 420, 430] },
      { advance: 850, box: [40, 0, 700, 770] },
      { advance: 1000, box: [40, 0, 900, 810] },
      { advance: 910, box: [0, 0, 800, 840] },
      { advance: 600, box: [100, 600, 300, 700] },
      { advance: 320 },
    ],
    characters: [
      [0x53, 1],
      [0x51, 1],
      [0x1_5a, 2],
      [0x3_01, 3],
      [0x3_23, 4],
      [0x3_24, 9],
      [0x3_07, 3],
      [0x3_08, 9],
      [0x1e_0b, 1],
      [0x1e_0d, 2],
      [0x61, 5],
      [0xfa_19, 6],
      [0x79_5e, 7],
      [0x3_41, 3],
      [0x9_15, 1],
      [0x9_3c, 4],
      [0x9_58, 8],
      [0x30_99, 3],
      [0x30_4b, 1],
      [0x30_4c, 8],
      [0x20_0b, 10],
      [0x20_0d, 10],
      [0x20, 10],
      [0xa0, 10],
    ],
    variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0x53, 8]] }],
  }),
);

const show = (input: string, size = 20, setup?: (text: TextBuilder) => void, then?: (text: TextBuilder) => void): PageText => {
  const document = createDocument();
  const font = embedFont(document, FONT);
  document.addPage(PAGE).draw(content => {
    content.text(text => {
      text.font(font, size);
      text.matrix(1, 0, 0, 1, 20, 40);
      setup?.(text);
      text.show(input);
      then?.(text);
    });
  });
  return extractText(loadDocument(document.save().toBytes()), 0);
};

const sources = (page: PageText): string =>
  page.glyphs
    .map(glyph => {
      const span = glyph.actualText === undefined ? undefined : page.actualText[glyph.actualText];
      return span === undefined ? glyph.text : span.glyphs[0] === glyph.index ? span.text : '';
    })
    .join('');

describe('combining marks in show', () => {
  it.each([
    ['aQ\u0301a', 5, 0, 54, 'f92628be4624a09f414c6bde4d01007687b3084130b4ddd1ec5cffd30126f006'],
    ['Q\u0308\u0301\u0323a', 2, 1.5, 56.2, 'b532202d73f4ccd2c66816f3c684e95045fa6b145a66c7a9f525b386166ea8c2'],
  ] as const)('writes %j with nominal marks and exact source text', async (input, fractionDigits, spacing, width, expectedHash) => {
    const document = createDocument({ fractionDigits });
    const font = embedFont(document, FONT);
    const options = { marks: 'leave' } as const;
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 20);
        text.matrix(1, 0, 0, 1, 20, 40);
        text.characterSpacing(spacing);
        text.show(input, options);
      });
    });
    const bytes = document.save().toBytes();
    expect(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()).toBe(expectedHash);
    expect(FONT.textWidth(input, 20, options)).toBe(width);
    expect(sources(extractText(loadDocument(bytes), 0))).toBe(input);
  });

  it('composes a covered base in both modes and gives the residual mark its advance in leave mode', () => {
    const input = 'S\u0301\u3099';
    const widths = [];
    for (const marks of ['place', 'leave'] as const) {
      const document = createDocument();
      const font = embedFont(document, FONT);
      document.addPage(PAGE).draw(content => {
        content.text(text => {
          text.font(font, 20);
          text.show(input, { marks });
          text.show('a');
        });
      });
      const page = extractText(loadDocument(document.save().toBytes()), 0);
      const width = FONT.textWidth(input, 20, { marks });
      expect(page.glyphs.map(glyph => glyph.gid)).toStrictEqual(marks === 'place' ? [3, 2, 5] : [2, 3, 5]);
      expect(page.glyphs.at(-1)?.origin).toStrictEqual([expect.closeTo(width, 8), 0]);
      expect(sources(page)).toBe(input + 'a');
      expect(splitByFont(input, [FONT], { marks })).toStrictEqual([{ font: 0, text: input }]);
      widths.push(width);
    }
    expect(widths).toStrictEqual([expect.closeTo(16.8, 8), expect.closeTo(36.8, 8)]);
  });

  it.each(['show', 'textWidth', 'splitByFont'] as const)('rejects an invalid mark mode in %s', operation => {
    const options = { marks: 'leave' } as const;
    Reflect.set(options, 'marks', 'other');
    const run = (): void => {
      if (operation === 'textWidth') {
        FONT.textWidth('a', 20, options);
      } else if (operation === 'splitByFont') {
        splitByFont('a', [FONT], options);
      } else {
        show('', 20, text => {
          text.show('', options);
        });
      }
    };
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'text-marks' }));
  });

  it('uses the composed glyph width and retains the exact source for each CID', () => {
    const input = 'S\u0301Śaか\u3099神';
    const page = show(input);
    expect(page.glyphs.map(glyph => [glyph.gid, glyph.toUnicode])).toStrictEqual([
      [2, 'S\u0301'],
      [2, 'Ś'],
      [5, 'a'],
      [8, 'か\u3099'],
      [6, '神'],
    ]);
    expect(sources(page)).toBe(input);
    expect(FONT.textWidth(input, 20)).toBeCloseTo(78.6, 9);
  });

  it('measures and writes a cluster containing a newer mark without composing its base', async () => {
    const face = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Composition-Age',
        glyphs: [
          { advance: 500 },
          { advance: 500, box: [100, 0, 400, 500] },
          { advance: 700, box: [100, -100, 600, 500] },
          { advance: 0, box: [-200, 600, -100, 700] },
          { advance: 0, box: [-200, -200, -100, -100] },
        ],
        characters: [
          [0x61, 1],
          [0x1e_a1, 2],
          [0x1a_de, 3],
          [0x3_23, 4],
        ],
      }),
    );
    // Unicode 18.0 assigned U+1ADE, of combining class 230, so NFC composes the a and U+0323 across it in a runtime that implements 18.0, such as Bun, and not in the others.
    const input = 'a\u1ade\u0323a';
    const document = createDocument();
    const font = embedFont(document, face);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(font, 20);
        text.show(input);
      });
    });
    const bytes = document.save().toBytes();
    expect(face.textWidth(input, 20)).toBe(20);
    expect(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()).toBe('b848f98c74ab18708e23c97b130ff4a5bb2b17a37fd9cbdc545dbece8656669c');
  });

  it('centres spacing and left-bearing mark ink above and below the same base with zero advance', () => {
    const input = 'Q\u0301\u0323a';
    const page = show(input);
    const glyphs = page.glyphs.toSorted((left, right) => (left.gid ?? 0) - (right.gid ?? 0));
    expect(glyphs.map(glyph => [glyph.gid, glyph.origin])).toStrictEqual([
      [1, [20, 40]],
      [3, [22.6, 45.65]],
      [4, [expect.closeTo(31.2, 8), 32.75]],
      [5, [expect.closeTo(34.4, 8), 40]],
    ]);
    expect(page.actualText.map(span => span.text)).toStrictEqual(['Q\u0301\u0323']);
    expect(sources(page)).toBe(input);
  });

  it('uses a composed base with residual marks and preserves composition exclusions, singleton mappings and explicit variants', () => {
    const input = 'S\u0301\u3099क\u093c神\u0301S\u0341S\ufe0f\u0301ḋ\u0323';
    const page = show(input);
    expect(page.glyphs.map(glyph => glyph.gid)).toStrictEqual([3, 2, 4, 1, 3, 6, 3, 1, 3, 8, 3, 2]);
    expect(sources(page)).toBe(input);
  });

  it('stacks Above and Below marks independently on inked and blank bases', () => {
    const cases = [
      [
        'Q\u0308\u0301a',
        [
          [9, 22.8, 41.65],
          [3, 22.6, 48.9],
          [1, 20, 40],
          [5, 34.4, 40],
        ],
      ],
      [
        'Q\u0323\u0324a',
        [
          [4, 31.2, 32.75],
          [9, 22.8, 19.1],
          [1, 20, 40],
          [5, 34.4, 40],
        ],
      ],
      [
        'Q\u0301\u0323a',
        [
          [3, 22.6, 45.65],
          [4, 31.2, 32.75],
          [1, 20, 40],
          [5, 34.4, 40],
        ],
      ],
      [
        ' \u0308\u0301a',
        [
          [9, 19.2, 40],
          [3, 19, 47.25],
          [10, 20, 40],
          [5, 26.4, 40],
        ],
      ],
      [
        ' \u0323\u0324a',
        [
          [4, 27.6, 40],
          [9, 19.2, 26.35],
          [10, 20, 40],
          [5, 26.4, 40],
        ],
      ],
      [
        ' \u0301\u0323a',
        [
          [3, 19, 40],
          [4, 27.6, 40],
          [10, 20, 40],
          [5, 26.4, 40],
        ],
      ],
      [
        '\u00a0\u0301\u0323a',
        [
          [3, 19, 40],
          [4, 27.6, 40],
          [10, 20, 40],
          [5, 26.4, 40],
        ],
      ],
      [
        ' \u0323\u0301a',
        [
          [4, 27.6, 40],
          [3, 19, 40],
          [10, 20, 40],
          [5, 26.4, 40],
        ],
      ],
    ] as const;
    const positions = cases.map(([input]) => {
      const page = show(input);
      expect(sources(page)).toBe(input);
      return [input, page.glyphs.map(glyph => [glyph.gid, ...glyph.origin.map(position => Number(position.toFixed(8)))])];
    });
    expect(positions).toStrictEqual(cases);
  });

  it('retains the text matrix, line matrix, spacing, scaling and rise around fallback placement', () => {
    const page = show(
      'Q\u0301a',
      20,
      text => {
        text.matrix(0, 1, -1, 0, 60, 20);
        text.characterSpacing(2);
        text.horizontalScaling(50);
        text.rise(4);
      },
      text => {
        text.show('a');
        text.move(3, -12);
        text.show('a');
      },
    );
    expect(page.glyphs.map(glyph => [glyph.gid, glyph.origin])).toStrictEqual([
      [3, [expect.closeTo(50.35, 8), expect.closeTo(21.3, 8)]],
      [1, [56, 20]],
      [5, [56, expect.closeTo(28.2, 8)]],
      [5, [56, expect.closeTo(34.1, 8)]],
      [5, [68, 23]],
    ]);
    expect(sources(page)).toBe('Q\u0301aaa');
  });

  it('attaches a mark to the base across default-ignorable characters and preserves their advances', () => {
    const input = 'Q\u200d\u200b\u0301a';
    const page = show(input);
    expect(page.actualText.map(span => span.text)).toStrictEqual(['Q\u200d\u200b\u0301']);
    expect(page.glyphs.map(glyph => [glyph.gid, ...glyph.origin])).toStrictEqual([
      [3, expect.closeTo(22.6, 8), 45.65],
      [1, expect.closeTo(20, 8), 40],
      [10, expect.closeTo(34.4, 8), 40],
      [10, expect.closeTo(40.8, 8), 40],
      [5, expect.closeTo(47.2, 8), 40],
    ]);
    expect(sources(page)).toBe(input);
    expect(FONT.textWidth(input, 20)).toBeCloseTo(47.2 - 20 + 9.8, 8);
  });

  it('draws a mark after a leading ignorable at its nominal advance', () => {
    const input = '\u200d\u0301a';
    const page = show(input);
    expect(page.glyphs.map(glyph => [glyph.gid, ...glyph.origin])).toStrictEqual([
      [10, 20, 40],
      [3, expect.closeTo(26.4, 8), 40],
      [5, expect.closeTo(46.4, 8), 40],
    ]);
    expect(sources(page)).toBe(input);
  });

  it('reports a missing mark at its original UTF-16 offset', () => {
    const input = 'S\u{E0100}\u0302';
    expect(() => show(input)).toThrow(MissingGlyphError);
    expect(() => show(input)).toThrow(expect.objectContaining({ reason: 'glyph-missing', codePoint: 0x3_02, index: 3 }));
    expect(FONT.textWidth(input, 20)).toBeCloseTo(14.4, 9);
  });

  it('accepts a cluster of 256 UTF-16 code units and checks the limit one past it', () => {
    const atLimit = 'Q' + '\u0301'.repeat(255);
    const past = atLimit + '\u0301';
    expect(sources(show(atLimit))).toBe(atLimit);
    expect(FONT.textWidth(atLimit, 20)).toBeCloseTo(14.4, 9);
    expect(splitByFont(atLimit, [FONT])).toStrictEqual([{ font: 0, text: atLimit }]);
    for (const run of [() => show(past), () => FONT.textWidth(past, 20), () => splitByFont(past, [FONT])]) {
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
    }
  });

  it('cancels mark advances when a loaded document saves at a different precision', () => {
    const initial = createDocument();
    initial.addPage(PAGE);
    const document = loadDocument(initial.save().toBytes());
    const font = embedFont(document, FRACTIONAL_FACE);
    const input = 'Q' + '\u0301'.repeat(100);
    document.page(0).appendContent(content => {
      content.text(text => {
        text.font(font, 20);
        text.show(input);
        text.show('a');
      });
    });
    for (const fractionDigits of [0, 5, 10]) {
      const page = extractText(loadDocument(document.save({ fractionDigits }).toBytes()), 0);
      expect(sources(page)).toBe(input + 'a');
      expect(page.glyphs.at(-1)?.origin).toStrictEqual([expect.closeTo(FRACTIONAL_FACE.textWidth(input, 20), 8), 0]);
    }
  });

  it('allocates a separate code for a positioned mark already drawn in shaped text', () => {
    const initial = createDocument();
    initial.addPage(PAGE);
    const document = loadDocument(initial.save().toBytes());
    const font = embedFont(document, FRACTIONAL_FACE);
    document.page(0).appendContent(content => {
      content.text(text => {
        text.drawGlyphs(font, [{ text: 'Q\u0301', glyphs: [1, 2].map(glyphId => ({ glyphId, xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 })) }], {
          size: 20,
        });
        text.show('Q\u0301a');
      });
    });
    const page = extractText(loadDocument(document.save({ fractionDigits: 0 }).toBytes()), 0);
    expect(page.glyphs.map(glyph => [glyph.gid, glyph.cid])).toStrictEqual([
      [1, 1],
      [2, 2],
      [2, 3],
      [1, 1],
      [3, 4],
    ]);
    expect(page.glyphs.at(-1)?.origin).toStrictEqual([expect.closeTo(FRACTIONAL_FACE.textWidth('Q', 20), 8), 0]);
  });

  it.each([{ inputs: ['a', '\u0301'] }, { inputs: ['a', '\u0301', 'Q\u0301'] }])(
    'restores font codes and width precision before appending $inputs',
    ({ inputs }) => {
      const initial = createDocument({ fileIdentifier: [Uint8Array.of(1), Uint8Array.of(2)] });
      initial.addPage(PAGE);
      const bytes = initial.save().toBytes();
      const prepare = () => {
        const document = loadDocument(bytes);
        const font = embedFont(document, FRACTIONAL_FACE);
        const append = (input: string, stop: boolean): void => {
          document.page(0).appendContent(content => {
            content.text(text => {
              text.font(font, 20);
              text.show(input);
            });
            if (stop) {
              throw new RangeError('stop');
            }
          });
        };
        return { document, append };
      };
      const clean = prepare();
      const recovered = prepare();
      expect(() => {
        recovered.append('Q\u0301', true);
      }).toThrow(RangeError);
      for (const input of inputs) {
        clean.append(input, false);
        recovered.append(input, false);
      }
      expect(recovered.document.save({ fractionDigits: 0 }).toBytes()).toStrictEqual(clean.document.save({ fractionDigits: 0 }).toBytes());
    },
  );

  describe('properties', () => {
    it('measures the pen movement produced by show over composed, positioned and nominal glyphs', async () => {
      const clusters = [
        { text: 'S\u0301', advance: 840 },
        { text: 'S\u0301\u3099', advance: 840 },
        { text: 'ḋ\u0323', advance: 840 },
        { text: 'Q\u0301\u0323', advance: 720 },
        { text: 'S\ufe0f\u0301', advance: 910 },
        { text: '神', advance: 850 },
        { text: 'a', advance: 490 },
      ];
      await fc.assert(
        fc.property(fc.array(fc.constantFrom(...clusters), { maxLength: 20 }), fc.integer({ min: 1, max: 72 }), (input, size) => {
          const text = input.map(cluster => cluster.text).join('');
          const page = show(text, size, undefined, builder => {
            builder.show('a');
          });
          const width = FONT.textWidth(text, size);
          expect(width).toBeCloseTo((input.reduce((total, cluster) => total + cluster.advance, 0) / 1000) * size, 9);
          expect((page.glyphs.at(-1)?.origin[0] ?? 0) - 20).toBeCloseTo(width, 8);
          expect(sources(page)).toBe(text + 'a');
        }),
      );
    });
  });
});

const origins = (page: PageText): Array<Array<number>> => page.glyphs.map(glyph => glyph.origin.map(position => Number(position.toFixed(8))));

describe('combining marks in show with a CFF font', () => {
  // The same glyphs as a CFF font and as a TrueType font: each CFF charstring draws its box, which the TrueType glyph's header states. The fonts map á (U+00E1) and not が (U+304C).
  const glyphs = [
    { advance: 500 },
    { advance: 720, box: [100, -100, 580, 620] },
    { advance: 1000, box: [110, 400, 310, 500] },
    { advance: 0, box: [-280, -200, -160, -80] },
    { advance: 1000, box: [40, 0, 900, 810] },
    { advance: 0, box: [800, 600, 950, 750] },
    { advance: 300, box: [0, 600, 250, 750] },
    { advance: 490, box: [10, 0, 420, 430] },
    { advance: 490, box: [10, 0, 420, 700] },
  ] as const;
  const characters = [
    [0x51, 1],
    [0x3_01, 2],
    [0x3_23, 3],
    [0x30_4b, 4],
    [0x30_99, 5],
    [0x30_9a, 6],
    [0x61, 7],
    [0xe1, 8],
  ] as const;
  const CFF = parseOpenTypeFont(syntheticCff({ name: 'Cff-Marks', glyphs, characters, keying: { kind: 'cid', fontDicts: [{}] } }));
  const TRUE_TYPE = parseOpenTypeFont(syntheticTrueType({ name: 'TrueType-Marks', glyphs, characters }));

  const showIn = (font: typeof CFF, input: string): PageText => {
    const document = createDocument();
    const handle = embedFont(document, font);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(handle, 20);
        text.matrix(1, 0, 0, 1, 20, 40);
        text.show(input);
      });
    });
    return extractText(loadDocument(document.save().toBytes()), 0);
  };

  it.each([
    // Positioned marks are drawn before their base, centred on its ink: Q's ink spans 100 to 580 and −100 to 620; the acute (110 to 310 and 400 to 500) sits 1/16 em above it and the dot below (−280 to −160 and −200 to −80) 1/16 em below it.
    [
      'Q\u0301\u0323a',
      [
        [22.6, 45.65],
        [31.2, 38.35],
        [20, 40],
        [34.4, 40],
      ],
    ],
    // A kana voicing mark starts at the base's origin, or at the end of its advance when it has none, and moves left by as much as its ink passes the base's advance.
    [
      '\u304B\u3099',
      [
        [21, 40],
        [20, 40],
      ],
    ],
    [
      '\u304B\u309A',
      [
        [20, 40],
        [20, 40],
      ],
    ],
    // A cluster the font has a composed glyph for draws that glyph.
    [
      'a\u0301a',
      [
        [20, 40],
        [29.8, 40],
      ],
    ],
  ] as const)('places the marks of %s from the ink its charstrings draw, as from a TrueType font with those glyph boxes', (input, expected) => {
    const page = showIn(CFF, input);
    expect(origins(page)).toStrictEqual(expected);
    expect(origins(showIn(TRUE_TYPE, input))).toStrictEqual(expected);
    expect(sources(page)).toBe(input);
  });

  it.each([
    ['above', [], Array.from({ length: 62 }, () => 30_000)],
    ['right of', Array.from({ length: 62 }, () => 30_000), []],
  ] as const)('places a mark whose ink lies more than 16 ems %s the origin as a mark without ink', (_where, x, y) => {
    // The acute draws a 100-unit square at 30,000^62, about 3.8 × 10^277, so it is centred on Q's ink (100 to 580) by half its advance of 1,000 at the baseline.
    const far = glyphs.map((glyph, index) => (index === 2 ? { advance: 1000, data: charstringAt(x, y) } : glyph));
    const font = parseOpenTypeFont(syntheticCff({ name: 'Cff-Marks', glyphs: far, characters, keying: { kind: 'cid', fontDicts: [{}] } }));
    const page = showIn(font, 'Q́a');
    expect(origins(page)).toStrictEqual([
      [16.8, 40],
      [20, 40],
      [34.4, 40],
    ]);
    expect(sources(page)).toBe('Q́a');
  });

  it('places the marks of a font of 2,048 units to the em from its ink in ems, as from a TrueType font of 2,048 units to the em', () => {
    const cff = parseOpenTypeFont(syntheticCff({ name: 'Cff-Marks', unitsPerEm: 2048, glyphs, characters, keying: { kind: 'cid', fontDicts: [{}] } }));
    const trueType = parseOpenTypeFont(syntheticTrueType({ name: 'TrueType-Marks', unitsPerEm: 2048, glyphs, characters }));
    // The fonts' advances and ink over 2,048 units to the em: a's origin is Q's, 20, plus 720 / 2,048 × 20 = 7.03125.
    const input = 'Q\u0301\u0323a\u304B\u3099';
    const expected = [
      [21.2695312, 43.39844],
      [25.46875, 38.55469],
      [20, 40],
      [27.03125, 40],
      [32.3046874, 40],
      [31.8164062, 40],
    ];
    expect(origins(showIn(cff, input))).toStrictEqual(expected);
    expect(origins(showIn(trueType, input))).toStrictEqual(expected);
  });

  it('walks the charstring of each glyph of a marked cluster once however many times content shows it', () => {
    // Each walk reads defaultWidthX (20) from the Private DICT once, and nothing else reads it while content is drawn.
    const font = parseOpenTypeFont(syntheticCff({ name: 'Cff-Marks', glyphs, characters, keying: { kind: 'cid', fontDicts: [{}] } }));
    const internals = openTypeInternalsOf(font);
    const operators = internals?.outlines === 'cff' ? internals.cff.fontDicts[0]?.privateDict.operators : undefined;
    expect(operators).toBeDefined();
    const document = createDocument();
    const handle = embedFont(document, font);
    const reads = operators === undefined ? undefined : vi.spyOn(operators, 'get');
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(handle, 20);
        for (let index = 0; index < 1000; index++) {
          text.show('Q\u0301');
        }
      });
    });
    expect(reads?.mock.calls.filter(([key]) => key === 20)).toHaveLength(2);
  });
});
