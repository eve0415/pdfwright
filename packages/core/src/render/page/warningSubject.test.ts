import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderWarning } from '../renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// An inline image, whose warning names the content stream that holds it, since it has no identity of its own.
const INLINE_IMAGE = 'BI /W 1 /H 1 /BPC 8 /CS /G /F /JPXDecode ID a EI';

const warningsOf = (content: string, resources: string, objects: ReadonlyArray<TestObject>, entries = ''): ReadonlyArray<RenderWarning> =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, resources, entries: `/CropBox[0 0 8 6]${entries}` }], objects })), 0, { size: PPI_72 }).warnings;

const inlineImages = (stream: string): RenderWarning => ({
  kind: 'image-not-drawn',
  detail: `an inline image in ${stream} is not drawn: its JPXDecode filter is not decoded`,
});

// A form that draws an inline image.
const form = (number: number): TestObject => ({ number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 8 6]', INLINE_IMAGE) });
// A Type 3 font whose glyph a is drawn by the procedure `glyphProcedure`.
const font = (number: number, glyphProcedure: number): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a ${String(glyphProcedure)} 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>`,
});
// A glyph procedure that draws an inline image over the glyph.
const procedure = (number: number): TestObject => ({ number, body: streamBody('', `1000 0 d0 1000 0 0 1000 0 0 cm ${INLINE_IMAGE}`) });
// A printable Square annotation at x `left` whose normal appearance is `normal`.
const annotation = (number: number, left: number, normal: number): TestObject => ({
  number,
  body: `<</Type/Annot/Subtype/Square/Rect[${String(left)} 0 ${String(left + 2)} 2]/F 4/AP<</N ${String(normal)} 0 R>>>>`,
});
// An appearance stream that draws an inline image.
const appearance = (number: number): TestObject => ({ number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', INLINE_IMAGE) });
// A 1 by 1 grey image XObject.
const image: TestObject = {
  number: 100,
  body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'a'),
};

describe('the content stream a warning names', () => {
  it('names the inline images of each form apart, by each form name and reference', () => {
    expect(warningsOf('/Fm1 Do 1 0 0 1 3 0 cm /Fm2 Do', '/XObject<</Fm1 100 0 R/Fm2 101 0 R>>', [form(100), form(101)])).toStrictEqual([
      inlineImages('form /Fm1 (100 0 R)'),
      inlineImages('form /Fm2 (101 0 R)'),
    ]);
  });

  it('names the inline images of the glyph procedures of each Type 3 font apart, by each font name and reference', () => {
    expect(
      warningsOf('BT /T1 1 Tf (a) Tj /T2 1 Tf 3 0 Td (a) Tj ET', '/Font<</T1 100 0 R/T2 101 0 R>>', [
        font(100, 102),
        font(101, 103),
        procedure(102),
        procedure(103),
      ]),
    ).toStrictEqual([inlineImages('the glyph procedures of font /T1 (100 0 R)'), inlineImages('the glyph procedures of font /T2 (101 0 R)')]);
  });

  it('names the inline images of the appearance of each annotation apart, by its index', () => {
    expect(warningsOf('', '', [annotation(100, 0, 102), annotation(101, 4, 103), appearance(102), appearance(103)], '/Annots[100 0 R 101 0 R]')).toStrictEqual([
      inlineImages('the appearance of annotation 0'),
      inlineImages('the appearance of annotation 1'),
    ]);
  });
});

describe('the resource name a warning names an object by', () => {
  it('names an image listed under two names by the first name its XObject dictionary lists, whichever name drew it', () => {
    expect(warningsOf('/Im2 Do', '/XObject<</Im1 100 0 R/Im2 100 0 R>>', [image])).toStrictEqual([
      { kind: 'image-not-drawn', detail: 'image /Im1 (100 0 R) is not drawn: its JPXDecode filter is not decoded' },
    ]);
  });
});
