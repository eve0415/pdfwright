import type { PdfFont } from '../../document/fontRecord.ts';
import type { TextBuilder } from '../../document/textObject.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { describe, expect, it } from 'vitest';

import { fontHostOf } from '../../document/fontRecord.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { entry, keys, objectText, pageContent, pageResource, resolved } from '../../document/testing/inspectSaved.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError, VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { pt } from '../../length/length.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { buildPdf, latin1Text } from '../../testing/pdfBuilder.ts';
import { charstringAt, syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { VERTICAL_GLYPHS, verticalCffOptions, verticalFontOptions } from '../testing/verticalFontFixture.ts';

import { embedFont } from './embedFont.ts';

const FONT = parseOpenTypeFont(syntheticTrueType(verticalFontOptions));
const PAGE = { mediaBox: rect(pt(0), pt(0), pt(300), pt(300)) };

// A created document with one page that `render` draws, given the font's handle for each writing mode, saved and read back.
const saved = (render: (text: TextBuilder, horizontal: PdfFont, vertical: PdfFont) => void, language?: string, font: OpenTypeFont = FONT) => {
  const document = createDocument();
  const horizontal = embedFont(document, font);
  const vertical = embedFont(document, font, language === undefined ? { writingMode: 'vertical' } : { writingMode: 'vertical', language });
  document.addPage(PAGE).draw(content => {
    content.text(text => {
      render(text, horizontal, vertical);
    });
  });
  return loadDocument(document.save().toBytes());
};

const glyphs = (document: ReturnType<typeof loadDocument>) =>
  extractText(document, 0).glyphs.map(glyph => ({ gid: glyph.gid, text: glyph.text, writingMode: glyph.writingMode, origin: glyph.origin }));

const descendant = (document: ReturnType<typeof loadDocument>, type0: PdfObject): PdfObject => {
  const descendants = entry(document, type0, 'DescendantFonts');
  if (descendants.kind !== 'array' || descendants.items[0] === undefined) {
    throw new Error('DescendantFonts is not an array of one font');
  }
  return resolved(document, descendants.items[0]);
};

const placed = (glyphId: number, yAdvance: number) => ({ glyphId, xAdvance: 0, yAdvance, xOffset: 0, yOffset: 0 });

// A one-page file with no fonts.
const sourcePdf = (): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// The object number each name in the first page's Font resources refers to.
const fontNumbers = (document: ReturnType<typeof loadDocument>): Record<string, number> => {
  const fonts = resolved(document, document.page(0).resources().get(pdfName('Font').bytes));
  if (fonts.kind !== 'dictionary') {
    throw new Error('the page has no Font dictionary');
  }
  return Object.fromEntries([...fonts.entries.entries()].map(([name, value]) => [latin1Text(name), value.kind === 'reference' ? value.objectNumber : -1]));
};

// The vertical fixture at 2,048 units to the em, so that its metrics are fractions in glyph space: か is 488.28125 wide, with its vertical origin at 429.6875.
const FINE = parseOpenTypeFont(syntheticTrueType({ ...verticalFontOptions, unitsPerEm: 2048 }));

const encoding = (document: ReturnType<typeof loadDocument>, name: string): string =>
  objectText(entry(document, pageResource(document, 0, 'Font', name), 'Encoding'));

describe('embedFont with writingMode', () => {
  it('returns one handle for each writing mode of a font and the same handle again for the same mode', () => {
    const document = createDocument();
    const horizontal = embedFont(document, FONT);
    const vertical = embedFont(document, FONT, { writingMode: 'vertical' });
    expect(vertical).not.toBe(horizontal);
    expect(embedFont(document, FONT, { writingMode: 'horizontal' })).toBe(horizontal);
    expect(embedFont(document, FONT, { writingMode: 'vertical' })).toBe(vertical);
    expect(fontHostOf(document)?.fonts).toHaveLength(1);
  });

  it('keeps the language system of the vertical handle and refuses a language for a horizontal one', () => {
    const document = createDocument();
    const vertical = embedFont(document, FONT, { writingMode: 'vertical', language: 'JAN' });
    expect(embedFont(document, FONT, { writingMode: 'vertical', language: 'JAN ' })).toBe(vertical);
    expect(() => embedFont(document, FONT, { writingMode: 'vertical' })).toThrow(expect.objectContaining({ reason: 'font-language' }));
    expect(() => embedFont(document, FONT, { writingMode: 'vertical', language: 'KOR' })).toThrow(expect.objectContaining({ reason: 'font-language' }));
    expect(() => embedFont(createDocument(), FONT, { language: 'JAN' })).toThrow(InvalidArgumentError);
    expect(() => embedFont(createDocument(), FONT, { language: 'JAN' })).toThrow(expect.objectContaining({ reason: 'font-language' }));
    for (const language of ['', 'JAPAN', 7]) {
      // @ts-expect-error A caller without type checking can pass any language.
      expect(() => embedFont(document, FONT, { writingMode: 'vertical', language })).toThrow(
        expect.objectContaining({ name: 'InvalidArgumentError', reason: 'layout-tag' }),
      );
    }
  });

  it('refuses an unknown writing mode', () => {
    // @ts-expect-error A caller without type checking can pass any writing mode.
    expect(() => embedFont(createDocument(), FONT, { writingMode: 'sideways' })).toThrow(InvalidArgumentError);
  });

  it('refuses a vertical handle for a font without vertical metrics and records nothing', () => {
    const flat = parseOpenTypeFont(syntheticTrueType({ ...verticalFontOptions, omit: ['vhea', 'vmtx'] }));
    const document = createDocument();
    expect(() => embedFont(document, flat, { writingMode: 'vertical' })).toThrow(UnsupportedFeatureError);
    expect(() => embedFont(document, flat, { writingMode: 'vertical' })).toThrow(expect.objectContaining({ reason: 'font-no-vertical-metrics' }));
    expect(fontHostOf(document)?.fonts).toHaveLength(0);
    embedFont(document, flat);
    expect(fontHostOf(document)?.fonts).toHaveLength(1);
  });

  it('embeds a vertical CFF font when the .notdef walk is refused and there is no typographic ascender', () => {
    const font = parseOpenTypeFont(
      syntheticCff({ ...verticalCffOptions, ascender: 920, omit: ['OS/2'], glyphs: [{ advance: 1000, data: [0] }, ...verticalCffOptions.glyphs.slice(1)] }),
    );
    const document = createDocument();
    embedFont(document, font, { writingMode: 'vertical' });
    expect(font.verticalMetrics(0)?.originY).toBe(920);
    expect(font.verticalMetrics(1)?.originY).toBe(600);
  });
  it('reads the vert substitutions when a vertical handle is made, so that a malformed GSUB throws there and records nothing', () => {
    // A GSUB header whose ScriptList, FeatureList and LookupList offsets lie past the six-byte table.
    const malformed = parseOpenTypeFont(syntheticTrueType({ ...verticalFontOptions, gsub: [0, 1, 0, 0, 0, 10] }));
    const document = createDocument();
    expect(() => embedFont(document, malformed, { writingMode: 'vertical' })).toThrow(ParseError);
    expect(() => embedFont(document, malformed, { writingMode: 'vertical' })).toThrow(expect.objectContaining({ reason: 'font-truncated' }));
    expect(fontHostOf(document)?.fonts).toHaveLength(0);
  });
});

describe('vertical show', () => {
  it.each([
    ['with OS/2', []],
    ['without OS/2', ['OS/2']],
  ] as const)('uses CFF glyph bounds for both written origins and positioning without VORG, %s', (_tables, omit) => {
    const cff = parseOpenTypeFont(syntheticCff({ ...verticalCffOptions, omit }));
    const document = saved(
      (text, _horizontal, vertical) => {
        text.font(vertical, 10);
        text.show('AB');
        text.drawGlyphs(
          vertical,
          [
            { text: 'A', glyphs: [placed(1, -1000)] },
            { text: 'B', glyphs: [placed(2, -1000)] },
          ],
          { size: 10, matrix: [1, 0, 0, 1, 100, 200] },
        );
      },
      undefined,
      cff,
    );
    const cidFont = descendant(document, pageResource(document, 0, 'Font', 'F1'));
    expect(objectText(entry(document, cidFont, 'DW2'))).toBe('[600 -1000]');
    expect(objectText(entry(document, cidFont, 'W2'))).toBe('[2 [-1000 400 700]]');
    expect(pageContent(document, 0)).toContain('1 0 0 1 103 206 Tm\n<0001> Tj\n1 0 0 1 104 197 Tm\n<0002> Tj\n1 0 0 1 100 180 Tm\n');
  });

  it('falls back to the typographic ascender for a CFF glyph whose top lies more than 16 ems from the baseline, so that show, drawGlyphs and save write it', () => {
    // Glyph 1 draws a 100-unit line at y = 30,000^62, about 3.8 × 10^277.
    const far = {
      advance: 600,
      data: charstringAt(
        [],
        Array.from({ length: 62 }, () => 30_000),
      ),
      vertical: { advance: 1000, topSideBearing: 100 },
    };
    const cff = parseOpenTypeFont(
      syntheticCff({ ...verticalCffOptions, glyphs: verticalCffOptions.glyphs.map((glyph, index) => (index === 1 ? far : glyph)) }),
    );
    const document = saved(
      (text, _horizontal, vertical) => {
        text.font(vertical, 10);
        text.show('AB');
        text.drawGlyphs(
          vertical,
          [
            { text: 'A', glyphs: [placed(1, -1000)] },
            { text: 'B', glyphs: [placed(2, -1000)] },
          ],
          { size: 10, matrix: [1, 0, 0, 1, 100, 200] },
        );
      },
      undefined,
      cff,
    );
    const cidFont = descendant(document, pageResource(document, 0, 'Font', 'F1'));
    expect(objectText(entry(document, cidFont, 'DW2'))).toBe('[800 -1000]');
    expect(objectText(entry(document, cidFont, 'W2'))).toBe('[2 [-1000 400 700]]');
    expect(pageContent(document, 0)).toContain('1 0 0 1 103 208 Tm\n<0001> Tj\n1 0 0 1 104 197 Tm\n<0002> Tj\n1 0 0 1 100 180 Tm\n');
  });

  it('uses CFF glyph bounds for the written origins under a FontMatrix that shears x by y within the tolerance embedFont admits', () => {
    const cff = parseOpenTypeFont(syntheticCff({ ...verticalCffOptions, keying: { kind: 'cid', fontDicts: [{ fontMatrix: [0.001, 0, 1e-9, 0.001, 0, 0] }] } }));
    const document = saved(
      (text, _horizontal, vertical) => {
        text.font(vertical, 10);
        text.show('AB');
      },
      undefined,
      cff,
    );
    const cidFont = descendant(document, pageResource(document, 0, 'Font', 'F1'));
    expect(objectText(entry(document, cidFont, 'DW2'))).toBe('[600 -1000]');
    expect(objectText(entry(document, cidFont, 'W2'))).toBe('[2 [-1000 400 700]]');
  });

  it('writes an Identity-V Type 0 font whose CIDFont gives DW2 and W2, and advances by them', () => {
    const document = saved((text, _horizontal, vertical) => {
      text.font(vertical, 10);
      text.matrix(1, 0, 0, 1, 100, 200);
      text.show('か、A1');
    });
    const type0 = pageResource(document, 0, 'Font', 'F1');
    expect(objectText(entry(document, type0, 'Encoding'))).toBe('/Identity-V');
    const cidFont = descendant(document, type0);
    expect(keys(cidFont)).toStrictEqual(['Type', 'Subtype', 'BaseFont', 'CIDSystemInfo', 'FontDescriptor', 'DW', 'W', 'DW2', 'W2', 'CIDToGIDMap']);
    expect(objectText(entry(document, cidFont, 'W'))).toBe('[3 [600 500]]');
    expect(objectText(entry(document, cidFont, 'DW2'))).toBe('[880 -1000]');
    expect(objectText(entry(document, cidFont, 'W2'))).toBe('[3 [-1250 300 880 -1000 250 800]]');
    expect(glyphs(document)).toStrictEqual([
      { gid: VERTICAL_GLYPHS.ka, text: 'か', writingMode: 1, origin: [100, 200] },
      { gid: VERTICAL_GLYPHS.commaVert, text: '、', writingMode: 1, origin: [100, 190] },
      { gid: VERTICAL_GLYPHS.latinA, text: 'A', writingMode: 1, origin: [100, 180] },
      { gid: VERTICAL_GLYPHS.digitOne, text: '1', writingMode: 1, origin: [100, 167.5] },
    ]);
  });

  it('substitutes the vertical alternate of the script each character resolves to', () => {
    const document = saved((text, horizontal, vertical) => {
      text.font(vertical, 10);
      text.show('漢ー');
      text.show('かー');
      text.show('ー');
      text.font(horizontal, 10);
      text.show('ー');
    });
    expect(glyphs(document).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([
      [VERTICAL_GLYPHS.kan, '漢'],
      [VERTICAL_GLYPHS.barVertHani, 'ー'],
      [VERTICAL_GLYPHS.ka, 'か'],
      [VERTICAL_GLYPHS.barVertKana, 'ー'],
      [VERTICAL_GLYPHS.barVertKana, 'ー'],
      [VERTICAL_GLYPHS.bar, 'ー'],
    ]);
  });

  it("applies the substitutions of the handle's language system", () => {
    const document = saved((text, _horizontal, vertical) => {
      text.font(vertical, 10);
      text.show('かー');
    }, 'JAN');
    expect(glyphs(document).map(glyph => glyph.gid)).toStrictEqual([VERTICAL_GLYPHS.ka, VERTICAL_GLYPHS.barVertHani]);
  });

  it('resolves the script of a character after one beyond the BMP', () => {
    const astral = parseOpenTypeFont(
      syntheticTrueType({ ...verticalFontOptions, characters: [...verticalFontOptions.characters, [0x2_00_0b, VERTICAL_GLYPHS.kan]] }),
    );
    const document = saved(
      (text, _horizontal, vertical) => {
        text.font(vertical, 10);
        text.show('𠀋ー');
      },
      undefined,
      astral,
    );
    expect(glyphs(document).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([
      [VERTICAL_GLYPHS.kan, '𠀋'],
      [VERTICAL_GLYPHS.barVertHani, 'ー'],
    ]);
  });

  // ！ (U+FF01) and 、 (U+3001) are Tu, and （ (U+FF08) is Tr (UAX #50); the font gives ！ and （ no alternate, and 、 one only through its vert feature.
  const transformed = { ...verticalFontOptions, characters: [...verticalFontOptions.characters, [0xff_08, VERTICAL_GLYPHS.digitOne] as const] };
  const withVert = parseOpenTypeFont(syntheticTrueType(transformed));
  const withoutVert = parseOpenTypeFont(
    syntheticTrueType({ name: transformed.name, unitsPerEm: 1000, glyphs: transformed.glyphs, characters: transformed.characters }),
  );

  it.each([
    ['Tu', '！', 9],
    ['Tr', '（', 12],
  ] as const)('draws a %s character without an alternate with its ordinary glyph when the font has a vert feature', (_orientation, character, glyphId) => {
    const document = saved(
      (text, _horizontal, vertical) => {
        text.font(vertical, 10);
        text.show(`か${character}、`);
      },
      undefined,
      withVert,
    );
    expect(glyphs(document).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([
      [1, 'か'],
      [glyphId, character],
      [3, '、'],
    ]);
  });

  it.each([
    ['Tu', 'か！', 0xff_01],
    ['Tr', 'か（', 0xff_08],
  ] as const)('refuses a %s character without an alternate when the font has no vert feature, and records nothing', (_orientation, shown, codePoint) => {
    const document = createDocument();
    const horizontal = embedFont(document, withoutVert);
    const vertical = embedFont(document, withoutVert, { writingMode: 'vertical' });
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(vertical, 10);
        expect(() => {
          text.show(shown);
        }).toThrow(VerticalTextError);
        expect(() => {
          text.show(shown);
        }).toThrow(expect.objectContaining({ reason: 'vertical-text-form', codePoint, index: 1 }));
        text.font(horizontal, 10);
        text.show('！');
      });
    });
    expect(glyphs(loadDocument(document.save().toBytes())).map(glyph => glyph.gid)).toStrictEqual([VERTICAL_GLYPHS.exclamation]);
  });

  it.each([
    ['Tu', '？', ''],
    ['Tr', '［', ''],
    // U+0903, a spacing mark that stays unattached, sends the whole string through the cluster path.
    ['Tu', '？', 'ः'],
  ] as const)(
    'draws .notdef upright for an unmapped %s character %s followed by %j with missingGlyph notdef when the font has no vert feature',
    (_orientation, character, after) => {
      const document = saved(
        (text, _horizontal, vertical) => {
          text.font(vertical, 10);
          text.show(`か${character}${after}`, { missingGlyph: 'notdef' });
        },
        undefined,
        withoutVert,
      );
      expect(glyphs(document).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([[1, 'か'], [0, character], ...(after === '' ? [] : [[0, after]])]);
    },
  );

  it('shows the composed form the font maps, mapped to the source text, and refuses a mark that stays attached whatever marks says', () => {
    const document = createDocument();
    const vertical = embedFont(document, FONT, { writingMode: 'vertical' });
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(vertical, 10);
        text.show('が');
        for (const marks of ['place', 'leave'] as const) {
          expect(() => {
            text.show('漢゙', { marks });
          }).toThrow(expect.objectContaining({ name: 'VerticalTextError', reason: 'vertical-text-mark', codePoint: 0x30_99, index: 1 }));
        }
      });
    });
    expect(glyphs(loadDocument(document.save().toBytes())).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([[VERTICAL_GLYPHS.ga, 'か\u3099']]);
  });

  it.each([
    ['A\u0301\u0300', 0x00_c1, 0x03_00, 2],
    ['\u{11099}\u{110ba}\u0300', 0x01_10_9a, 0x03_00, 4],
    ['A\u0301\u0327', 0x00_c1, 0x03_27, 2],
    ['A\u0327\u0301', 0x00_c1, 0x03_27, 1],
    ['A\u0301\u0301', 0x00_c1, 0x03_01, 2],
  ] as const)('reports the source index of a mark left after composing %s and records no glyphs', (shown, composed, codePoint, index) => {
    const font = parseOpenTypeFont(
      syntheticTrueType({
        ...verticalFontOptions,
        characters: [
          [composed, VERTICAL_GLYPHS.latinA],
          [codePoint, VERTICAL_GLYPHS.voicedMark],
          [0x6f_22, VERTICAL_GLYPHS.kan],
        ],
      }),
    );
    const document = createDocument();
    const vertical = embedFont(document, font, { writingMode: 'vertical' });
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(vertical, 10);
        const show = (): void => {
          text.show(shown);
        };
        expect(show).toThrow(VerticalTextError);
        expect(show).toThrow(expect.objectContaining({ reason: 'vertical-text-mark', codePoint, index }));
        text.show('漢');
      });
    });
    const reloaded = loadDocument(document.save().toBytes());
    expect(pageContent(reloaded, 0)).toContain('<0001> Tj\n');
    expect(glyphs(reloaded).map(glyph => [glyph.gid, glyph.text])).toStrictEqual([[VERTICAL_GLYPHS.kan, '漢']]);
  });
});

