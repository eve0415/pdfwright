import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { countedObject } from '../../content/tintTransform.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPageObserved } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

type Pixel = readonly [red: number, green: number, blue: number, alpha: number];

const WHITE: Pixel = [255, 255, 255, 255];
const RED: Pixel = [255, 0, 0, 255];
const BLUE: Pixel = [0, 0, 255, 255];

const form = (number: number, dictionary: string, content: string, box: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

const GROUP = '/Group<</S/Transparency>>';

interface Page {
  readonly content: string;
  readonly mediaBox: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
}

const bytesOf = ({ content, mediaBox, resources, objects }: Page): Uint8Array => textPdfBytes({ pages: [{ content, mediaBox, resources }], objects });

interface Call {
  readonly charged: number;
  readonly peak: Array<number>;
  readonly used: Array<number>;
}

// Renders `page` on a document loaded afresh under a budget of its own at each call, so that every call reads every object and charges alike, recording what each call charged and its render memory's most held and still held bytes, read after the call returns or throws.
const scene = (page: Page, options: RenderPageOptions = {}) => {
  const bytes = bytesOf(page);
  const records: Array<Call> = [];
  const call = (): RenderedPage => {
    const document = loadDocument(bytes);
    const budget = createBudget([document]);
    const memories: Array<RenderMemory> = [];
    try {
      return budget.run(() =>
        renderPageObserved(document, 0, { size: PPI_72, ...options }, memory => {
          memories.push(memory);
        }),
      );
    } finally {
      records.push({ charged: budget.processedBytes.spent, peak: memories.map(memory => memory.peakBytes), used: memories.map(memory => memory.usedBytes) });
    }
  };
  return { call, records };
};

// The page's rows, top to bottom, each as its pixels' bytes.
const rowsOf = (page: RenderedPage): Array<Array<number>> =>
  Array.from({ length: page.height }, (_, index) => Array.from(page.rgba.subarray(index * page.width * 4, (index + 1) * page.width * 4)));

// A row of runs, each a count of pixels in one colour.
const across = (...runs: ReadonlyArray<readonly [count: number, pixel: Pixel]>): Array<number> =>
  runs.flatMap(([count, pixel]) => Array.from({ length: count }, () => pixel).flat());

// Calls `call` twice, expecting ResourceLimitError `max-processed-bytes` each time.
const expectProcessedBytesRunOut = (call: () => RenderedPage): void => {
  expect(call).toThrow(ResourceLimitError);
  expect(call).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
};

describe('the processed bytes that run out as a group buffer is set up', () => {
  // A page of 20 by 12 pixels, 240, with one group at ca 0.5 over the whole of it, so that its buffer is 240 pixels.
  const ONE_GROUP: Page = {
    content: '/GA gs /F Do',
    mediaBox: '0 0 20 12',
    resources: '/ExtGState<</GA<</ca 0.5>>>>/XObject<</F 100 0 R>>',
    objects: [form(100, GROUP, '1 0 0 rg 0 0 10 6 re f', '0 0 20 12')],
  };

  // The call has charged 2,799 bytes when the group begins. It charges 256 for the group's frame, holding nothing, then reserves the buffer, 4 × 240 + 1,024 = 1,984 bytes, and only then charges a quarter byte for each of its 240 pixels, 60 bytes, before it allocates the buffer.
  // So from 3,055 to 3,114 the call runs out at the buffer's pixels with the buffer reserved, having charged 3,115 with the bytes it was refused; one byte under, it runs out at the frame's 256 bytes, having reserved nothing, and one byte over at the charge after it, having charged 3,659.
  it.each([
    [3054, 3055, 0],
    [3055, 3115, 1984],
    [3114, 3115, 1984],
    [3115, 3659, 1984],
  ])('runs out at maxProcessedBytes %i, charging %i with most held %i and holding nothing after it', (maxProcessedBytes, charged, peak) => {
    const { call, records } = scene(ONE_GROUP, { maxProcessedBytes });
    expectProcessedBytesRunOut(call);
    expect(records).toStrictEqual([
      { charged, peak: [peak], used: [0] },
      { charged, peak: [peak], used: [0] },
    ]);
  });
});

describe('a masked paint that misses its mask in a group', () => {
  // A page of 20 by 12 pixels with a group at ca 0.5 holding a red fill over columns 14 to 17 of rows 6 to 9, then a blue fill over columns 8 to 11 of rows 2 to 5 under an alpha mask whose group's BBox covers columns 0 to 5 of rows 6 to 11. ISO 32000-1:2008, 11.6.5.2: outside its group's bounding box an alpha mask is the transfer function of 0, here 0, so the blue fill misses the mask's box and draws nothing.
  const MISSED: Page = {
    content: '/GA gs /F Do',
    mediaBox: '0 0 20 12',
    resources: '/ExtGState<</GA<</ca 0.5>>>>/XObject<</F 100 0 R>>',
    objects: [
      form(100, `${GROUP}/Resources<</ExtGState<</GM<</SMask<</S/Alpha/G 101 0 R>>>>>>>>`, '1 0 0 rg 14 2 4 4 re f /GM gs 0 0 1 rg 8 6 4 4 re f', '0 0 20 12'),
      form(101, GROUP, '0 g 0 0 6 6 re f', '0 0 6 6'),
    ],
  };

  it('leaves the group to be composited back over the red fill alone', () => {
    // The group's 16 red pixels are composited back at the alpha byte 128, so that their green and blue are 255 − 128 = 127; that charges a quarter byte for each of the 16. Were the missed fill's empty area, which starts at column 8, joined to the red fill's, the group would be composited back over columns 8 to 17, 40 pixels, charging 6 bytes more.
    const { call, records } = scene(MISSED);
    const page = call();
    expect({ rows: rowsOf(page), warnings: page.warnings, records }).toStrictEqual({
      rows: [
        ...Array.from({ length: 6 }, () => across([20, WHITE])),
        ...Array.from({ length: 4 }, () => across([14, WHITE], [4, [255, 127, 127, 255]], [2, WHITE])),
        ...Array.from({ length: 2 }, () => across([20, WHITE])),
      ],
      warnings: [],
      records: [{ charged: 9169, peak: [5500], used: [0] }],
    });
  });
});

// A soft mask's TR is a FlateDecode sampled function of `samples` zero samples of 8 bits; the mask's alpha group fills the left half of the 20 by 12 page, and red is filled over the whole page under it.
const transferred = (samples: number): Page => ({
  content: '/GM gs 1 0 0 rg 0 0 20 12 re f',
  mediaBox: '0 0 20 12',
  resources: '/ExtGState<</GM<</SMask<</S/Alpha/G 100 0 R/TR 101 0 R>>>>>>',
  objects: [
    form(100, GROUP, '0 g 0 0 10 12 re f', '0 0 20 12'),
    {
      number: 101,
      body: streamBody(
        `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(samples)}]/BitsPerSample 8/Filter/FlateDecode`,
        latin1Text(deflateZlib(new Uint8Array(samples))),
      ),
    },
  ],
});

// What the build counts for the function's object as it reads it, before decoding its data.
const objectCounts = (samples: number): number => {
  const stream = inOperation(() => internalsOf(loadDocument(bytesOf(transferred(samples))))?.objects.deref(pdfReference(101, 0)));
  if (stream === undefined) {
    throw new Error('the function object cannot be read');
  }
  return countedObject(stream).bytes;
};

describe('the decoded bytes of a soft mask transfer function', () => {
  // Building the function counts what its object counts and then every byte its filter writes, refused before a write that would pass the 4 MiB the build may count; 4,191,522 samples and the 2,783 bytes their object counts are 4,194,305, one byte more than that, and 4,191,521 samples exactly fit.
  const SAMPLES = 4_191_522;

  it('refuses the decoded samples of a function one byte past what the build has left before they are charged, and charges them one sample under', () => {
    expect([SAMPLES - 1 + objectCounts(SAMPLES - 1), SAMPLES + objectCounts(SAMPLES)]).toStrictEqual([4_194_304, 4_194_304 + 1]);
    // Either way the build is refused: one sample under, the function object, counted at 3,072 bytes once the samples are decoded, takes the count past 4 MiB, so the samples are charged in full; at SAMPLES the filter's write is refused before it is charged, and the build is charged 119 bytes less. The mask is not applied, and the red is drawn over the whole page.
    const outcomes = [SAMPLES - 1, SAMPLES].map(samples => {
      const { call, records } = scene(transferred(samples));
      const page = call();
      return { rows: rowsOf(page), warnings: page.warnings, records };
    });
    const unmasked = {
      rows: Array.from({ length: 12 }, () => across([20, RED])),
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'a soft mask is not applied, and the paints under the mask whose group is 100 0 R are drawn unmasked',
          reason: 'shading-function-bytes',
        },
      ],
    };
    expect(outcomes).toStrictEqual([
      { ...unmasked, records: [{ charged: 4_205_057, peak: [2768], used: [0] }] },
      { ...unmasked, records: [{ charged: 4_204_938, peak: [2768], used: [0] }] },
    ]);
  });
});

