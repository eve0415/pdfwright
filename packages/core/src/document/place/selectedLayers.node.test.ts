import type { PlacePageOptions } from '../../index.ts';

import { expect, it } from 'vitest';

import { createDocument, loadDocument, pdfReference, placePage, pt, rect } from '../../index.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';
import { internalsOf } from '../documentInternals.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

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
  const placements = [placed({ optionalContent: { on: [pdfReference(20, 0)] } }), placed({ optionalContent: { on: [] } })];
  await collect();
  expect(placements.map(({ source, internals }) => [source.deref() === undefined, internals.deref() === undefined])).toStrictEqual([
    [true, true],
    [true, true],
  ]);
  // Drawing and saving the forms after the collection reads what the target kept of them.
  for (const { target, form } of placements) {
    target.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    });
    expect(() => target.save().toBytes()).not.toThrow();
  }
});
