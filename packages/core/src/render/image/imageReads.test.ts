import type { TestObject } from '@pdfwright/core/testing';

import { createBudget, loadDocument, ResourceLimitError } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

// Drawn at 72 pixels per inch, each point is one pixel.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A one-page PDF 40 by 30 points, or as `box` gives it: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const pagePdf = (resources: string, content: string, objects: ReadonlyArray<TestObject>, box = '0 0 40 30'): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[${box}]/Resources<<${resources}>>/Contents 4 0 R>>` },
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

// A page that draws image 20 a thousand times: it draws form 31 ten times, which draws form 30 ten times, which draws the image ten times through `matrix`, so that each draw of the image is in another form's content than the page's.
const thousandDraws = (matrix: string, objects: ReadonlyArray<TestObject>): Uint8Array<ArrayBuffer> =>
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

// What drawing images 1 to 1,025, objects 99 + n, in `order` charges for image 1's DecodeParms of 33 nulls, 528 bytes at each reading of its dictionary, against the same array under DecodeParmX, which nothing reads.
const extraReading = (order: ReadonlyArray<number>): number => {
  const processed = (key: string): number => {
    const images = Array.from({ length: 1025 }, (_, index) => ({
      number: 100 + index,
      body: streamBody(
        `/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode${index === 0 ? `/${key}${nulls(33)}` : ''}`,
        '80>',
      ),
    }));
    const resources = `/XObject<<${images.map(({ number }) => `/I${String(number - 99)} ${String(number)} 0 R`).join('')}>>`;
    return charged(pagePdf(resources, order.map(image => `q 4 0 0 4 2 2 cm /I${String(image)} Do Q`).join('\n'), images)).processed;
  };
  return processed('DecodeParms') - processed('DecodeParmX');
};

// The image numbers 1 to `last`.
const firstImages = (last: number): Array<number> => Array.from({ length: last }, (_, index) => index + 1);

// The processed bytes of a page that draws image 20 once, with a DecodeParms of 33 nulls under `key`, shows text in a missing font, whose provider changes object 40, which nothing draws, and draws the image three times more.
const changedMidCall = (key: string): number => {
  const document = loadDocument(
    pagePdf('/XObject<</I 20 0 R>>/Font<</F 30 0 R>>', `q 4 0 0 4 0 0 cm /I Do Q BT /F 4 Tf 30 20 Td (A) Tj ET${' q 4 0 0 4 4 0 cm /I Do Q'.repeat(3)}`, [
      ...hexImage(`/${key}${nulls(33)}`),
      { number: 30, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
      { number: 40, body: '1' },
    ]),
  );
  const budget = createBudget([document]);
  const changed = { kind: 'reference', objectNumber: 40, generation: 0 } as const;
  budget.run(() =>
    renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        document.set(changed, { kind: 'integer', value: 2 });
        return undefined;
      },
    }),
  );
  return budget.processedBytes.spent;
};

// What drawing image 20, one sample behind JPXDecode, through `matrix` charges and warns of.
const jpxDrawnAt = (matrix: string): Charged => charged(pagePdf('/XObject<</I 20 0 R>>', `q ${matrix} cm /I Do Q`, plainImage('/Filter/JPXDecode')));