describe('a group under a luminosity mask that is 255 outside its box', () => {
  // A page of 20 by 10 pixels. The group, at alpha 1, fills red over the page and then blue over columns 4 to 13. The mask's DeviceGray group has a BBox over columns 2 to 5 of rows 5 to 7 and fills it with grey 0.4, the byte 102, over the backdrop BC [1].
  // ISO 32000-1:2008, 11.6.5.2: outside the group's bounding box a luminosity mask is the transfer function of the backdrop's luminosity, here the identity of white, 255, so the group shows unmasked outside the box (11.6.4.3) and is not cut to it.
  const OUTSIDE_WHITE: Page = {
    content: '/GM gs /F Do',
    mediaBox: '0 0 20 10',
    resources: '/ExtGState<</GM<</SMask<</S/Luminosity/G 101 0 R/BC[1]>>>>>>/XObject<</F 100 0 R>>',
    objects: [
      form(100, GROUP, '1 0 0 rg 0 0 20 10 re f 0 0 1 rg 4 0 10 10 re f', '0 0 20 10'),
      form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.4 g 2 2 4 3 re f', '2 2 6 5'),
    ],
  };

  it('draws the group over the whole page, masked to 102 inside the box', () => {
    // Inside the box the group is composited at 102 over white: red keeps its red at 255 and has green and blue 255 − 102 = 153, and blue has red and green 153 and keeps its blue at 255. Outside it, red and blue are drawn as they are.
    const { call, records } = scene(OUTSIDE_WHITE);
    const page = call();
    const unmasked = across([4, RED], [10, BLUE], [6, RED]);
    expect({ rows: rowsOf(page), warnings: page.warnings, records }).toStrictEqual({
      rows: [
        ...Array.from({ length: 5 }, () => unmasked),
        ...Array.from({ length: 3 }, () => across([2, RED], [2, [255, 153, 153, 255]], [2, [153, 153, 255, 255]], [8, BLUE], [6, RED])),
        ...Array.from({ length: 2 }, () => unmasked),
      ],
      warnings: [],
      // The group's buffer covers the page's 200 pixels; cut to the box's 12 pixels, it would charge 7,752 bytes and hold at most 3,396.
      records: [{ charged: 8034, peak: [5268], used: [0] }],
    });
  });
});

