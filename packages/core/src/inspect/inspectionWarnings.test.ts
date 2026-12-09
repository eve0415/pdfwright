import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { listColorants } from './colorants/listColorants.ts';
import { listFonts } from './fonts/listFonts.ts';
import { walkPaints } from './paints/walkPaints.ts';
import { extractText } from './text/extractText.ts';

describe('inspection warning lists', () => {
  it('keeps the effects of an omitted warning in every inspection', () => {
    const bytes = textPdfBytes({ pages: [{ content: `${'EMC '.repeat(1024)}m EMC` }] });
    const text = extractText(loadDocument(bytes), 0);
    const walk = walkPaints(loadDocument(bytes), 0, () => undefined);
    const colorants = listColorants(loadDocument(bytes));
    const fonts = listFonts(loadDocument(bytes));
    const warnings = [
      ...Array.from({ length: 1024 }, (_, index) => ({
        code: 'marked-content-unbalanced',
        detail: `EMC at offset ${String(index * 4)} of content stream 0: no marked-content sequence is open in this stream`,
      })),
      { code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' },
    ];
    expect([text.complete, text.glyphs, text.warnings]).toStrictEqual([false, [], warnings]);
    expect(walk).toStrictEqual({ page: 0, complete: false, stopped: false, operations: 1026, paints: 0, warnings });
    expect(colorants).toStrictEqual([{ page: 0, colorants: [], complete: false, warnings }]);
    expect(fonts).toStrictEqual({ fonts: [], unreadable: [{ page: 0, reason: 'm at offset 4096 of content stream 0' }] });
  });

  it('counts repeated reports before deduplicating the kept colorant warnings on each page', () => {
    const resources = '/XObject<</Form 100 0 R>>';
    const bytes = textPdfBytes({
      pages: [
        { content: `${'/Form Do '.repeat(1024)}zz`, resources },
        { content: '/Form Do /Form Do', resources },
      ],
      objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', 'x') }],
    });
    const repeated = { code: 'unknown-operator', detail: 'x at offset 0 of form 100.0' };
    const summary = { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' };
    expect(listColorants(loadDocument(bytes))).toStrictEqual([
      { page: 0, colorants: [], complete: true, warnings: [repeated, summary] },
      { page: 1, colorants: [], complete: true, warnings: [repeated] },
    ]);
  });

  it('counts omitted box, paint walk and colour space warnings in the final entry', () => {
    const content = 'EMC '.repeat(1024);
    const text = extractText(loadDocument(textPdfBytes({ pages: [{ content, entries: '/CropBox (x)' }] })), 0);
    const walk = walkPaints(loadDocument(textPdfBytes({ pages: [{ content: `${content}${'0'.repeat(256)} g` }] })), 0, () => undefined);
    const [colorants] = listColorants(loadDocument(textPdfBytes({ pages: [{ content, resources: '/ColorSpace<</Broken[/Separation 0/DeviceRGB null]>>' }] })));
    const last = { code: 'marked-content-unbalanced', detail: 'EMC at offset 4092 of content stream 0: no marked-content sequence is open in this stream' };
    const summary = { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' };
    expect([text, walk, colorants].map(result => [result?.complete, result?.warnings.slice(-2)])).toStrictEqual([
      [false, [last, summary]],
      [false, [last, summary]],
      [false, [last, summary]],
    ]);
  });

  it('bounds the paint walk warnings even when content interpretation reports none for those operators', () => {
    const content = `EMC BX ${'x '.repeat(1025)}EX`;
    const walk = walkPaints(loadDocument(textPdfBytes({ pages: [{ content }] })), 0, () => undefined);
    expect(walk).toStrictEqual({
      page: 0,
      complete: false,
      stopped: false,
      operations: 1028,
      paints: 0,
      warnings: [
        { code: 'marked-content-unbalanced', detail: 'EMC at offset 0 of content stream 0: no marked-content sequence is open in this stream' },
        ...Array.from({ length: 1023 }, (_, index) => ({
          code: 'renderers-differ',
          detail: `x at offset ${String(7 + index * 2)} of content stream 0: an operator Annex A does not define`,
        })),
        { code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' },
      ],
    });
  });
});
