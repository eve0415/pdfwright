import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';

const interpretPage = inOperationOf(interpretPageRaw);

const HELVETICA = { number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' };

describe('content interpretation of much content', () => {
  it('shows 100,000 glyphs in 1,000 text objects', () => {
    const line = 'A'.repeat(100);
    const blocks = Array.from({ length: 1000 }, (_, index) => `BT /F1 1 Tf 10 ${String(index % 800)} Td (${line}) Tj ET`).join('\n');
    const document = textPdf({ pages: [{ content: blocks, resources: '/Font<</F1 100 0 R>>' }], objects: [HELVETICA] });
    let glyphs = 0;
    interpretPage(document, 0, {
      text: event => {
        glyphs += event.shown.glyphs.length;
      },
    });
    expect(glyphs).toBe(100_000);
  });

  it('draws a form 10,000 times, counting its operations each time against maxOperations', () => {
    const document = textPdf({
      pages: [{ content: '/Fm1 Do\n'.repeat(10_000), resources: '/XObject<</Fm1 101 0 R>>' }],
      objects: [{ number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 g 0 0 1 1 re f') }],
    });
    expect(interpretPage(document, 0).operations).toBe(40_000);
    expect(() => interpretPage(document, 0, { maxOperations: 39_999 })).toThrow(ResourceLimitError);
    expect(() => interpretPage(document, 0, { maxOperations: 39_999 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });
});
