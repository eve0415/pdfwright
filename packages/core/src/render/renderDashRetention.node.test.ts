import type { LoadOptions } from '../document/loadDocument.ts';
import type { RenderPageOptions } from './renderPage.ts';

import { expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { heldBytes } from '../testing/heldHeap.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const SENTINEL = 200;
const STATE = 100;
const MEBIBYTE = 1024 * 1024;

// Samples at the innermost image read while every stream still has its saved graphics states.
const heldWhileDrawing = (streams: number, depth: number, load: LoadOptions, render: RenderPageOptions) => {
  const saved = 'q /D gs '.repeat(depth);
  const restored = ' Q'.repeat(depth);
  const content = (child: string): string => saved + child + restored;
  const resources = `/ExtGState<</D ${String(STATE)} 0 R>>`;
  const dash = `<</D[[${'1 '.repeat(16_376)}2]0]>>`;
  const forms = Array.from({ length: streams - 1 }, (_, index) => {
    const number = index + 101;
    const last = index === streams - 2;
    const child = last ? SENTINEL : number + 1;
    return {
      number,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 16 16]/Resources<<${resources}/XObject<</Next ${String(child)} 0 R>>>>`, content('/Next Do')),
    };
  });
  let sampled: number | undefined;
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: content('/Next Do'), mediaBox: '0 0 16 16', resources: `${resources}/XObject<</Next 101 0 R>>` }],
      objects: [
        { number: STATE, body: dash },
        ...forms,
        { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'x') },
      ],
    }),
    {
      ...load,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL && sampled === undefined) {
          sampled = heldBytes();
        }
      },
    },
  );
  const before = heldBytes();
  const page = renderPage(document, 0, { ...render, size: { kind: 'fit', width: 16, height: 16 } });
  if (sampled === undefined) {
    throw new Error('the page did not draw its image');
  }
  expect(page.warnings).toStrictEqual([]);
  return sampled - before;
};

const cases: ReadonlyArray<{ readonly streams: number; readonly load: LoadOptions; readonly render: RenderPageOptions }> = [
  { streams: 17, load: {}, render: {} },
  {
    streams: 9,
    load: { maxDecodedBytes: 2 * MEBIBYTE, parsedObjectCacheBytes: MEBIBYTE, maxNesting: 8, maxObjectValues: 16_384, maxProcessedBytes: 64 * MEBIBYTE },
    render: { maxRenderBytes: 16 * MEBIBYTE, maxCoefficientBytes: 20 * MEBIBYTE, maxOperations: 65_536, maxContentBytes: 2 * MEBIBYTE, maxGlyphs: 32_768 },
  },
];

it.each(cases)('bounds memory growth from saving 64 states per stream in $streams streams that share a dash pattern', ({ streams, load, render }) => {
  // Warm the renderer and leave room for the saved states themselves and the runtime's bookkeeping.
  heldWhileDrawing(streams, 4, load, render);
  const shallow = heldWhileDrawing(streams, 4, load, render);
  const deep = heldWhileDrawing(streams, 64, load, render);
  expect(deep - shallow).toBeLessThan(4 * MEBIBYTE);
});
