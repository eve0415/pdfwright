import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InterpretOptions } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { withOperation } from '../document/operation.ts';
import { FontCache } from '../font/fontCache.ts';
import { pdfArray, pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

// The bytes held at each paint, or with `peak` the most held since the paint before it, and after the interpretation, with a draw handler, without which the line style a renderer alone needs is not read; `onPaint` runs after each paint is noted, with the document and the number of paints so far.
const heldAtPaints = (
  page: { readonly content: string; readonly resources: string; readonly objects: ReadonlyArray<TestObject> },
  options: Pick<InterpretOptions, 'maxKeptGraphicsStates'> = {},
  onPaint?: (document: LoadedDocument, paints: number) => void,
  measure: 'current' | 'peak' = 'current',
): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  let peak = 0;
  const seen: Array<number> = [];
  withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...options,
      held: {
        reserve: bytes => {
          current += bytes;
          peak = Math.max(peak, current);
        },
        release: bytes => {
          current -= bytes;
        },
      },
      paint: () => {
        seen.push(measure === 'peak' ? peak : current);
        peak = current;
        onPaint?.(document, seen.length);
        return undefined;
      },
      draw: () => undefined,
    }),
  );
  return [...seen, current];
};

// A page drawing form F, object 110, whose content is `form`.
const page = (content: string, form: string) => ({
  content,
  resources: '/XObject<</F 110 0 R>>',
  objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', form) }],
});

// ExtGStates G0, G1 and so on, objects 10, 11 and so on, each naming the lengths array, object 5, so that each keeps a copy of it.
const states = (count: number, lengths: string, content: string) => ({
  content,
  resources: `/ExtGState<<${Array.from({ length: count }, (_, index) => `/G${String(index)} ${String(10 + index)} 0 R`).join('')}>>`,
  objects: [{ number: 5, body: `[${lengths}]` }, ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: '<</D[5 0 R 0]>>' }))],
});

// A page showing glyph a of Type 3 font T3, object 114, whose procedure, object 115, is `procedure`.
const glyph = (procedure: string) => ({
  content: 'BT /T3 10 Tf (a) Tj ET',
  resources: '/Font<</T3 114 0 R>>',
  objects: [
    {
      number: 114,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
    },
    { number: 115, body: streamBody('', procedure) },
  ],
});

// The most bytes a font cache made with a count holds while a page is interpreted through it, what it holds once the page is interpreted, and once its maker gives them back.
const heldByFonts = (page: { readonly content: string; readonly resources: string; readonly objects: ReadonlyArray<TestObject> }): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  let peak = 0;
  const fonts = new FontCache(parts, undefined, 'least-recently-used', 'all', {
    reserve: bytes => {
      current += bytes;
      peak = Math.max(peak, current);
    },
    release: bytes => {
      current -= bytes;
    },
  });
  withOperation([document], parts, () => interpretPage(parts, 0, { fonts, paint: () => undefined, draw: () => undefined }));
  const held = current;
  fonts.releaseHeld();
  return [peak, held, current];
};

// A page showing `string` in Type 0 font F, object 120, over the Identity-H CMap and CIDFont object 121, whose entries beside its type, names and CIDSystemInfo are `metrics`.
const composite = (content: string, metrics = '') => ({
  content,
  resources: '/Font<</F 120 0 R>>',
  objects: [
    { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[121 0 R]>>' },
    { number: 121, body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>${metrics}>>` },
  ],
});

// What the font cache holds for a page showing one code in font F, whose CIDFont holds `metrics`.
const lookupsOf = (metrics: string): ReadonlyArray<number> => heldByFonts(composite('BT /F 1 Tf <0041> Tj ET', metrics));

// What the font cache holds for a page selecting font F twice, whose CIDFont holds `metrics` and names descriptor 122, which does not parse, so that each Tf loads the font again after building its lookups, and the load fails.
const failingLookupsOf = (metrics: string): ReadonlyArray<number> =>
  heldByFonts({
    ...composite('BT /F 1 Tf <0041> Tj /F 1 Tf <0041> Tj ET', `${metrics}/FontDescriptor 122 0 R`),
    objects: [...composite('', `${metrics}/FontDescriptor 122 0 R`).objects, { number: 122, body: '<</Type/FontDescriptor' }],
  });

describe('what the interpretation holds', () => {
  it('holds the operands before a Do while its form runs, beside the form operator’s own', () => {
    expect([heldAtPaints(page('[[] []] /F Do', '0 0 1 1 re 7 f')), heldAtPaints(page('[[] []] [[] [] []] /F Do', '0 0 1 1 re 7 8 f'))]).toStrictEqual([
      [1249, 0],
      [2433, 0],
    ]);
  });

  it('holds the operands before a glyph procedure’s first operator while it reads how the procedure describes the glyph, before the glyph is painted', () => {
    expect([
      heldAtPaints(glyph('[[] []] 1000 0 d0 0 0 500 700 re f'), {}, undefined, 'peak'),
      heldAtPaints(glyph('[[] []] [[] [] []] 1000 0 d0 0 0 500 700 re f'), {}, undefined, 'peak'),
    ]).toStrictEqual([
      [1345, 1345, 0],
      [2433, 2433, 0],
    ]);
  });

  it('counts one copy of a shared dash array for each indirect ExtGState that selects it, until the interpretation ends', () => {
    // Each gs reads its ExtGState again, and selecting one again whose lengths agree copies nothing.
    expect([
      heldAtPaints(states(2, '1 2 3', '/G0 gs /G1 gs /G0 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }),
      heldAtPaints(states(3, '1 2 3 4.5 5 6', '/G0 gs /G1 gs /G2 gs /G1 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }),
    ]).toStrictEqual([
      [960, 0],
      [1728, 0],
    ]);
  });

  it('counts another copy when an ExtGState is selected again with a length that changed, and keeps the first counted', () => {
    // The edit after the first stroke changes the last length of object 5 and keeps its count, so the second selection of G0 copies the first two lengths and then the new one.
    const edited = heldAtPaints(states(1, '1 2 3', '/G0 gs 0 0 m 1 1 l S /G0 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }, (document, paints) => {
      if (paints === 1) {
        document.set(pdfReference(5, 0), pdfArray([pdfInteger(1), pdfInteger(2), pdfInteger(4)]));
      }
    });
    expect(edited).toStrictEqual([480, 960, 0]);
  });

  it('keeps the W and W2 lookups a composite font builds counted in its font cache until the cache gives them back, a range of CIDs as one entry', () => {
    // Each lookup is 1,024 bytes beside its entries, 144 for each entry of W and 192 for each of W2; a font without one of them builds an empty lookup.
    const counted = [1024 + 4 * 144 + 1024, 1024 + 7 * 144 + 1024, 1024 + 1024 + 2 * 192, 1024 + 1024 + 3 * 192];
    expect([
      lookupsOf('/W[1[500 600 700] 10 2000 800]'),
      lookupsOf('/W[1[500 600 700 800 900] 10 2000 800 3000 4000 900]'),
      lookupsOf('/W2[1[-1000 250 772] 10 20 -950 500 880]'),
      lookupsOf('/W2[1[-1000 250 772 -900 300 800] 10 20 -950 500 880]'),
    ]).toStrictEqual(counted.map(bytes => [bytes, bytes, 0]));
  });

  it('gives back the W and W2 lookups of a load that fails, at each read of the font', () => {
    expect([failingLookupsOf('/W[1[500]]'), failingLookupsOf('/W[1[500 600]]')]).toStrictEqual([
      [1024 + 144 + 1024, 0, 0],
      [1024 + 2 * 144 + 1024, 0, 0],
    ]);
  });
});
