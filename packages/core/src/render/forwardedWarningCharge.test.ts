import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// The processed bytes a render of the page charges.
const charged = (page: TestPage, objects: ReadonlyArray<TestObject> = []): number => {
  const document = loadDocument(textPdfBytes({ pages: [page], objects }));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: { kind: 'fit', width: 64, height: 64 } }));
  return budget.processedBytes.spent;
};

describe('the charge for reading a warning of the content interpreter', () => {
  it('charges each warning a render warning reports its detail length, and an unknown operator nothing', () => {
    // 40 operators three bytes apart, at offsets 0 to 117, so that the details `Tw at offset 0 of content stream 0` hold 34 to 36 code units: 40 × 33 and one for each digit of the offsets, 4 + 30 × 2 + 6 × 3, which is 1,402. `xy` raises an unknown-operator warning at the same offsets, which no render warning reports.
    expect([charged({ content: 'Tw '.repeat(40) }), charged({ content: 'xy '.repeat(40) })]).toStrictEqual([541 + 1402, 541]);
  });

  it('charges each missing resource its detail length', () => {
    // 20 draws six bytes apart, at offsets 3 to 117, with details of 73 to 75 code units (`Do at offset 3 of content stream 0: the XObject resource R is not defined`): 2 × 73 + 15 × 74 + 3 × 75, which is 1,481. `xx` takes the same operand and is unknown.
    expect([charged({ content: '/R Do '.repeat(20) }), charged({ content: '/R xx '.repeat(20) })]).toStrictEqual([541 + 1481, 541]);
  });

  it('charges an unreadable font its detail length, and not the widths warning no render warning reports', () => {
    const font = { number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Helvetica/Encoding/NoSuchEncoding>>' };
    expect(charged({ content: 'BT /F1 10 Tf (A) Tj ET', resources: '/Font<</F1 100 0 R>>' }, [font])).toBe(
      1838 + 'font 100.0: the Encoding name NoSuchEncoding is not a predefined encoding'.length,
    );
  });

  it('charges an unavailable Encoding CMap its detail length, and not the unavailable CID-to-Unicode map, which no render warning reports', () => {
    const font = {
      number: 100,
      body: '<</Type/Font/Subtype/Type0/BaseFont/Probe/Encoding/UniJIS-UCS2-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Probe/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 4>>>>]>>',
    };
    expect(charged({ content: 'BT /F1 10 Tf <0041> Tj ET', resources: '/Font<</F1 100 0 R>>' }, [font])).toBe(
      3988 + 'font 100.0: the predefined CMap UniJIS-UCS2-H is not available'.length,
    );
  });

  it('charges a form that draws itself its detail length', () => {
    const form = { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</G 100 0 R>>>>', '/G Do') };
    expect(charged({ content: '/G Do', resources: '/XObject<</G 100 0 R>>' }, [form])).toBe(
      3653 + 'Do at offset 3 of form 100.0: form 100.0 is already being drawn'.length,
    );
  });

  it('charges content that cannot be read further its detail length', () => {
    expect(charged({ content: '0 0 1 1 re f [1 2 >> f' })).toBe(579 + 'the content cannot be read further: unexpected end of dictionary'.length);
  });
});
