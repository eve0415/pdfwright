import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Helvetica with no program: every glyph it shows is drawn as a grey box when the mode fills or strokes.
const unembedded = (mode: number) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: `BT /F1 10 Tf ${String(mode)} Tr 2 4 Td (AB) Tj ET`, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 16 14]' }],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    }),
  );

const paper = (width: number, height: number): Array<number> => Array.from({ length: width * height * 4 }, () => 255);

describe('render modes', () => {
  it.each([3, 7])('draws nothing and warns of nothing for text in render mode %i, whose glyphs paint nothing', mode => {
    const page = renderPage(unembedded(mode), 0, { size: PPI_72 });
    expect([page.width, page.height, page.warnings]).toStrictEqual([16, 14, []]);
    expect([...page.rgba]).toStrictEqual(paper(16, 14));
  });

  it.each([0, 1, 2, 4, 5, 6])('draws boxes with a font-not-drawn warning for the same text in render mode %i', mode => {
    const page = renderPage(unembedded(mode), 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: expect.stringContaining('Helvetica') }]);
    expect([...page.rgba]).not.toStrictEqual(paper(16, 14));
  });
});
