import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A TrueType program whose glyph for A is a rectangle of 4 points, with a table of `padding` zeros no reader looks at.
const program = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Refresh',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
    characters: [[0x41, 1]],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// An embedded TrueType font, object 10, with its descriptor 11 and the program as FontFile2 in stream 12, and a font, object 20, with no program, for which fontProvider is asked.
const objects = (data: Uint8Array): ReadonlyArray<TestObject> => [
  {
    number: 10,
    body: '<</Type/Font/Subtype/TrueType/BaseFont/Refresh/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>',
  },
  { number: 11, body: '<</Type/FontDescriptor/FontName/Refresh/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
  { number: 12, body: streamBody('', latin1Text(data)) },
  { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
];

// A in the embedded font, A in the font fontProvider is asked for, then A in the embedded font twice.
const page = (data: Uint8Array): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [
        {
          content: '0 0 1 rg BT 1 1 Td /F1 10 Tf (A) Tj /F2 10 Tf (A) Tj /F1 10 Tf (A) Tj (A) Tj ET',
          resources: '/Font<</F1 10 0 R/F2 20 0 R>>',
          entries: '/CropBox[0 0 22 12]',
        },
      ],
      objects: objects(data),
    }),
  );

// The processed bytes renderPage charges for the page, whose provider sets font 20 to itself when `edits` is set, which changes the document's object revision after the first two strings are shown.
const spent = (data: Uint8Array, edits: boolean): number => {
  const document = page(data);
  const budget = createBudget([document]);
  let asked = 0;
  budget.run(() => {
    const drawn = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        asked++;
        if (edits) {
          const font = { kind: 'reference', objectNumber: 20, generation: 0 } as const;
          document.set(font, document.get(font));
        }
        return undefined;
      },
    });
    expect(drawn.warnings.map(({ kind }) => kind)).toStrictEqual(['font-not-drawn']);
  });
  expect(asked).toBe(1);
  return budget.processedBytes.spent;
};

describe('a font read before the object revision changed', () => {
  it('has its program and glyph outline read again, charged again, once the revision has changed, and not for a later string shown under the same revision', () => {
    const data = program(0);
    // Without the edit the embedded font's program and its glyph's 4 points are read once for its three strings. With it, the first string after the change reads both again, and the second string takes them from what that read kept.
    expect(spent(data, false)).toBe(8899);
    expect(spent(data, true)).toBe(9868);
    // The program's 1,000 padding bytes and 16-byte table record are charged once more with the edit, as the data is read once more.
    const long = program(1000);
    expect(spent(long, true) - spent(data, true)).toBe(spent(long, false) - spent(data, false) + (long.length - data.length));
  });
});