describe('vertical drawGlyphs', () => {
  it('writes the hhea ascender for a CFF glyph that uses random and uses it to position the glyph', () => {
    const font = parseOpenTypeFont(
      syntheticCff({
        ...verticalCffOptions,
        ascender: 920,
        omit: ['OS/2'],
        // The glyph moves to (0, 0), draws a line of random length, then draws 100 units up.
        glyphs: verticalCffOptions.glyphs.map((glyph, id) => (id === 1 ? { ...glyph, data: [139, 139, 21, 12, 23, 139, 5, 139, 239, 5, 14] } : glyph)),
      }),
    );
    const document = saved(
      (text, _horizontal, vertical) => {
        text.drawGlyphs(vertical, [{ text: 'A', glyphs: [placed(1, -1000)] }], { size: 10, matrix: [1, 0, 0, 1, 100, 200] });
        text.show('B');
      },
      undefined,
      font,
    );
    const cidFont = descendant(document, pageResource(document, 0, 'Font', 'F1'));
    expect(objectText(entry(document, cidFont, 'DW2'))).toBe('[920 -1000]');
    expect(objectText(entry(document, cidFont, 'W2'))).toBe('[2 [-1000 400 700]]');
    expect(pageContent(document, 0)).toContain('1 0 0 1 103 209.2 Tm\n<0001> Tj\n1 0 0 1 100 190 Tm\n<0002> Tj\n');
  });

  it("adds each glyph's position vector to its text matrix, substitutes nothing, and leaves the pen at the sum of advances", () => {
    const document = saved((text, _horizontal, vertical) => {
      text.drawGlyphs(
        vertical,
        [
          { text: 'A', glyphs: [placed(VERTICAL_GLYPHS.latinA, -1250)] },
          { text: '、', glyphs: [placed(VERTICAL_GLYPHS.comma, -1000)] },
        ],
        { size: 10, matrix: [1, 0, 0, 1, 100, 200] },
      );
      text.show('か');
    });
    expect(pageContent(document, 0)).toContain('1 0 0 1 103 208.8 Tm\n<0001> Tj\n1 0 0 1 105 196.3 Tm\n<0002> Tj\n1 0 0 1 100 177.5 Tm\n');
    expect(glyphs(document)).toStrictEqual([
      { gid: VERTICAL_GLYPHS.latinA, text: 'A', writingMode: 1, origin: [103, 208.8] },
      { gid: VERTICAL_GLYPHS.comma, text: '、', writingMode: 1, origin: [105, 196.3] },
      { gid: VERTICAL_GLYPHS.ka, text: 'か', writingMode: 1, origin: [100, 177.5] },
    ]);
  });
});

