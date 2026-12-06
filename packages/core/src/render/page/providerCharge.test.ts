import type { LoadedDocument } from '../../document/loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Two strings in a TrueType font with no program, so that a font provider is asked for one.
const documentOf = (): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: 'BT /F1 10 Tf 1 1 Td (A) Tj (A) Tj ET', resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 16 12]' }],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/FirstChar 65/LastChar 65/Widths[500]>>' }],
    }),
  );

// A program whose glyph for A is a box, padded with a table no reader looks at.
const program = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Provided',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
    characters: [[0x41, 1]],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// The processed bytes renderPage charges for the page with a provider giving `bytes`, which edits the document when `edits` is set, so that the object revision changes between the two strings.
const spent = (bytes: Uint8Array, edits: boolean): number => {
  const document = documentOf();
  const budget = createBudget([document]);
  let calls = 0;
  budget.run(() =>
    renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        calls++;
        if (edits) {
          const font = { kind: 'reference', objectNumber: 100, generation: 0 } as const;
          document.set(font, document.get(font));
        }
        return bytes;
      },
    }),
  );
  expect(calls).toBe(1);
  return budget.processedBytes.spent;
};

describe('a font program from fontProvider', () => {
  it('is charged its length once in the call, even when the object revision changes and the font is read again', () => {
    // The two programs differ only in a 1,000-byte table, plus its 16-byte table record, so the difference in charge is the difference in length, once.
    const short = program(0);
    const long = program(1000);
    const extra = long.length - short.length;
    expect(spent(long, false) - spent(short, false)).toBe(extra);
    expect(spent(long, true) - spent(short, true)).toBe(extra);
  });
});
