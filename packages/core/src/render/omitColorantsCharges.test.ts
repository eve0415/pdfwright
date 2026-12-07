import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Charged {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
  readonly image: number;
}

// What renderPage draws, warns of and charges a budget for the first page of `bytes`, loaded afresh so that no object is parsed beforehand.
const charged = (bytes: Uint8Array, options: RenderPageOptions = {}): Charged => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, { size: PPI_72, ...options }));
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent, image: budget.imageBytes.spent };
};

// The reason of the ResourceLimitError a call throws, or 'none' when it returns.
const refusal = (call: () => void): string => {
  try {
    call();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return 'none';
};

const SPOT = '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const OTHER = '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]';

describe('an image left out', () => {
  // An image of 128 by 128 samples in Spot, 16,384 bytes of data, over the whole 4 by 4 point page.
  const DATA_BYTES = 16_384;
  const bytes = textPdfBytes({
    pages: [{ content: 'q 4 0 0 4 0 0 cm /Im Do Q', resources: '/XObject<</Im 101 0 R>>', entries: '/CropBox[0 0 4 4]' }],
    objects: [
      { number: 100, body: SPOT },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 128/Height 128/ColorSpace 100 0 R/BitsPerComponent 8', 'ÿ'.repeat(DATA_BYTES)) },
    ],
  });

  it('is not read or charged: the page draws at a processed-byte cap the same image drawn would pass', () => {
    const named = charged(bytes, { omitColorants: ['Spot'] });
    const drawn = charged(bytes, { omitColorants: ['Other'] });
    expect([named.image, named.processed < DATA_BYTES, drawn.processed - named.processed >= DATA_BYTES]).toStrictEqual([0, true, true]);
    expect(named.rgba).toStrictEqual(Array.from({ length: 64 }, () => 255));
    const cap = named.processed;
    expect(refusal(() => renderPage(loadDocument(bytes), 0, { size: PPI_72, omitColorants: ['Spot'], maxProcessedBytes: cap }))).toBe('none');
    expect(refusal(() => renderPage(loadDocument(bytes), 0, { size: PPI_72, omitColorants: ['Spot'], maxProcessedBytes: cap - 1 }))).toBe(
      'max-processed-bytes',
    );
    expect(refusal(() => renderPage(loadDocument(bytes), 0, { size: PPI_72, omitColorants: ['Other'], maxProcessedBytes: cap }))).toBe('max-processed-bytes');
  });
});

describe('names the page does not use', () => {
  // A page that paints in Separation, DeviceN, Indexed and Pattern spaces, an image and a shading in Separation spaces, text in a Type 3 font and a form, each paint resolved where it is drawn.
  const objects: ReadonlyArray<TestObject> = [
    { number: 100, body: SPOT },
    { number: 101, body: OTHER },
    { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace 100 0 R/BitsPerComponent 8', '\u0080ÿ') },
    { number: 103, body: '<</ShadingType 2/ColorSpace 101 0 R/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[1]/N 1>>/Extend[true true]>>' },
    {
      number: 104,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 10 6]/Group<</S/Transparency>>/Resources<</ColorSpace<</S 100 0 R>>>>',
        '/S cs 0.7 scn 0 5 10 1 re f',
      ),
    },
    {
      number: 105,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 100 100]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a 106 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[100]>>',
    },
    { number: 106, body: streamBody('', '100 0 0 0 100 100 d1 0 0 100 100 re f') },
    { number: 108, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 1 exch sub exch 1 exch sub exch dup }') },
    { number: 107, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f') },
  ];
  const resources = [
    '/ColorSpace<</S 100 0 R/O 101 0 R/N[/DeviceN[/Spot/Other]/DeviceRGB 108 0 R]/X[/Indexed 101 0 R 1<40c0>]/U[/Pattern 100 0 R]>>',
    '/XObject<</Im 102 0 R/Fm 104 0 R>>/Shading<</Sh 103 0 R>>/Font<</T3 105 0 R>>/Pattern<</T 107 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
  ].join('');
  const content = [
    '/S cs 0.5 scn 0 0 2 2 re f /O CS 1 SCN 0 0 2 2 re S',
    '/X cs 1 sc 2 0 2 2 re f',
    '/N cs 0.3 0.6 scn 2 3 2 1 re f',
    'q 2 0 0 2 4 0 cm /Im Do Q',
    'q 6 0 2 2 re W n /Sh sh Q',
    '/U cs 1 /T scn 8 0 2 2 re f',
    'BT /T3 1 Tf /O cs 1 scn 0 3 Td (a) Tj ET',
    '/Half gs /Fm Do',
  ].join(' ');
  const bytes = textPdfBytes({ pages: [{ content, resources, entries: '/CropBox[0 0 10 6]' }], objects });

  it.each<[string, ReadonlyArray<ColorantName>]>([
    ['an empty list', []],
    ['names of no colorant on the page', ['Absent', 'spot', 'Othe']],
    ['bytes of no colorant on the page', [Uint8Array.of(0x53, 0x70, 0x6f), new Uint8Array(0)]],
  ])('draws, warns of and charges the page with %s as without the option', (_name, names) => {
    const unset = charged(bytes);
    expect(unset.warnings.map(warning => warning.kind)).toStrictEqual(['shading-approximated', 'pattern-approximated']);
    expect(charged(bytes, { omitColorants: names })).toStrictEqual(unset);
  });
});