describe('reading an image dictionary', () => {
  it('reads nothing of an image drawn wholly off the page, however long its arrays, through however many forms', () => {
    // Each draw moves the image 1,000 points left of and below the page, so that it covers no pixel and nothing of its dictionary is read: objects 21 and 22 are never parsed, and a chain of 20,000 filters charges what a chain of one does.
    const long = charged(thousandDraws('1 0 0 1 -1000 -1000', longChain(20_000)));
    const short = charged(thousandDraws('1 0 0 1 -1000 -1000', longChain(1)));
    expect(long).toStrictEqual(short);
    expect(long.warnings).toStrictEqual([]);
  });

  it.each([
    // Turned 45° about (-8, -8), 10 points from each corner along the axes: its box reaches 2 points into the page's lower left corner, while the square, |x + 8| + |y + 8| ≤ 10, lies 6 points off the page's corner (0, 0) along both axes.
    ['reads nothing of an image whose turned square misses the page while its box reaches into it', '10 10 -10 10 -8 -18', [], 0],
    // Turned about (-2, -2), the square holds the page's corner pixel, whose centre (0.5, 0.5) lies within |x + 2| + |y + 2| ≤ 10, so its dictionary is read, its JPXDecode filter not decoded: its one Filter item, 16 bytes, and the placeholder's 8 by 8 pixels of its box, their centres tested and the clip multiplied in, 2 × 64 cells at 4 a byte, 32.
    ['reads the dictionary of an image whose turned square reaches into the page', '10 10 -10 10 -2 -12', [{ kind: 'image-not-drawn' }], 48],
  ])('%s', (_, matrix, warnings, more) => {
    // Against the same image moved 80 points further down, wholly off the page, whose matrix is as long.
    const drawn = jpxDrawnAt(matrix);
    const off = jpxDrawnAt(matrix.replace(/-1[28]$/u, '-98'));
    expect({ more: drawn.processed - off.processed, warnings: drawn.warnings }).toStrictEqual({ more, warnings });
  });

  it('draws nothing and warns of nothing for an inline image whose corners lie about 10^16 pixels right of the page', () => {
    // Its unit square is scaled by 10^7 and moved 10^16 points right, so that its box's bounds are past 2^53, which no band can hold.
    const page = charged(
      pagePdf('', 'q 100000000 0 0 100000000 0 0 cm 1 0 0 1 100000000 0 cm 0.1 0 0 0.1 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \u0080 EI Q', []),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads the dictionary of an image drawn a thousand times once in a call, charging each DecodeParms item 16 bytes', () => {
    // The two images differ only in the key of an array of 33 nulls: DecodeParms, read and charged 33 × 16 = 528 bytes, against DecodeParmX, which nothing reads; the objects parse alike, the null for the ASCIIHexDecode filter and the 32 surplus items are taken as no parameters, and both draw alike.
    const read = charged(thousandDraws('4 0 0 4 2 2', hexImage(`/DecodeParms${nulls(33)}`)));
    const unread = charged(thousandDraws('4 0 0 4 2 2', hexImage(`/DecodeParmX${nulls(33)}`)));
    expect({ more: read.processed - unread.processed, warnings: [read.warnings, unread.warnings] }).toStrictEqual({ more: 528, warnings: [[], []] });
  });

  it('charges the items of a Decode at each paint of an image drawn a thousand times', () => {
    // The Decode [1 0] is read at each paint, once its colour space is known to take two numbers, and its 2 items charged 32 bytes each time: 1,000 × 32 = 32,000 more than the same array under a key nothing reads.
    const read = charged(thousandDraws('4 0 0 4 2 2', hexImage('/Decode[1 0]')));
    const unread = charged(thousandDraws('4 0 0 4 2 2', hexImage('/DecodX[1 0]')));
    expect({ more: read.processed - unread.processed, warnings: [read.warnings, unread.warnings] }).toStrictEqual({ more: 32_000, warnings: [[], []] });
  });

  it('keeps the readings of the 1,024 images drawn most recently, reading an image again once 1,024 others have been drawn after it', () => {
    // Image 1 drawn again after 1,024 others is read again; drawn again after 1,023 others and once more after the 1,025th, it is among the 1,024 images drawn most recently, 2 dropped in its place, so it is read once.
    expect([extraReading([...firstImages(1025), 1]), extraReading([...firstImages(1024), 1, 1025, 1])]).toStrictEqual([1056, 528]);
  });

  it('reads an image again after its object is replaced during the call', () => {
    // Image 20, of one sample 64, is drawn at x 0 to 4; the missing font's provider then replaces it by image 21, two samples 64 and 192, and it is drawn again at x 4 to 8, its two samples over 2 pixels each.
    const document = loadDocument(
      pagePdf('/XObject<</I 20 0 R>>/Font<</F 30 0 R>>', 'q 4 0 0 4 0 0 cm /I Do Q BT /F 4 Tf 30 20 Td (A) Tj ET q 4 0 0 4 4 0 cm /I Do Q', [
        { number: 20, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', '40>') },
        {
          number: 21,
          body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', '40C0>'),
        },
        { number: 30, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
      ]),
    );
    const image = { kind: 'reference', objectNumber: 20, generation: 0 } as const;
    const replacement = { kind: 'reference', objectNumber: 21, generation: 0 } as const;
    const page = renderPage(document, 0, {
      size: PPI_72,
      background: 'transparent',
      fontProvider: () => {
        document.set(image, document.get(replacement));
        return undefined;
      },
    });
    // The bottom 4 device rows of the page 40 wide hold the two draws; the text, drawn as a box above them, is warned of as its font has no program.
    const row = [
      ...Array.from({ length: 6 }, () => [64, 64, 64, 255]),
      ...Array.from({ length: 2 }, () => [192, 192, 192, 255]),
      ...Array.from({ length: 32 }, () => [0, 0, 0, 0]),
    ].flat();
    expect({ rgba: [...page.rgba.subarray(26 * 40 * 4)], warnings: page.warnings }).toStrictEqual({
      rgba: [...row, ...row, ...row, ...row],
      warnings: [{ kind: 'font-not-drawn', detail: 'Missing: not-embedded: the font embeds no program; fontProvider gave no program' }],
    });
  });

  it.each([
    ['refused as damaged, its Width 0', '/Width 0/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', 'image-damaged'],
    ['behind a filter that is not decoded', '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'image-not-drawn'],
  ])('reads once in a call the dictionary of an image %s, however many times it is drawn', (_, entries, kind) => {
    // The DecodeParms of 33 nulls is charged 528 bytes at each reading, against the same array under DecodeParmX, which nothing reads: once for the thousand draws.
    const image = (key: string): ReadonlyArray<TestObject> => [
      { number: 20, body: streamBody(`/Type/XObject/Subtype/Image${entries}/${key}${nulls(33)}`, '80>') },
    ];
    const read = charged(thousandDraws('4 0 0 4 2 2', image('DecodeParms')));
    const unread = charged(thousandDraws('4 0 0 4 2 2', image('DecodeParmX')));
    expect({ more: read.processed - unread.processed, warnings: read.warnings.map(warning => warning.kind) }).toStrictEqual({ more: 528, warnings: [kind] });
  });

  it('keeps the readings made after the objects change during the call', () => {
    // Image 20 is drawn once; the missing font's provider then changes object 40, which nothing draws, and the image is drawn three times more: its dictionary is read again at the first of them, and kept for the other two, so its DecodeParms of 33 nulls is charged 2 × 528 bytes more than the same array under DecodeParmX, which nothing reads.
    expect(changedMidCall('DecodeParms') - changedMidCall('DecodeParmX')).toBe(1056);
  });

  it('refuses a chain of 20,000 filters with the placeholder before reading one of them', () => {
    // Drawn on the page, the image is refused as soon as object 21 is found to hold more than 33 items: the 20,000-item arrays are parsed once, each item charged 128 bytes as a value and as many as its bytes scan, /Fl 3 and <<>> 4, and none of their items is read. Against arrays of 34 items, also refused: (20,000 − 34) × (131 + 132) = 5,251,058.
    const long = charged(thousandDraws('4 0 0 4 2 2', longChain(20_000)));
    const short = charged(thousandDraws('4 0 0 4 2 2', longChain(34)));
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

// Image 20 of one sample of 8 bits with no filter, in `space`, its bytes `sample`, with `entries` beside its others.
const spaceImage = (space: string, sample: ReadonlyArray<number>, entries: string): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace${space}/BitsPerComponent 8${entries}`, latin1Text(Uint8Array.from(sample))),
  },
];

// Image 20, an image mask of one sample of 1 bit, with `entries` beside its others.
const stencilImage = (entries: string): ReadonlyArray<TestObject> => [
  { number: 20, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true${entries}`, latin1Text(Uint8Array.of(0))) },
];

describe('the arrays of an image dictionary', () => {
  // Each case puts an array in the entry it names, against the same array under a key nothing reads, which parses alike: an array of the length its colour space takes is read, each item charged 16 bytes first, and one item more is ignored, with one warning, without its items being read.
  it.each([
    ['a DecodeParms of 33 items', hexImage(`/DecodeParms${nulls(33)}`), hexImage(`/DecodeParmX${nulls(33)}`), 33, []],
    ['a DeviceGray Decode of 2 numbers', hexImage('/Decode[1 0]'), hexImage('/DecodX[1 0]'), 2, []],
    ['a DeviceGray Decode of 3 numbers', hexImage('/Decode[1 0 0]'), hexImage('/DecodX[1 0 0]'), 0, [{ kind: 'image-damaged' }]],
    ['a DeviceGray Decode of 65 numbers', hexImage(`/Decode${zeros(65)}`), hexImage(`/DecodX${zeros(65)}`), 0, [{ kind: 'image-damaged' }]],
    [
      'a DeviceRGB Decode of 6 numbers',
      spaceImage('/DeviceRGB', [0, 0, 0], '/Decode[1 0 1 0 1 0]'),
      spaceImage('/DeviceRGB', [0, 0, 0], '/DecodX[1 0 1 0 1 0]'),
      6,
      [],
    ],
    [
      'a DeviceRGB Decode of 7 numbers',
      spaceImage('/DeviceRGB', [0, 0, 0], '/Decode[1 0 1 0 1 0 1]'),
      spaceImage('/DeviceRGB', [0, 0, 0], '/DecodX[1 0 1 0 1 0 1]'),
      0,
      [{ kind: 'image-damaged' }],
    ],
    [
      'an Indexed Decode of 2 numbers',
      spaceImage('[/Indexed/DeviceGray 1<00FF>]', [1], '/Decode[0 1]'),
      spaceImage('[/Indexed/DeviceGray 1<00FF>]', [1], '/DecodX[0 1]'),
      2,
      [],
    ],
    [
      'an Indexed Decode of 3 numbers',
      spaceImage('[/Indexed/DeviceGray 1<00FF>]', [1], '/Decode[0 1 0]'),
      spaceImage('[/Indexed/DeviceGray 1<00FF>]', [1], '/DecodX[0 1 0]'),
      0,
      [{ kind: 'image-damaged' }],
    ],
    ['a stencil mask Decode of 2 numbers', stencilImage('/Decode[1 0]'), stencilImage('/DecodX[1 0]'), 2, []],
    ['a stencil mask Decode of 3 numbers', stencilImage('/Decode[1 0 0]'), stencilImage('/DecodX[1 0 0]'), 0, [{ kind: 'image-damaged' }]],
    ['a colour key Mask of 2 numbers', hexImage('/Mask[0 0]'), hexImage('/MasX[0 0]'), 2, []],
    ['a colour key Mask of 3 numbers', hexImage('/Mask[0 0 0]'), hexImage('/MasX[0 0 0]'), 0, [{ kind: 'image-damaged' }]],
    ["a soft mask's Decode of 2 numbers", softMasked('', '/Decode[0 1]'), softMasked('', '/DecodX[0 1]'), 2, []],
    ["a soft mask's Decode of 3 numbers", softMasked('', '/Decode[0 1 0]'), softMasked('', '/DecodX[0 1 0]'), 0, [{ kind: 'image-damaged' }]],
    ["a soft mask's Matte of 1 number", softMasked('', '/Matte[0]'), softMasked('', '/MattX[0]'), 1, []],
    ["a soft mask's Matte of 2 numbers", softMasked('', '/Matte[0 0]'), softMasked('', '/MattX[0 0]'), 0, [{ kind: 'image-damaged' }]],
  ] as const)('charges 16 bytes for each item it reads of %s', (_, read, unread, items, warnings) => {
    const reading = drawnOnce(read);
    const baseline = drawnOnce(unread);
    expect({ more: reading.processed - baseline.processed, warnings: reading.warnings }).toStrictEqual({ more: items * 16, warnings });
  });

  it('reads a Filter of 33 items, judging its first filter that is not decoded', () => {
    expect(drawnOnce(plainImage(`/Filter[${'/JPXDecode'.repeat(33)}]`)).warnings).toStrictEqual([{ kind: 'image-not-drawn' }]);
  });

  it.each([
    ['DecodeParms of 34 items', hexImage(`/DecodeParms${nulls(34)}`), { kind: 'image-over-limit', reason: 'render-filter-stages' }],
    ['Filter of 34 items', plainImage(`/Filter[${'/JPXDecode'.repeat(34)}]`), { kind: 'image-over-limit', reason: 'render-filter-stages' }],
  ] as const)('refuses a %s with the placeholder and one warning', (_, objects, warning) => {
    expect(drawnOnce(objects).warnings).toStrictEqual([warning]);
  });
});

interface Refusal {
  readonly reason: string;
  readonly spent: number;
}

// What renderPage spends of a budget of `maxProcessedBytes` on a page that draws image 20 once over 4 by 4 points, beside `objects`, and the reason of the limit that ends it.
const spentUnder = (objects: ReadonlyArray<TestObject>, maxProcessedBytes: number): Refusal => {
  const document = loadDocument(pagePdf('/XObject<</I 20 0 R>>', 'q 4 0 0 4 2 2 cm /I Do Q', objects));
  const budget = createBudget([document], { maxProcessedBytes });
  try {
    budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return { reason: error.reason, spent: budget.processedBytes.spent };
    }
    throw error;
  }
  return { reason: 'none', spent: budget.processedBytes.spent };
};

describe('the charge for the items of an image array', () => {
  // Each array holds references, so that walking its items parses an object, charged as it is parsed. Under a budget one byte under the bytes spent once the items are charged, the call is refused at that charge, its whole charge counted, before any item is parsed; under a budget of exactly that, it passes the charge and is refused at the first item's parse.
  it.each([
    // 2,884 bytes are spent before the Filter's one item is charged 16; object 10, /AHx, parses at 148.
    ['a Filter', [...plainImage('/Filter[10 0 R]'), { number: 10, body: '/AHx' }], 2900, 2900 + 148],
    // 3,313 bytes are spent before the Decode's two items are charged 32, when the image is drawn; object 10, the number 1, parses at 145.
    ['a Decode', [...hexImage('/Decode[10 0 R 11 0 R]'), { number: 10, body: '1' }, { number: 11, body: '0' }], 3345, 3345 + 145],
  ] as const)('charges the items of %s before it reads them', (_, objects, charged, parsed) => {
    expect([spentUnder(objects, charged - 1), spentUnder(objects, charged)]).toStrictEqual([
      { reason: 'max-processed-bytes', spent: charged },
      { reason: 'max-processed-bytes', spent: parsed },
    ]);
  });
});

// A DeviceN space of 40 colorants, object 22, whose tint transform, object 23, gives the grey of its first colorant's tint and pops the other 39.
const DEVICE_N_40: ReadonlyArray<TestObject> = [
  { number: 22, body: `[/DeviceN[${Array.from({ length: 40 }, (_, index) => `/C${String(index)}`).join('')}]/DeviceGray 23 0 R]` },
  { number: 23, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(40)}]/Range[0 1]`, `{${' pop'.repeat(39)} }`) },
];

// Image 20, one sample of 8 bits in the DeviceN space of 40 colorants, its first colorant's code 51 and the others 0, with `entries` beside its others, and its soft mask, image 21 of one sample of alpha 128 with `maskEntries`, which `entries` names when it is used.
const deviceNImage = (entries: string, maskEntries = ''): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: streamBody(
      `/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 22 0 R/BitsPerComponent 8${entries}`,
      latin1Text(Uint8Array.of(51, ...new Uint8Array(39))),
    ),
  },
  {
    number: 21,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${maskEntries}`, latin1Text(Uint8Array.of(128))),
  },
  ...DEVICE_N_40,
];

interface Drawn {
  readonly processed: number;
  readonly warnings: ReadonlyArray<{ readonly kind: string; readonly detail: string }>;
  readonly rgba: ReadonlyArray<number>;
}

// A page of one pixel that draws image 20 over it on a transparent background: the processed bytes renderPage charges, its warnings and the pixel.
const onePixel = (objects: ReadonlyArray<TestObject>): Drawn => {
  const document = loadDocument(pagePdf('/XObject<</I 20 0 R>>', '1 0 0 1 0 0 cm /I Do', objects, '0 0 1 1'));
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, { size: PPI_72, background: 'transparent' }));
  return { processed: budget.processedBytes.spent, warnings: page.warnings.map(({ kind, detail }) => ({ kind, detail })), rgba: [...page.rgba] };
};

