import type { TestObject } from '@pdfwright/core/testing';

import { createBudget, loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

// Drawn at 72 pixels per inch, each point is one pixel.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A one-page PDF 40 by 30 points: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const pagePdf = (resources: string, content: string, objects: ReadonlyArray<TestObject>): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

interface Charged {
  readonly processed: number;
  readonly warnings: ReadonlyArray<{ readonly kind: string; readonly reason?: string }>;
}

// The processed bytes renderPage charges a budget for the first page of `bytes`, and the kind and reason of each warning it gives.
const charged = (bytes: Uint8Array<ArrayBuffer>): Charged => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const { warnings } = budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return { processed: budget.processedBytes.spent, warnings: warnings.map(({ kind, reason }) => (reason === undefined ? { kind } : { kind, reason })) };
};

// A page that draws image 20 one hundred times, through form 31, which draws form 30 ten times, which draws the image ten times through `matrix`, so that each draw of the image is in another form's content than the page's.
const hundredDraws = (matrix: string, objects: ReadonlyArray<TestObject>): Uint8Array<ArrayBuffer> =>
  pagePdf('/XObject<</G 31 0 R>>', '/G Do\n'.repeat(10), [
    ...objects,
    {
      number: 30,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[-2000 -2000 2000 2000]/Resources<</XObject<</I 20 0 R>>>>', `q ${matrix} cm /I Do Q\n`.repeat(10)),
    },
    { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[-2000 -2000 2000 2000]/Resources<</XObject<</F 30 0 R>>>>', '/F Do\n'.repeat(10)) },
  ]);

// Image 20, one DeviceGray sample of 8 bits behind FlateDecode, whose Filter, object 21, is an array of `count` FlateDecode filters and whose DecodeParms, object 22, an array of `count` empty dictionaries.
const longChain = (count: number): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter 21 0 R/DecodeParms 22 0 R', 'x'),
  },
  { number: 21, body: `[${'/Fl'.repeat(count)}]` },
  { number: 22, body: `[${'<<>>'.repeat(count)}]` },
];

// Image 20, one DeviceGray sample of 8 bits behind ASCIIHexDecode, with `entries` beside its others.
const hexImage = (entries: string): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode${entries}`, '80>'),
  },
];

// Image 20, one DeviceGray sample of 8 bits with no filter, with `entries` beside its others.
const plainImage = (entries: string): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${entries}`, latin1Text(Uint8Array.of(0x80))),
  },
];

const nulls = (count: number): string => `[${'null '.repeat(count)}]`;

