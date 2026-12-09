import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { renderPage } from '../render/renderPage.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

// `count` widths, 500 to 899 in turn.
const widthsOf = (count: number): string => Array.from({ length: count }, (_, index) => String(500 + (index % 400))).join(' ');

// A page whose text selects each of `fonts` Type 0 fonts in turn, `rounds` times, showing CID 1 each time. With `direct`, each descendant has its own W `[0 [7,000 widths]]`, 1,008,000 bytes of entries a font; with `ones`, its own W `[0 [78,000 widths of 1]]`; with `shared`, every descendant names one W of 66 groups `c 901 0 R`, 1,000 CIDs apart, over one array of 1,000 widths, whose 65,536 entries take 9,437,184 bytes a font.
const alternatingPage = (shape: 'direct' | 'ones' | 'shared', fonts: number, rounds: number): Uint8Array => {
  const objects =
    shape === 'shared'
      ? [
          { number: 901, body: `[${widthsOf(1000)}]` },
          { number: 900, body: `[${Array.from({ length: 66 }, (_, group) => `${String(group * 1000)} 901 0 R`).join(' ')}]` },
        ]
      : [];
  const w = shape === 'shared' ? '900 0 R' : shape === 'direct' ? `[0[${widthsOf(7000)}]]` : `[0[${'1 '.repeat(78_000)}]]`;
  let resources = '';
  for (let font = 0; font < fonts; font++) {
    const number = 1000 + font * 2;
    objects.push(
      {
        number: number + 1,
        body: `<</Type/Font/Subtype/CIDFontType0/BaseFont/X${String(font)}/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W ${w}>>`,
      },
      { number, body: `<</Type/Font/Subtype/Type0/BaseFont/X${String(font)}/Encoding/Identity-H/DescendantFonts[${String(number + 1)} 0 R]>>` },
    );
    resources += `/F${String(font)} ${String(number)} 0 R`;
  }
  const run = Array.from({ length: fonts }, (_, font) => `/F${String(font)} 12 Tf <0001> Tj `).join('');
  return textPdfBytes({ pages: [{ content: `BT 1 0 0 1 10 700 Tm ${run.repeat(rounds)}ET`, resources: `/Font<<${resources}>>` }], objects });
};

// The processed bytes `entry` charges for `bytes`, and the count it returns.
const charged = (bytes: Uint8Array, entry: (document: ReturnType<typeof loadDocument>) => number): [number, number] => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const count = budget.run(() => entry(document));
  return [budget.processedBytes.spent, count];
};

describe('the W entries of the fonts a page alternates', () => {
  it('loads 130,000 W ranges and uses their widths as well as the default', () => {
    const ranges = Array.from({ length: 130_000 }, (_, index) => `${String(3 * index + 1)} ${String(3 * index + 2)} 700`).join(' ');
    const bytes = textPdfBytes({
      pages: [{ content: 'BT /F 10 Tf <0000000100020003> Tj ET', resources: '/Font<</F 10 0 R>>' }],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[11 0 R]>>' },
        { number: 11, body: `<</Type/Font/Subtype/CIDFontType2/DW 1000/W[${ranges}]>>` },
      ],
    });
    const glyphs = extractText(loadDocument(bytes, { maxObjectValues: 390_010 }), 0).glyphs;
    expect(glyphs.map(glyph => [glyph.cid, glyph.advance])).toStrictEqual([
      [0, [10, 0]],
      [1, [7, 0]],
      [2, [7, 0]],
      [3, [10, 0]],
    ]);
  });

  it('builds the W entries of each of 12 fonts once for the call, though together they take more than the font cache counts', () => {
    const page = alternatingPage('direct', 12, 10);
    expect([
      charged(page, document => extractText(document, 0).glyphs.length),
      charged(page, document => listFonts(document).fonts.length),
      charged(page, document => listColorants(document).length),
    ]).toStrictEqual([
      [23_255_456, 120],
      [23_256_142, 12],
      [23_254_382, 1],
    ]);
  });

  it('reads again none of 33 fonts whose W arrays of 7,000 widths each a page alternates, nor 3 fonts whose W arrays hold 78,000 widths each', () => {
    const ones = alternatingPage('ones', 3, 13);
    expect([
      charged(alternatingPage('direct', 33, 10), document => extractText(document, 0).glyphs.length),
      charged(ones, document => extractText(document, 0).glyphs.length),
      charged(ones, document => renderPage(document, 0, { size: { kind: 'fit', width: 50, height: 50 } }).width),
      charged(ones, document => {
        let paints = 0;
        walkPaints(document, 0, () => {
          paints += 1;
          return undefined;
        });
        return paints;
      }),
    ]).toStrictEqual([
      [63_965_967, 330],
      [58_753_766, 39],
      [58_755_578, 38],
      [79_196_956, 39],
    ]);
  });

  it('builds the W entries of two fonts that share one W of 65,536 entries once each for the call, however often the page alternates them', () => {
    expect([
      charged(alternatingPage('shared', 2, 57), document => extractText(document, 0).glyphs.length),
      charged(alternatingPage('shared', 2, 60), document => renderPage(document, 0, { size: { kind: 'fit', width: 50, height: 50 } }).width),
      charged(alternatingPage('shared', 2, 60), document => {
        let paints = 0;
        walkPaints(document, 0, () => {
          paints += 1;
          return undefined;
        });
        return paints;
      }),
    ]).toStrictEqual([
      [19_035_634, 114],
      [19_045_450, 38],
      [19_041_363, 120],
    ]);
  });
});