// The pairs of a Decode or colour key for the 40 colorants, `first` for the first and `other` for each of the rest, and `extra` after them.
const pairs = (first: string, other: string, extra = ''): string => `[${first} ${`${other} `.repeat(39)}${extra}]`;

const DECODE_IGNORED = 'image /I (20 0 R) is damaged: its Decode array is not two numbers for each colour component, so the default Decode is used';
const KEY_IGNORED = 'image /I (20 0 R) is damaged: its colour key Mask is not two numbers for each colour component, so it is ignored';
const MATTE_IGNORED = "image /I (20 0 R) is damaged: its soft mask's Matte is not one number for each colour component, so it is ignored";

describe('the arrays of an image in a DeviceN space of 40 colorants', () => {
  // The first colorant's code 51 is the tint 0.2, which the tint transform draws as the grey 51. Each case reads its arrays against the same arrays under keys nothing reads, which parse alike.
  it.each([
    // [1 0] for the first colorant takes its code 51 to the tint 1 − 0.2 = 0.8, the grey 204.
    ['a Decode of 80 numbers', [`/Decode${pairs('1 0', '0 1')}`, ''], [`/DecodX${pairs('1 0', '0 1')}`, ''], 80, [204, 204, 204, 255], []],
    ['a Decode of 81 numbers', [`/Decode${pairs('1 0', '0 1', '0')}`, ''], [`/DecodX${pairs('1 0', '0 1', '0')}`, ''], 0, [51, 51, 51, 255], [DECODE_IGNORED]],
    // The ranges 51 to 51 for the first colorant and 0 to 255 for the others hold the sample, so it is masked out.
    ['a colour key of 80 numbers', [`/Mask${pairs('51 51', '0 255')}`, ''], [`/MasX${pairs('51 51', '0 255')}`, ''], 80, [0, 0, 0, 0], []],
    [
      'a colour key of 81 numbers',
      [`/Mask${pairs('51 51', '0 255', '0')}`, ''],
      [`/MasX${pairs('51 51', '0 255', '0')}`, ''],
      0,
      [51, 51, 51, 255],
      [KEY_IGNORED],
    ],
    // At alpha 128 the Matte 0 is removed to 0 + (51 − 0) × 255 / 128 = 101.6, the code 102 and the grey 102.
    ['a Matte of 40 numbers', ['/SMask 21 0 R', `/Matte${zeros(40)}`], ['/SMask 21 0 R', `/MattX${zeros(40)}`], 40, [102, 102, 102, 128], []],
    ['a Matte of 41 numbers', ['/SMask 21 0 R', `/Matte${zeros(41)}`], ['/SMask 21 0 R', `/MattX${zeros(41)}`], 0, [51, 51, 51, 128], [MATTE_IGNORED]],
  ] as const)('reads %s by the 40 components of its space, charging 16 bytes for each item it reads', (_, read, unread, items, pixel, details) => {
    const reading = onePixel(deviceNImage(read[0], read[1]));
    const baseline = onePixel(deviceNImage(unread[0], unread[1]));
    expect({ more: reading.processed - baseline.processed, rgba: reading.rgba, warnings: reading.warnings }).toStrictEqual({
      more: items * 16,
      rgba: pixel,
      warnings: details.map(detail => ({ kind: 'image-damaged', detail })),
    });
  });
});

