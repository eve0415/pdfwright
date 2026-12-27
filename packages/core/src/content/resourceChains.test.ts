import type { TestObject } from '../testing/pdfBuilder.ts';
import type { PaintEvent } from './contentEvents.ts';
import type { InterpretOptions } from './interpretOptions.ts';
import type { LoadedDocument } from '@pdfwright/core';

import { createBudget, loadDocument } from '@pdfwright/core';
import { extractText, listColorants, listFonts } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';

const interpretPage = inOperationOf(interpretPageRaw);

// Large enough that the parsed-object cache drops none of the forms, so that a form drawn again reads the dictionaries it read the first time.
const CACHE_BYTES = 64 * 1024 * 1024;

// `count` forms X0, X1, … numbered from 1000, each with an empty Resources dictionary of its own, so that drawing one from the page extends the page's chain with a dictionary no other draw does. X0 runs `first`; the others paint nothing.
const fillers = (count: number, first = ''): ReadonlyArray<TestObject> =>
  Array.from({ length: count }, (_, index) => ({
    number: 1000 + index,
    body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', index === 0 ? first : ''),
  }));
const fillerNames = (count: number): string => Array.from({ length: count }, (_, index) => `/X${String(index)} ${String(1000 + index)} 0 R`).join('');
const fillerDraws = (count: number): string => Array.from({ length: count }, (_, index) => `/X${String(index)} Do`).join(' ');

const loaded = (bytes: Uint8Array): LoadedDocument => loadDocument(bytes, { parsedObjectCacheBytes: CACHE_BYTES });

// A page that draws X0 to X`count - 1`, X0 filling a square, and then X0 again. The page's own chain is not made by extending one, so each draw but the last makes the interpretation keep one chain more, `count` in all before X0 is drawn again.
const redrawnBytes = (count: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: `${fillerDraws(count)} /X0 Do`, resources: `/XObject<<${fillerNames(count)}>>` }],
    objects: fillers(count, '0 0 1 1 re f'),
  });

// A page that draws X0 to X4094, X0 filling a square, and then form G, whose Resources name form H, which fills a square: 4,095 chains of two dictionaries, G's chain the 4,096th and H's, of three dictionaries, the 4,097th.
const nestedBytes = (): Uint8Array =>
  textPdfBytes({
    pages: [{ content: `${fillerDraws(4095)} /G Do`, resources: `/XObject<<${fillerNames(4095)}/G 900 0 R>>` }],
    objects: [
      ...fillers(4095, '0 0 1 1 re f'),
      { number: 900, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<</H 901 0 R>>>>', '/H Do') },
      { number: 901, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '0 0 1 1 re f') },
    ],
  });

// A page that draws X0 to X4095, X0 filling a square, then form P, which fills a square, then form Q, which paints nothing, and then P again: P's chain is the 4,097th, kept in a memo emptied for it, and Q's the second kept after that.
const refilledBytes = (): Uint8Array =>
  textPdfBytes({
    pages: [{ content: `${fillerDraws(4096)} /P Do /Q Do /P Do`, resources: `/XObject<<${fillerNames(4096)}/P 900 0 R/Q 901 0 R>>` }],
    objects: [
      ...fillers(4096, '0 0 1 1 re f'),
      { number: 900, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '0 0 1 1 re f') },
      { number: 901, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '') },
    ],
  });

const internals = (bytes: Uint8Array): NonNullable<ReturnType<typeof internalsOf>> => {
  const document = internalsOf(loaded(bytes));
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  return document;
};

// The paints of the page `bytes`, freshly loaded, and the processed bytes interpreting it spends.
const interpreted = (bytes: Uint8Array, options: InterpretOptions = {}): { readonly paints: Array<PaintEvent>; readonly used: number } => {
  const document = internals(bytes);
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    const paints: Array<PaintEvent> = [];
    interpretPageRaw(document, 0, {
      ...options,
      paint: event => {
        paints.push(event);
      },
    });
    return { paints, used: currentMeter().used };
  });
};

const redrawnPaints = (count: number, options: InterpretOptions = {}): Array<PaintEvent> => interpreted(redrawnBytes(count), options).paints;

type Order = 'past' | 'kept';

const AXIAL = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 4 0]/Domain[0 4]/Function<</FunctionType 2/Domain[0 4]/C0[1 0 0]/C1[0 0 1]/N 1>>>>';
const SPOT = '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.4 0.7 0.1]/N 1>>]';
const unresourced = (content: string): string => streamBody('/Type/XObject/Subtype/Form/BBox[0 0 4 3]', content);

