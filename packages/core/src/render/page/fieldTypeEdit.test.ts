import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName, pdfString } from '../../object/pdfObject.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// renderPage's default keptStateScaleBytes.
const DEFAULT_KEPT_STATE_SCALE_BYTES = 33_554_432;

const widget = (number: number, parent = 50) => ({ number, body: `<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]/F 36/Parent ${String(parent)} 0 R>>` });

// Widgets 100 and 102, NoView and Print with no appearance, share parent field 50 of FT /Tx, or 100 has parent 51 of its own; a Square, 101, drawn between them, shows text in a font with no program, so that fontProvider is asked for one, and it sets object 50 to a field of FT /Sig when `edits`. Gives the annotation-not-drawn details.
const run = (keptStateScaleBytes: number, edits: boolean, firstParent = 50): Array<string> => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '', resources: '', entries: '/CropBox[0 0 20 20]/Annots[100 0 R 101 0 R 102 0 R]' }],
      objects: [
        { number: 50, body: '<</FT/Tx/T(p)/Kids[100 0 R 102 0 R]>>' },
        widget(100, firstParent),
        { number: 51, body: '<</FT/Tx/T(q)/Kids[100 0 R]>>' },
        { number: 101, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 10 10]/AP<</N 103 0 R>>>>' },
        widget(102),
        { number: 103, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font<</F2 20 0 R>>>>', 'BT /F2 10 Tf 1 1 Td (A) Tj ET') },
        { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
      ],
    }),
  );
  const drawn = renderPage(document, 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
    annotations: 'printable',
    keptStateScaleBytes,
    fontProvider: () => {
      if (edits) {
        const entries = new PdfDictionaryEntries([
          [pdfName('FT').bytes, pdfName('Sig')],
          [pdfName('T').bytes, pdfString(Uint8Array.of(0x70))],
        ]);
        document.set({ kind: 'reference', objectNumber: 50, generation: 0 }, pdfDictionary(entries));
      }
      return undefined;
    },
  });
  return drawn.warnings.filter(({ kind }) => kind === 'annotation-not-drawn').map(({ detail }) => detail);
};

// A Square, 101, whose text in a font with no program asks fontProvider for one, then `widgets` NoView widgets with no appearance sharing parent field 50, of FT /Tx; with `edits`, fontProvider sets object 60, which nothing reads. Gives the processed bytes the render charges.
const charged = (widgets: number, edits: boolean): number => {
  const numbers = Array.from({ length: widgets }, (_, index) => 200 + index);
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '', resources: '', entries: `/CropBox[0 0 20 20]/Annots[101 0 R ${numbers.map(number => `${String(number)} 0 R`).join(' ')}]` }],
      objects: [
        { number: 50, body: `<</FT/Tx/T(p)/Kids[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]>>` },
        { number: 60, body: '<<>>' },
        { number: 101, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 10 10]/AP<</N 103 0 R>>>>' },
        { number: 103, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font<</F2 20 0 R>>>>', 'BT /F2 10 Tf 1 1 Td (A) Tj ET') },
        { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
        ...numbers.map(number => widget(number)),
      ],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() =>
    renderPage(document, 0, {
      size: { kind: 'resolution', pixelsPerInch: 72 },
      annotations: 'printable',
      fontProvider: () => {
        if (edits) {
          document.set(
            { kind: 'reference', objectNumber: 60, generation: 0 },
            pdfDictionary(new PdfDictionaryEntries([[pdfName('T').bytes, pdfString(Uint8Array.of(0x70))]])),
          );
        }
        return undefined;
      },
    }),
  );
  return budget.processedBytes.spent;
};

describe('the field types kept for parent fields', () => {
  it('reads a parent field again after a fontProvider edits the document, as when it was not kept', () => {
    expect([
      run(DEFAULT_KEPT_STATE_SCALE_BYTES, false),
      run(DEFAULT_KEPT_STATE_SCALE_BYTES, true),
      run(DEFAULT_KEPT_STATE_SCALE_BYTES, true, 51),
      run(4000, true),
    ]).toStrictEqual([
      ['2 annotations (Widget) have no normal appearance that can be drawn, and are not drawn'],
      ['1 annotation (Widget) has no normal appearance that can be drawn, and is not drawn'],
      ['1 annotation (Widget) has no normal appearance that can be drawn, and is not drawn'],
      ['1 annotation (Widget) has no normal appearance that can be drawn, and is not drawn'],
    ]);
  });

  // The widgets after the first find the parent read once after the edit, so that 3 more widgets charge what they charge with no edit.
  it('reads a shared parent field once after an edit, as without one', () => {
    expect(charged(5, true) - charged(2, true)).toBe(charged(5, false) - charged(2, false));
  });
});
