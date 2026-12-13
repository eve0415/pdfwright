import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';
import { renderPage } from '../renderPage.ts';

import { PaintColours } from './paintColour.ts';

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

const keptBytes = (objects: ReadonlyArray<TestObject>, painted: ReadonlyArray<number>): number =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    for (const number of painted) {
      try {
        paints.shadingPaint(pdfReference(number, 0), GRAY, undefined, undefined);
      } catch {
        // kept as failed
      }
    }
    return paints.keptBytes;
  });

// An axial shading, object 100, whose Function entry is `entry`.
const axial = (entry: string): TestObject => ({ number: 100, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${entry}>>` });

// A 4 by 3 pixel page at 72 pixels per inch, on which sh paints the clip 1 1 2 1: the pixels 5 and 6.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const CAP = 4_194_304;

// A document of `objects` whose page paints shading 100.
const pdf = (objects: ReadonlyArray<TestObject>): Uint8Array =>
  textPdfBytes({ pages: [{ content: '1 1 2 1 re W n /S1 sh', resources: '/Shading<</S1 100 0 R>>', entries: '/CropBox[0 0 4 3]' }], objects });

// Each pixel of the page that is not white, as its index and its RGBA, and the kind and reason of each warning other than the shading's own.
const outcome = (objects: ReadonlyArray<TestObject>) => {
  const page = renderPage(loadDocument(pdf(objects)), 0, { size: PPI_72 });
  return {
    drawn: Array.from({ length: page.width * page.height }, (_, pixel) => [pixel, ...page.rgba.subarray(pixel * 4, pixel * 4 + 4)]).filter(
      ([, red, green, blue]) => red !== 255 || green !== 255 || blue !== 255,
    ),
    warnings: page.warnings.filter(({ kind }) => kind !== 'shading-approximated').map(({ kind, reason }) => ({ kind, reason })),
  };
};
const DRAWN_BLACK = {
  drawn: [
    [5, 0, 0, 0, 255],
    [6, 0, 0, 0, 255],
  ],
  warnings: [],
};
const REFUSED = { drawn: [], warnings: [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }] };

// A sampled function, object 101, whose stream Filter is an empty array, so that its data is a view of the buffer that holds the whole file, with a string of `pad` bytes as object 102, which only makes the file longer.
const viewed = (pad: number): Array<TestObject> => [
  { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
  { number: 101, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter[]', '\u0000\u0000') },
  { number: 102, body: `(${'x'.repeat(pad)})` },
];
// Building it counts the stream's dictionary, 2,772 (352, its 7 keys at 64 and a byte for each of their 52 bytes, and 160 for each of its 12 values, each number in an array and the Filter array included), and 3,072 for the function object built, beside the length of the file; its outputs at 257 samples, 8 bytes each, count 2,056 with it.
const BEYOND_FILE = 2772 + 3072 + 2056;

describe("the bytes a shading's sampled function is counted as holding", () => {
  it('counts a stream whose Filter leaves its data a view of the whole file at the length of the file, drawing the shading at 4 MiB with its outputs and skipping it one byte more', () => {
    // A file of this size writes its offsets in as many digits as the one that counts 4 MiB does, so the padding that brings the count to 4 MiB is the difference from this one.
    const near = CAP - 10_000;
    const pad = near + CAP - BEYOND_FILE - pdf(viewed(near)).length;
    expect([pdf(viewed(pad)).length + BEYOND_FILE, pdf(viewed(pad + 1)).length + BEYOND_FILE]).toStrictEqual([CAP, CAP + 1]);
    expect([outcome(viewed(pad)), outcome(viewed(pad + 1))]).toStrictEqual([DRAWN_BLACK, REFUSED]);
  });
});

describe('the bytes a failed function is counted as holding', () => {
  // A shading whose Function is not a function the renderer reads, and one whose calculator program pushes 101 values, one more than a calculator stack holds.
  const unsupported = (shading: number): Array<TestObject> => [
    { ...axial(`${String(shading + 1)} 0 R`), number: shading },
    { number: shading + 1, body: '<</FunctionType 9>>' },
  ];
  const overflowing: Array<TestObject> = [
    axial('101 0 R'),
    { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{ ${'1 '.repeat(101)} }`) },
  ];

  it('keeps a function that cannot be built as its error, counted at 256 bytes', () => {
    expect([keptBytes(unsupported(100), [100]), keptBytes([...unsupported(100), ...unsupported(102)], [100, 102])]).toStrictEqual([256, 512]);
  });

  it('keeps a function whose evaluation fails as its error, counted at 256 bytes in place of the function it replaces', () => {
    expect(keptBytes(overflowing, [100])).toBe(256);
  });
});
