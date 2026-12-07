import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// The warning of image XObject /I`index`, object 200 + `index`.
const placeholder = (index: number): RenderWarning => ({
  kind: 'image-not-drawn',
  detail: `image /I${String(index)} (${String(200 + index)} 0 R) is not drawn: its JPXDecode filter is not decoded`,
});

describe('an annotation-not-drawn warning past a full list', () => {
  it('keeps the warning of an annotation with no appearance in place of the last renderer warning, behind 300 image warnings', () => {
    // The details of the last two are matched on the count and subtype they name.
    // Each of 300 image XObjects raises its own image-not-drawn warning as it is drawn; the 256 kept fill the list, and the annotation's warning, added last, takes the place of the 256th, so that 45 are dropped.
    const count = 300;
    const images = Array.from({ length: count }, (_, index): TestObject => ({
      number: 200 + index,
      // The interpreter never reads the data of an image, so this is not a JPEG 2000 codestream.
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'a'),
    }));
    const names = images.map(({ number }, index) => `/I${String(index)} ${String(number)} 0 R`).join('');
    const content = images.map((_, index) => `/I${String(index)} Do`).join(' ');
    const page = renderPage(
      loadDocument(
        textPdfBytes({
          pages: [{ content, resources: `/XObject<<${names}>>`, entries: '/CropBox[0 0 8 6]/Annots[100 0 R]' }],
          objects: [{ number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 2 2]/F 4>>' }, ...images],
        }),
      ),
      0,
      { size: PPI_72 },
    );
    const annotationDetail: unknown = expect.stringMatching(/^1 annotation \(Square\) /u);
    const truncatedDetail: unknown = expect.stringMatching(/^45 /u);
    expect(page.warnings).toStrictEqual([
      ...Array.from({ length: 255 }, (_, index) => placeholder(index)),
      { kind: 'annotation-not-drawn', detail: annotationDetail, reason: 'no-normal-appearance' },
      { kind: 'warnings-truncated', detail: truncatedDetail },
    ]);
  });
});
