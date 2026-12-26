import type { PlacePageOptions } from '../index.ts';

import { expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { createDocument, loadDocument, pdfReference, placePage } from '../index.ts';
import { collect } from '../testing/heldHeap.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

// A page that fills in group A and in group B and draws a form in A that fills in B, placed into a created document; only the target, the form and weak references to the source and its internals leave this function.
const placed = (options: PlacePageOptions) => {
  const source = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R 21 0 R]>>>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Properties<</A 20 0 R/B 21 0 R>>/XObject<</Fm 30 0 R>>>>>>' },
          { number: 4, body: streamBody('', '/OC /A BDC 0 0 10 10 re f /Fm Do EMC /OC /B BDC 20 0 10 10 re f EMC') },
          { number: 20, body: '<</Type/OCG/Name(A)>>' },
          { number: 21, body: '<</Type/OCG/Name(B)>>' },
          {
            number: 30,
            body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</Properties<</B 21 0 R>>>>', '/OC /B BDC 40 0 10 10 re f EMC'),
          },
        ],
      },
    ]).bytes,
  );
  const target = createDocument();
  const form = placePage(target, source, 0, options);
  const internals = internalsOf(source);
  if (internals === undefined) {
    throw new Error('a loaded document has internals');
  }
  return { target, form, source: new WeakRef(source), internals: new WeakRef(internals) };
};

it('lets the source be collected while the target keeps a form placed under a selection', async () => {
  // The placements, each with its target and the form the target keeps, are held until the assertion reads them.
  const placements = [placed({ optionalContent: { on: [pdfReference(20, 0)] } }), placed({ optionalContent: { on: [] } })];
  await collect();
  expect(placements.map(({ source, internals }) => [source.deref() === undefined, internals.deref() === undefined])).toStrictEqual([
    [true, true],
    [true, true],
  ]);
});