// A page that draws N1 and N2, forms without Resources of their own that each extend the page's chain with the page's resources, and 4,096 filler forms: N2 fills in a Separation colour, paints a shading without an object number under a clip and shows text, and the shading's warning names N2 from the dictionary before last of its chain.
// In `order` past, N1, the fillers and then N2 are drawn: N1's chain is the first kept and the last filler's the 4,097th, so N2 is given its chain anew. In `order` kept, N2 is drawn right after N1 and shares its chain. Both draw the same forms the same number of times, and only N1 and N2 paint, in the same order.
const anewPage = (order: Order): LoadedDocument =>
  loaded(
    textPdfBytes({
      pages: [
        {
          content: order === 'past' ? `/N1 Do ${fillerDraws(4096)} /N2 Do` : `/N1 Do /N2 Do ${fillerDraws(4096)}`,
          resources: `/XObject<</N1 100 0 R/N2 101 0 R${fillerNames(4096)}>>/Font<</F 102 0 R>>/Shading<</D ${AXIAL}>>/ColorSpace<</CS0 ${SPOT}>>`,
          mediaBox: '0 0 4 3',
        },
      ],
      objects: [
        { number: 100, body: unresourced('0 g 0 0 2 3 re f') },
        { number: 101, body: unresourced('/CS0 cs 0.3 scn 2 0 2 1.5 re f q 2 1.5 2 1.5 re W n /D sh Q BT /F 2 Tf 0 1 Td (ab) Tj ET') },
        { number: 102, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        ...fillers(4096),
      ],
    }),
  );

// N2's fill, its clip, its shading and its text.
const PAINTS_OF_N2 = 4;

// The resource chain of each paint of the page in `order`, N1's first.
const anewChains = (order: Order): Array<PaintEvent['resourceChain']> => {
  const document = internalsOf(anewPage(order));
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  const chains: Array<PaintEvent['resourceChain']> = [];
  interpretPage(document, 0, {
    paint: event => {
      chains.push(event.resourceChain);
    },
  });
  return chains;
};

// What `call` gives on a fresh copy of the page in `order`, and the processed bytes it spends.
const chargedOn = <T>(order: Order, call: (document: LoadedDocument) => T) => {
  const document = anewPage(order);
  const budget = createBudget([document]);
  let result: T | undefined;
  budget.run(() => {
    result = call(document);
  });
  return { result, spent: budget.processedBytes.spent };
};

const anewResults = (order: Order) => ({
  rendered: chargedOn(order, document => {
    const { width, height, rgba, warnings } = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    return { width, height, rgba: [...rgba], warnings };
  }),
  text: chargedOn(order, document => extractText(document, 0)),
  colorants: chargedOn(order, document => listColorants(document)),
  fonts: chargedOn(order, document => listFonts(document)),
});

describe('the resource chains a page interpretation keeps', () => {
  it('keeps 4,096 chains, so that a stream drawn again after 4,095 others shares its chain', () => {
    const [first, again] = redrawnPaints(4096);
    expect(again?.resourceChain).toBe(first?.resourceChain);
  });

  it('empties the chains it keeps in place of keeping a 4,097th, so that a stream drawn again after it is given a new chain of the same dictionaries', () => {
    const [first, again] = redrawnPaints(4097);
    expect(again?.resourceChain).not.toBe(first?.resourceChain);
    expect(again?.resourceChain.length).toBe(2);
    expect(again?.resourceChain[0]).toBe(first?.resourceChain[0]);
    expect(again?.resourceChain[1]).toBe(first?.resourceChain[1]);
  });

  it('counts the chains kept after emptying from none, so that a stream drawn again after one other shares the chain kept in the emptied memo', () => {
    const [, first, again] = interpreted(refilledBytes()).paints;
    expect(first?.resourceChain).toHaveLength(2);
    expect(again?.resourceChain).toBe(first?.resourceChain);
  });

  it('keeps every chain in all mode', () => {
    const [first, again] = redrawnPaints(4097, { resourceChains: 'all' });
    expect(again?.resourceChain).toBe(first?.resourceChain);
  });

  // In all mode, past 4,096 chains, each chain is charged 512 processed bytes and 16 for each of its dictionaries before it is built; bounded mode charges none, so the difference between the two on the same page is what all mode charges.
  describe.each(['every-draw', 'once-per-state'] as const)('in all mode, with forms %s', forms => {
    const charged = (bytes: Uint8Array): number => {
      const all = interpreted(bytes, { forms, resourceChains: 'all' });
      const bounded = interpreted(bytes, { forms, resourceChains: 'bounded' });
      expect(all.paints).toEqual(bounded.paints);
      return all.used - bounded.used;
    };

    it('charges nothing for 4,096 chains', () => {
      expect(charged(redrawnBytes(4096))).toBe(0);
    });

    it('charges a 4,097th chain of two dictionaries 544 processed bytes', () => {
      expect(charged(redrawnBytes(4097))).toBe(544);
    });

    it('charges a 4,097th and a 4,098th chain of two dictionaries 544 processed bytes each', () => {
      expect(charged(redrawnBytes(4098))).toBe(1088);
    });

    it('charges a 4,097th chain of three dictionaries 560 processed bytes', () => {
      expect(charged(nestedBytes())).toBe(560);
    });
  });

  describe('a chain given anew', () => {
    it('is given anew on the page that passes the bound', () => {
      const [n1, ...n2] = anewChains('past');
      expect(n2).toHaveLength(PAINTS_OF_N2);
      for (const chain of n2) {
        expect(chain).not.toBe(n1);
        expect(chain).toHaveLength(2);
        expect(chain[0]).toBe(n1?.[0]);
        expect(chain[1]).toBe(n1?.[1]);
      }
      const [keptN1, ...keptN2] = anewChains('kept');
      expect(keptN2).toHaveLength(PAINTS_OF_N2);
      for (const chain of keptN2) {
        expect(chain).toBe(keptN1);
      }
    });

    it('gives what sharing the kept chain gives in rendering, text extraction and listing colorants and fonts', () => {
      expect(anewResults('past')).toEqual(anewResults('kept'));
    });
  });
});
