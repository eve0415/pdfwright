import { describe, expect, it } from 'vitest';

import { createDocument, loadDocument, pdfReference, pt, rect } from '../../index.ts';
import { renderPage } from '../../render/renderPage.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';

import { placeLayer } from './whitePlateExample.ts';

// A page that fills red in Art, blue in White, which the default configuration turns off, and grey outside any layer.
const layered = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[11 0 R]>>>>>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Properties<</A 10 0 R/W 11 0 R>>>>/Contents 4 0 R>>' },
      { number: 4, body: streamBody('', '/OC /A BDC 1 0 0 rg 10 10 30 30 re f EMC /OC /W BDC 0 0 1 rg 50 10 30 30 re f EMC 0.5 g 10 60 30 30 re f') },
      { number: 10, body: '<</Type/OCG/Name(Art)>>' },
      { number: 11, body: '<</Type/OCG/Name(White)>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]).bytes;

const SIZE = { kind: 'fit', width: 100, height: 100 } as const;

describe('placeLayer', () => {
  it('draws only the named layer, without the content outside any layer', () => {
    const target = createDocument();
    const form = placeLayer(target, layered, 'White');
    target.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    });
    const placed = renderPage(loadDocument(target.save().chunks), 0, { size: SIZE }).rgba;
    // The source drawn with White on and the grey square covered, as the expected plate.
    const expected = renderPage(
      loadDocument(
        buildPdf([
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R>>' },
              { number: 4, body: streamBody('', '0 0 1 rg 50 10 30 30 re f') },
            ],
            trailer: '/Root 1 0 R',
          },
        ]).bytes,
      ),
      0,
      { size: SIZE },
    ).rgba;
    expect([[...placed].every((value, index) => value === expected[index]), form.placement.optionalContent.kept]).toStrictEqual([true, [pdfReference(11, 0)]]);
  });
});