describe('vertical drawGlyphs under a rotated and scaled matrix', () => {
  it('maps the position vector through the matrix', () => {
    const document = saved((text, _horizontal, vertical) => {
      text.drawGlyphs(
        vertical,
        [
          { text: 'A', glyphs: [placed(VERTICAL_GLYPHS.latinA, -1250)] },
          { text: '、', glyphs: [placed(VERTICAL_GLYPHS.comma, -1000)] },
        ],
        { size: 10, matrix: [0, 2, -1, 0, 100, 200] },
      );
    });
    // A's vector (300, 880) maps to (−8.8, 6) and 、's (500, 880) to (−8.8, 10); the pen moves by (12.5, 0) after A and ends at (122.5, 200).
    expect(pageContent(document, 0)).toContain('0 2 -1 0 91.2 206 Tm\n<0001> Tj\n0 2 -1 0 103.7 210 Tm\n<0002> Tj\n0 2 -1 0 122.5 200 Tm\n');
  });
});

describe('vertical metrics as written', () => {
  it('places drawGlyphs by the width and vertical origin at the precision the CIDFont writes them', () => {
    const document = createDocument({ fractionDigits: 1 });
    const vertical = embedFont(document, FINE, { writingMode: 'vertical' });
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.drawGlyphs(vertical, [{ text: 'か', glyphs: [placed(VERTICAL_GLYPHS.ka, -2048)] }], { size: 6000 });
      });
    });
    const reloaded = loadDocument(document.save().toBytes());
    // At one digit the width is 488.3 and the origin 429.7, so the vector is (244.15, 429.7) × 6 rather than (244.140625, 429.6875) × 6.
    expect(objectText(entry(reloaded, descendant(reloaded, pageResource(reloaded, 0, 'Font', 'F1')), 'DW2'))).toBe('[429.7 -1000]');
    expect(pageContent(reloaded, 0)).toContain('1 0 0 1 1464.9 2578.2 Tm\n<0001> Tj\n1 0 0 1 0 -6000 Tm\n');
  });

  it('keeps the widths of a CIDFont under a vertical Type 0 font at the precision content was written at when a loaded document is saved with fewer digits', () => {
    const document = loadDocument(sourcePdf());
    const vertical = embedFont(document, FINE, { writingMode: 'vertical' });
    document.page(0).appendContent(content => {
      content.text(text => {
        text.drawGlyphs(vertical, [{ text: 'か', glyphs: [placed(VERTICAL_GLYPHS.ka, -2048)] }], { size: 10 });
      });
    });
    const reloaded = loadDocument(document.save({ mode: 'full', fractionDigits: 2 }).toBytes());
    const cidFont = descendant(reloaded, pageResource(reloaded, 0, 'Font', 'F1'));
    expect([objectText(entry(reloaded, cidFont, 'W')), objectText(entry(reloaded, cidFont, 'DW2'))]).toStrictEqual(['[1 [488.28125]]', '[429.6875 -1000]']);
  });
});