// A name of `length` bytes, each A.
const longName = (length: number): string => `/${'A'.repeat(length)}`;

// The processed bytes of a page that draws images 1 to 1,025, objects 99 + n, each with `entries` beside its others, in turn and then again, beside `objects`: as the call keeps 1,024 readings, each of the 2,050 draws reads its image's dictionary.
const cycled = (entries: string, objects: ReadonlyArray<TestObject>): Charged => {
  const images = Array.from({ length: 1025 }, (_, index) => ({
    number: 100 + index,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${entries}`, 'x'),
  }));
  const resources = `/XObject<<${images.map(({ number }) => `/I${String(number - 99)} ${String(number)} 0 R`).join('')}>>`;
  const draws = [...firstImages(1025), ...firstImages(1025)].map(image => `/I${String(image)} Do`).join('\n');
  return charged(pagePdf(resources, `q 4 0 0 4 2 2 cm\n${draws}\nQ`, [...objects, ...images]));
};

// Object 20, a name of `length` bytes, and object 21, an array of 33 references to it.
const nameChain = (length: number): ReadonlyArray<TestObject> => [
  { number: 20, body: longName(length) },
  { number: 21, body: `[${'20 0 R '.repeat(33)}]` },
];

describe('the names of an image dictionary', () => {
  // A name parses at one byte a byte, so each length adds its bytes over 15 once. Read as a filter, a name of up to 15 bytes, the length of RunLengthDecode, is within its item's 16 bytes; a longer one names no filter and is charged the bytes of it the warning quotes, at most 256: 33 × 16 = 528, 33 × 256 = 8,448.
  it.each([
    [16, 1 + 528],
    [256, 241 + 8448],
    [257, 242 + 8448],
    [65_000, 64_985 + 8448],
  ])('charges each of 33 Filter items naming a name of %i bytes by the bytes of it spelled, at most 256', (length, more) => {
    const image = plainImage('/Filter 21 0 R');
    const filters = (name: number): ReadonlyArray<TestObject> => [
      ...image,
      { number: 21, body: `[${'22 0 R '.repeat(33)}]` },
      { number: 22, body: longName(name) },
    ];
    const reading = drawnOnce(filters(length));
    const baseline = drawnOnce(filters(15));
    expect({ more: reading.processed - baseline.processed, warnings: reading.warnings }).toStrictEqual({ more, warnings: [{ kind: 'image-not-drawn' }] });
  });

  it('charges 1,025 images cycled twice, each with 33 Filter items naming one name of 65,000 bytes, 8,448 bytes at each reading', () => {
    // Against a name of 15 bytes: 64,985 more bytes parsed once, and 2,050 readings of 33 × 256 = 8,448 bytes, 17,318,400.
    const long = cycled('/Filter 21 0 R', nameChain(65_000));
    const short = cycled('/Filter 21 0 R', nameChain(15));
    expect({ more: long.processed - short.processed, warnings: long.warnings.length }).toStrictEqual({ more: 17_383_385, warnings: short.warnings.length });
  });

  it('charges 1,025 images cycled twice, each with a Filter naming one name of 65,000 bytes, 256 bytes at each reading', () => {
    // Against a name of 15 bytes: 64,985 more bytes parsed once, and 2,050 readings of 256 bytes, 524,800.
    const long = cycled('/Filter 20 0 R', [{ number: 20, body: longName(65_000) }]);
    const short = cycled('/Filter 20 0 R', [{ number: 20, body: longName(15) }]);
    expect({ more: long.processed - short.processed, warnings: long.warnings.length }).toStrictEqual({ more: 589_785, warnings: short.warnings.length });
  });
});