describe('reading an image dictionary', () => {
  it('reads nothing of an image drawn wholly off the page, however long its arrays, through however many forms', () => {
    // Each draw moves the image 1,000 points left of and below the page, so that it covers no pixel and nothing of its dictionary is read: objects 21 and 22 are never parsed, and a chain of 20,000 filters charges what a chain of one does.
    const long = charged(hundredDraws('1 0 0 1 -1000 -1000', longChain(20_000)));
    const short = charged(hundredDraws('1 0 0 1 -1000 -1000', longChain(1)));
    expect(long).toStrictEqual(short);
    expect(long.warnings).toStrictEqual([]);
  });

  it('draws nothing and warns of nothing for an inline image whose corners lie about 10^16 pixels right of the page', () => {
    // Its unit square is scaled by 10^7 and moved 10^16 points right, so that its box's bounds are past 2^53, which no band can hold.
    const page = charged(
      pagePdf('', 'q 100000000 0 0 100000000 0 0 cm 1 0 0 1 100000000 0 cm 0.1 0 0 0.1 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \u0080 EI Q', []),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads the dictionary of an image drawn a hundred times once in a call, charging each DecodeParms item 16 bytes', () => {
    // The two images differ only in the key of an array of 33 nulls: DecodeParms, read and charged 33 × 16 = 528 bytes, against DecodeParmX, which nothing reads; the objects parse alike, the null for the ASCIIHexDecode filter and the 32 surplus items are taken as no parameters, and both draw alike.
    const read = charged(hundredDraws('4 0 0 4 2 2', hexImage(`/DecodeParms${nulls(33)}`)));
    const unread = charged(hundredDraws('4 0 0 4 2 2', hexImage(`/DecodeParmX${nulls(33)}`)));
    expect({ more: read.processed - unread.processed, warnings: [read.warnings, unread.warnings] }).toStrictEqual({ more: 528, warnings: [[], []] });
  });

  it('refuses a chain of 20,000 filters with the placeholder before reading one of them', () => {
    // Drawn on the page, the image is refused as soon as object 21 is found to hold more than 33 items: the 20,000-item arrays are parsed once, each item charged 128 bytes as a value and as many as its bytes scan, /Fl 3 and <<>> 4, and none of their items is read. Against arrays of 34 items, also refused: (20,000 − 34) × (131 + 132) = 5,251,058.
    const long = charged(hundredDraws('4 0 0 4 2 2', longChain(20_000)));
    const short = charged(hundredDraws('4 0 0 4 2 2', longChain(34)));
    expect({ more: long.processed - short.processed, warnings: [long.warnings, short.warnings] }).toStrictEqual({
      more: 5_251_058,
      warnings: [[{ kind: 'image-over-limit', reason: 'render-filter-stages' }], [{ kind: 'image-over-limit', reason: 'render-filter-stages' }]],
    });
  });
});

// A page that draws image 20 once over 4 by 4 points, image 21 being its soft mask where it names one.
const drawnOnce = (objects: ReadonlyArray<TestObject>): Charged => charged(pagePdf('/XObject<</I 20 0 R>>', 'q 4 0 0 4 2 2 cm /I Do Q', objects));

// Image 20 with the entries `entries`, and its soft mask, image 21 of one DeviceGray sample, with the entries `maskEntries`.
const softMasked = (entries: string, maskEntries: string): ReadonlyArray<TestObject> => [
  ...hexImage(`/SMask 21 0 R${entries}`),
  {
    number: 21,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${maskEntries}`, latin1Text(Uint8Array.of(255))),
  },
];

const zeros = (count: number): string => `[${'0 '.repeat(count)}]`;

describe('the arrays of an image dictionary', () => {
  // Each case puts an array in the entry it names, against the same array under a key nothing reads, which parses alike.
  it.each([
    ['DecodeParms of 33 items', hexImage(`/DecodeParms${nulls(33)}`), hexImage(`/DecodeParmX${nulls(33)}`), 33, []],
    ['Decode of 64 numbers', hexImage(`/Decode${zeros(64)}`), hexImage(`/DecodX${zeros(64)}`), 64, [{ kind: 'image-damaged' }]],
    ['colour key Mask of 64 numbers', hexImage(`/Mask${zeros(64)}`), hexImage(`/MasX${zeros(64)}`), 64, [{ kind: 'image-damaged' }]],
    ["soft mask's Decode of 64 numbers", softMasked('', `/Decode${zeros(64)}`), softMasked('', `/DecodX${zeros(64)}`), 64, [{ kind: 'image-damaged' }]],
    ["soft mask's Matte of 32 numbers", softMasked('', `/Matte${zeros(32)}`), softMasked('', `/MattX${zeros(32)}`), 32, [{ kind: 'image-damaged' }]],
  ] as const)('reads a %s, charging 16 bytes an item before reading them', (_, read, unread, more, warnings) => {
    // A Decode, colour key or Matte of the wrong length for one component is ignored with a warning.
    const reading = drawnOnce(read);
    const baseline = drawnOnce(unread);
    expect({ more: reading.processed - baseline.processed, warnings: reading.warnings }).toStrictEqual({ more: more * 16, warnings });
  });

  it('reads a Filter of 33 items, judging its first filter that is not decoded', () => {
    expect(drawnOnce(plainImage(`/Filter[${'/JPXDecode'.repeat(33)}]`)).warnings).toStrictEqual([{ kind: 'image-not-drawn' }]);
  });

  it.each([
    ['DecodeParms of 34 items', hexImage(`/DecodeParms${nulls(34)}`), { kind: 'image-over-limit', reason: 'render-filter-stages' }],
    ['Filter of 34 items', plainImage(`/Filter[${'/JPXDecode'.repeat(34)}]`), { kind: 'image-over-limit', reason: 'render-filter-stages' }],
    ['Decode of 65 numbers', hexImage(`/Decode${zeros(65)}`), { kind: 'image-damaged', reason: 'image-invalid' }],
    ['colour key Mask of 65 numbers', hexImage(`/Mask${zeros(65)}`), { kind: 'image-damaged', reason: 'image-invalid' }],
    ["soft mask's Decode of 65 numbers", softMasked('', `/Decode${zeros(65)}`), { kind: 'image-damaged', reason: 'image-invalid' }],
    ["soft mask's Matte of 33 numbers", softMasked('', `/Matte${zeros(33)}`), { kind: 'image-damaged', reason: 'image-invalid' }],
  ] as const)('refuses a %s with the placeholder and one warning', (_, objects, warning) => {
    expect(drawnOnce(objects).warnings).toStrictEqual([warning]);
  });
});
