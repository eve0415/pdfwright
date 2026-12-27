import type { AnnotationSelection } from '../content/interpretOptions.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { listColorants } from './colorants/listColorants.ts';
import { listFonts } from './fonts/listFonts.ts';
import { listOptionalContent } from './optionalContent/listOptionalContent.ts';
import { walkPaints } from './paints/walkPaints.ts';
import { extractText } from './text/extractText.ts';

const FONT = { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' };

describe('maxGlyphs', () => {
  // Three glyphs on the page itself, and two in each of two draws of a form.
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: 'BT /F1 10 Tf (abc) Tj ET /Fm Do /Fm Do', resources: '/Font<</F1 101 0 R>>/XObject<</Fm 102 0 R>>' }],
      objects: [
        FONT,
        { number: 102, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Resources<</Font<</F1 101 0 R>>>>', 'BT /F1 10 Tf (de) Tj ET') },
      ],
    }),
  );

  it.each<readonly [string, (document: LoadedDocument, maxGlyphs: number) => object]>([
    ['extractText', (loaded, maxGlyphs) => extractText(loaded, 0, { maxGlyphs })],
    ['walkPaints', (loaded, maxGlyphs) => walkPaints(loaded, 0, () => undefined, { maxGlyphs })],
    ['listColorants', (loaded, maxGlyphs) => listColorants(loaded, { maxGlyphs })],
    ['listFonts', (loaded, maxGlyphs) => listFonts(loaded, { maxGlyphs })],
    ['listOptionalContent', (loaded, maxGlyphs) => listOptionalContent(loaded, { maxGlyphs })],
  ])('bounds the glyphs %s reads of a page, a form’s at each draw', (_name, read) => {
    expect(() => read(document, 7)).not.toThrow();
    expect(() => read(document, 6)).toThrow(ResourceLimitError);
    expect(() => read(document, 6)).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('does not bound listFonts of the resources alone, which reads no content', () => {
    expect(listFonts(document, { maxGlyphs: 0, shownOn: false }).fonts).toHaveLength(1);
  });
});

describe('annotations', () => {
  // ISO 32000-1:2008, 12.5.3, Table 165: 0 shows on screen and does not print, 36 prints and NoView keeps it off screen, 6 is Hidden, 4 does both. Each is one pixel of a 4 by 1 page.
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '', entries: '/CropBox[0 0 4 1]/Annots[120 0 R 121 0 R 122 0 R 123 0 R]' }],
      objects: [0, 36, 6, 4].flatMap((flags, index) => [
        {
          number: 120 + index,
          body: `<</Type/Annot/Subtype/Square/Rect[${String(index)} 0 ${String(index + 1)} 1]/F ${String(flags)}/AP<</N ${String(130 + index)} 0 R>>>>`,
        },
        { number: 130 + index, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 1 re f') },
      ]),
    }),
  );
  const rendered = (annotations: AnnotationSelection): Array<number> => {
    const { rgba } = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, annotations });
    return [0, 1, 2, 3].filter(column => rgba[column * 4] === 0);
  };
  const walked = (annotations: AnnotationSelection): Array<number> => {
    const seen: Array<number> = [];
    walkPaints(
      document,
      0,
      paint => {
        const [source] = paint.sources;
        seen.push(source?.kind === 'annotation' ? source.index : -1);
        return undefined;
      },
      { annotations },
    );
    return seen;
  };

  it.each([
    ['none', []],
    ['view', [0, 3]],
    ['printable', [1, 3]],
    ['all', [0, 1, 2, 3]],
  ] as const)('renderPage draws and walkPaints walks the same annotations under %s', (selection, expected) => {
    expect([rendered(selection), walked(selection)]).toStrictEqual([[...expected], [...expected]]);
  });
});