describe('the processed bytes that run out as a mask over an empty box is kept', () => {
  // A page of 20 by 12 pixels whose first gs sets an alpha mask whose group's BBox lies off the page, so that the mask's box holds no pixel, and then fills red over the page.
  const OFF_PAGE: Page = {
    content: '/GM gs 1 0 0 rg 0 0 20 12 re f',
    mediaBox: '0 0 20 12',
    resources: '/ExtGState<</GM<</SMask<</S/Alpha/G 100 0 R>>>>>>',
    objects: [form(100, GROUP, '0 g 200 200 50 50 re f', '200 200 300 300')],
  };

  // The call has charged 2,823 bytes when the mask begins. It charges 256 for the mask's frame, holding nothing, then looks up the mask group's BBox clip, a rectangle path of 4 points and 5 verbs held at 4 × 80 + 5 × 72 = 680 bytes, then charges 256 for the mask kept before it reserves the record the mask is kept in, 1,024 bytes.
  // So from 3,079 to 3,334 the call runs out at the mask kept with only the clip held, having charged 3,335 with the bytes it was refused; one byte under, it runs out at the frame's 256 bytes, holding nothing, and one byte over at the charge after it, with the record reserved, having charged 3,879.
  it.each([
    [3078, 3079, 0],
    [3079, 3335, 680],
    [3334, 3335, 680],
    [3335, 3879, 1024],
  ])('runs out at maxProcessedBytes %i, charging %i with most held %i and holding nothing after it', (maxProcessedBytes, charged, peak) => {
    const { call, records } = scene(OFF_PAGE, { maxProcessedBytes });
    expectProcessedBytesRunOut(call);
    expect(records).toStrictEqual([
      { charged, peak: [peak], used: [0] },
      { charged, peak: [peak], used: [0] },
    ]);
  });
});
