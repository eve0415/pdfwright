import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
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
  it('drops the font selected least recently once the fonts count past the bound, and charges it its count when it is selected again', () => {
    // 4,891 bytes for the font, 256 for its store of glyphs and 448 for the glyph of a it kept, beside loading it again, which loading B charges alike.
    expect(reselectionCharge('A') - reselectionCharge('B')).toBe(4891 + 256 + 448);
  });
});