describe('fonts drawn in both writing modes', () => {
  it('writes two Type 0 fonts over one CIDFont, program and ToUnicode CMap', () => {
    const document = saved((text, horizontal, vertical) => {
      text.font(horizontal, 10);
      text.show('漢');
      text.font(vertical, 10);
      text.show('漢、');
    });
    const first = pageResource(document, 0, 'Font', 'F1');
    const second = pageResource(document, 0, 'Font', 'F2');
    expect(objectText(entry(document, first, 'Encoding'))).toBe('/Identity-H');
    expect(objectText(entry(document, second, 'Encoding'))).toBe('/Identity-V');
    expect(objectText(first).replace('/Identity-H', '')).toBe(objectText(second).replace('/Identity-V', ''));
    expect(glyphs(document).map(glyph => [glyph.gid, glyph.text, glyph.writingMode])).toStrictEqual([
      [VERTICAL_GLYPHS.kan, '漢', 0],
      [VERTICAL_GLYPHS.kan, '漢', 1],
      [VERTICAL_GLYPHS.commaVert, '、', 1],
    ]);
  });

  it.each([
    ['horizontal', 'vertical'],
    ['vertical', 'horizontal'],
  ] as const)('writes the second Type 0 font when a loaded document draws a font %s, reads it, then draws it %s', (first, second) => {
    const document = loadDocument(sourcePdf());
    const handles = { horizontal: embedFont(document, FONT), vertical: embedFont(document, FONT, { writingMode: 'vertical' }) };
    const append = (mode: 'horizontal' | 'vertical'): void => {
      document.page(0).appendContent(content => {
        content.text(text => {
          text.font(handles[mode], 10);
          text.show('漢');
        });
      });
    };
    append(first);
    // Reading the page builds the font's objects, so that the next append adds a Type 0 font to a font already built.
    expect(extractText(document, 0).glyphs).toHaveLength(1);
    append(second);
    const reloaded = loadDocument(document.save({ mode: 'full' }).toBytes());
    const modes = { horizontal: 0, vertical: 1 } as const;
    expect(extractText(reloaded, 0).glyphs.map(glyph => [glyph.gid, glyph.text, glyph.writingMode])).toStrictEqual([
      [VERTICAL_GLYPHS.kan, '漢', modes[first]],
      [VERTICAL_GLYPHS.kan, '漢', modes[second]],
    ]);
  });

  it.each(['horizontal', 'vertical'] as const)('writes a Type 0 font for a %s handle that content selects and shows nothing with', idle => {
    const document = saved((text, horizontal, vertical) => {
      const handles = { horizontal, vertical };
      text.font(handles[idle], 10);
      text.font(handles[idle === 'horizontal' ? 'vertical' : 'horizontal'], 10);
      text.show('漢');
    });
    const encodings = ['F1', 'F2'].map(name => objectText(entry(document, pageResource(document, 0, 'Font', name), 'Encoding')));
    expect(encodings).toStrictEqual(idle === 'horizontal' ? ['/Identity-H', '/Identity-V'] : ['/Identity-V', '/Identity-H']);
    expect(glyphs(document).map(glyph => glyph.gid)).toStrictEqual([VERTICAL_GLYPHS.kan]);
  });
  it('starts the block with the Identity-H Type 0 font when one append to a loaded document draws both writing modes of a new font', () => {
    const document = loadDocument(sourcePdf());
    const horizontal = embedFont(document, FONT);
    const vertical = embedFont(document, FONT, { writingMode: 'vertical' });
    document.page(0).appendContent(content => {
      content.text(text => {
        text.font(vertical, 10);
        text.show('漢');
        text.font(horizontal, 10);
        text.show('漢');
      });
    });
    const reloaded = loadDocument(document.save({ mode: 'full' }).toBytes());
    // The source holds objects 1 to 3, so the font's six-object block is 4 to 9, and the second Type 0 font is 10.
    expect([fontNumbers(reloaded), encoding(reloaded, 'F1'), encoding(reloaded, 'F2')]).toStrictEqual([{ F1: 10, F2: 4 }, '/Identity-V', '/Identity-H']);
  });

  it('numbers the vertical Type 0 font of a font drawn both ways in a created document after every font block', () => {
    const second = parseOpenTypeFont(syntheticTrueType({ ...verticalFontOptions, name: 'Vertical-Second' }));
    const document = createDocument();
    const first = { horizontal: embedFont(document, FONT), vertical: embedFont(document, FONT, { writingMode: 'vertical' }) };
    const other = embedFont(document, second);
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(first.horizontal, 10);
        text.show('漢');
        text.font(first.vertical, 10);
        text.show('漢');
        text.font(other, 10);
        text.show('漢');
      });
    });
    const numbers = fontNumbers(loadDocument(document.save().toBytes()));
    // The page's content stream is 4; each TrueType block is six objects, in embedding order, and the second Type 0 font follows both blocks.
    expect(numbers).toStrictEqual({ F1: 5, F2: 17, F3: 11 });
  });

  it("ends a CFF font's Type 0 BaseFont with the name of its CMap and leaves the CIDFont's without one", () => {
    const cff = parseOpenTypeFont(
      syntheticCff({
        name: 'CffVertical-Regular',
        unitsPerEm: 1000,
        glyphs: [
          { advance: 1000, box: [100, -120, 900, 880] },
          { advance: 1000, box: [50, -120, 950, 880] },
        ],
        characters: [[0x6f_22, 1]],
        vertical: { defaultOriginY: 880 },
      }),
    );
    const document = saved(
      (text, horizontal, vertical) => {
        text.font(horizontal, 10);
        text.show('漢');
        text.font(vertical, 10);
        text.show('漢');
      },
      undefined,
      cff,
    );
    const baseFont = (value: PdfObject): string => objectText(entry(document, value, 'BaseFont')).replace(/^\/[A-Z]{6}\+/u, '/');
    const type0s = ['F1', 'F2'].map(name => pageResource(document, 0, 'Font', name));
    expect([...type0s.map(type0 => baseFont(type0)), ...type0s.map(type0 => baseFont(descendant(document, type0)))]).toStrictEqual([
      '/CffVertical-Regular-Identity-H',
      '/CffVertical-Regular-Identity-V',
      '/CffVertical-Regular',
      '/CffVertical-Regular',
    ]);
  });
});
