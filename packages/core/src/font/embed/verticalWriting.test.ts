import type { PdfFont } from '../../document/fontRecord.ts';
import type { TextBuilder } from '../../document/textObject.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { describe, expect, it } from 'vitest';

import { fontHostOf } from '../../document/fontRecord.ts';
import { entry, keys, objectText, pageContent, pageResource, resolved } from '../../document/inspectSaved.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { UnsupportedFeatureError, VerticalTextError } from '../../error/unsupportedFeatureError.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { pt } from '../../length/length.ts';
import { buildPdf } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { embedFont } from './embedFont.ts';
import { VERTICAL_GLYPHS, verticalFontOptions } from './verticalFontFixture.ts';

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
});

describe('vertical show', () => {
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

  it('refuses a transformed character the font gives no vertical alternate and draws it horizontally', () => {
    const document = createDocument();
    const horizontal = embedFont(document, FONT);
    const vertical = embedFont(document, FONT, { writingMode: 'vertical' });
    document.addPage(PAGE).draw(content => {
      content.text(text => {
        text.font(vertical, 10);
        expect(() => {
          text.show('か！');
        }).toThrow(VerticalTextError);
        expect(() => {
          text.show('か！');
        }).toThrow(expect.objectContaining({ reason: 'vertical-text-form', codePoint: 0xff_01, index: 1 }));
        text.font(horizontal, 10);
        text.show('！');
      });
    });
    expect(glyphs(loadDocument(document.save().toBytes())).map(glyph => glyph.gid)).toStrictEqual([VERTICAL_GLYPHS.exclamation]);
  });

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
});

describe('vertical drawGlyphs', () => {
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

  it('writes the vertical Type 0 font when a loaded document draws a font vertically after drawing it horizontally', () => {
    const document = loadDocument(sourcePdf());
    const horizontal = embedFont(document, FONT);
    const vertical = embedFont(document, FONT, { writingMode: 'vertical' });
    document.page(0).appendContent(content => {
      content.text(text => {
        text.font(horizontal, 10);
        text.show('漢');
      });
    });
    // Reading the page builds the font's objects, so that the next append adds a Type 0 font to a font already built.
    expect(extractText(document, 0).glyphs).toHaveLength(1);
    document.page(0).appendContent(content => {
      content.text(text => {
        text.font(vertical, 10);
        text.show('漢');
      });
    });
    const reloaded = loadDocument(document.save({ mode: 'full' }).toBytes());
    expect(glyphs(reloaded).map(glyph => [glyph.gid, glyph.text, glyph.writingMode])).toStrictEqual([
      [VERTICAL_GLYPHS.kan, '漢', 0],
      [VERTICAL_GLYPHS.kan, '漢', 1],
    ]);
    const fonts = extractText(reloaded, 0).glyphs.map(glyph => glyph.font);
    expect(new Set(fonts).size).toBe(2);
  });
});
