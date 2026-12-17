import { describe, expect, it, vi } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { FontCache } from '../font/fontCache.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const W = [255, 255, 255, 255];
const R = [255, 0, 0, 255];

describe('renderPage', () => {
  it('fills a rectangle on paper, rows top to bottom', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '1 0 0 rg 1 1 2 1 re f', entries: '/CropBox[0 0 4 3]' }] }));
    const page = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([4, 3, []]);
    expect([...page.rgba]).toStrictEqual([...W, ...W, ...W, ...W, ...W, ...R, ...R, ...W, ...W, ...W, ...W, ...W]);
  });

  // ISO 32000-1:2008, Table 30: the CropBox of 4 by 3 units turned a quarter by Rotate 90 and scaled by a UserUnit of 2 is 6 by 8 points, drawn at 144 pixels per inch as 12 by 16 pixels.
  it('reports the size of the rotated box in points beside its size in pixels', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '', entries: '/CropBox[0 0 4 3]/Rotate 90/UserUnit 2' }] }));
    const page = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 144 } });
    expect([page.width, page.height, page.pageWidth, page.pageHeight]).toStrictEqual([12, 16, 6, 8]);
  });

  // A 1 by 1 point page fitted to 2^24 by 2^24 pixels is 2^48 pixels, which maxPixels admits, and 2^50 bytes of RGBA, more than any engine maps.
  it('reports a page buffer that maxPixels admits and the engine cannot allocate as allocation-failed', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '', entries: '/CropBox[0 0 1 1]' }] }));
    const render = () => renderPage(document, 0, { size: { kind: 'fit', width: 2 ** 24, height: 2 ** 24 }, maxPixels: 2 ** 48 });
    let refusal: unknown;
    try {
      render();
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'allocation-failed', length: 2 ** 50 });
    expect(refusal instanceof ResourceLimitError ? refusal.cause : undefined).toBeInstanceOf(RangeError);
  });
});

// The processed bytes renderPage charges for a page that shows a in font A, then in six fonts of 90,000 values each, which together count more than the content interpreter's font cache keeps, and then in font `last`.
const reselectionCharge = (last: 'A' | 'B'): number => {
  const pads = [11, 12, 13, 14, 15, 16];
  const objects = [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 17, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ];
  const resources = `/Font<</A 10 0 R/B 17 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`;
  const content = `BT /A 10 Tf 10 10 Td (a) Tj ${pads.map(number => `/P${String(number)} 10 Tf (a) Tj`).join(' ')} /${last} 10 Tf (a) Tj ET`;
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources }], objects }), { parsedObjectCacheBytes: 0, maxObjectValues: 1_000_000 });
  const budget = createBudget([document]);
  budget.run(() => {
    renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    return undefined;
  });
  return budget.processedBytes.spent;
};

describe('the fonts renderPage keeps', () => {
  it.each([
    {
      label: 'truncated destination',
      body: streamBody('', `1 beginbfchar <0041> <${'0058'.repeat(513)}> endbfchar`),
      state: 'present',
      text: 'X'.repeat(512),
      problem: { code: 'to-unicode-unreadable', detail: '1 destination is longer than 512 code units and cut to its first 512' },
    },
    {
      label: 'overflowing range',
      body: streamBody('', '1 beginbfchar <0041> <0059> endbfchar 1 beginbfrange <0042> <0045> <00FD> endbfrange'),
      state: 'present',
      text: 'Y',
      problem: { code: 'to-unicode-range-overflow', detail: 'the bfrange <00fd> passes byte 255 over 4 codes' },
    },
    {
      label: 'unreadable stream',
      body: streamBody('/Filter/FlateDecode', 'not deflate data'),
      state: 'unreadable',
      text: undefined,
      problem: { code: 'to-unicode-unreadable', detail: 'invalid zlib header' },
    },
  ])('keeps ToUnicode state and text when the font has $label', ({ body, state, text, problem }) => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: 'BT /F 10 Tf 0 0 Td <0041> Tj ET', resources: '/Font<</F 100 0 R>>', mediaBox: '0 0 12 12' }],
        objects: [
          { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[101 0 R]/ToUnicode 102 0 R>>' },
          {
            number: 101,
            body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>',
          },
          { number: 102, body },
        ],
      }),
    );
    const size = { kind: 'resolution', pixelsPerInch: 72 } as const;
    using fonts = vi.spyOn(FontCache.prototype, 'font');
    const rendered = renderPage(document, 0, { size });
    const result = fonts.mock.results[0];
    fonts.mockRestore();
    if (result?.type !== 'return') {
      throw new Error('the font was not loaded');
    }
    const font = result.value;
    const shown = font.glyphs(Uint8Array.of(0x00, 0x41), 1, { checks: 0 });
    if (shown.kind !== 'glyphs') {
      throw new Error(`the string does not split: ${shown.kind}`);
    }
    expect([font.subtype, font.toUnicode, shown.glyphs.map(glyph => inOperation(() => font.toUnicodeText(glyph))), font.warnings]).toStrictEqual([
      'Type0',
      state,
      [text],
      [],
    ]);
    const inspected = listFonts(document);
    expect(inspected.fonts.map(font => [font.toUnicode, font.problems.filter(({ code }) => code.startsWith('to-unicode-'))])).toStrictEqual([
      [state, [problem]],
    ]);
    expect(rendered.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Test: not-embedded: the font embeds no program' }]);
  });

  it('drops the font selected least recently once the fonts count past the bound, and charges it its count when it is selected again', () => {
    // 4,891 bytes for the font, 256 for its store of glyphs and 448 for the glyph of a it kept, beside loading it again, which loading B charges alike.
    expect(reselectionCharge('A') - reselectionCharge('B')).toBe(4891 + 256 + 448);
  });
});
