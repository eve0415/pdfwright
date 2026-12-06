import type { TestObject } from '@pdfwright/core/testing';

import { createBudget, loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

// Drawn at 72 pixels per inch, each point is one pixel.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A one-page PDF 100 by 70 points: catalog 1, page tree 2, page 3 with content stream 4, then `objects`.
const pagePdf = (resources: string, content: string, objects: ReadonlyArray<TestObject>): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 70]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

interface Charged {
  readonly processed: number;
  readonly image: number;
  readonly warnings: number;
}

// The processed bytes and image bytes renderPage charges a budget for the first page of `bytes`, and the count of the warnings it gives.
const charged = (bytes: Uint8Array<ArrayBuffer>): Charged => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const { warnings } = budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return { processed: budget.processedBytes.spent, image: budget.imageBytes.spent, warnings: warnings.length };
};

interface PlacedImage {
  readonly object: TestObject;
  readonly line: string;
}

// Image `number`, 2 by 1 samples of `bits` bits in colour space `space` holding `data`, and the line of content that draws it over 2 by 2 points at (x, y).
const imageAt = (number: number, space: string, bits: number, data: Uint8Array, x: number, y: number): PlacedImage => ({
  object: { number, body: streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace ${space}/BitsPerComponent ${String(bits)}`, latin1Text(data)) },
  line: `q 2 0 0 2 ${String(x)} ${String(y)} cm /I${String(number)} Do Q`,
});

// A page that draws `images`, each listed in the page's XObject resources as /I and its object number, with `objects` beside them.
const imagesPage = (images: ReadonlyArray<PlacedImage>, objects: ReadonlyArray<TestObject> = []): Uint8Array<ArrayBuffer> =>
  pagePdf(
    `/XObject<<${images.map(({ object }) => `/I${String(object.number)} ${String(object.number)} 0 R`).join('')}>>`,
    images.map(({ line }) => line).join('\n'),
    [...objects, ...images.map(({ object }) => object)],
  );

// What a page charges that draws one DeviceGray image of 2 by 1 samples of `bits` bits holding `data`, unreduced over 2 by 2 points.
const grayPage = (bits: number, data: Uint8Array): Charged => charged(imagesPage([imageAt(1000, '/DeviceGray', bits, data, 10, 10)]));

describe('the charges of images', () => {
  it('charges 1,000 Separation images the sum of what each image charges and what the page charges once', () => {
    // A Separation space whose tint transform is a Type 2 function into DeviceCMYK, object 5, shared by every image so that it is resolved once.
    const space: TestObject = { number: 5, body: '[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1>>]' };
    // Images 1000 to 1999, each 2 by 1 samples of 1 bit, the first sample set in the even ones and the second in the odd ones, drawn unreduced over 2 by 2 points on a grid of 40 by 25 from (10, 10), so that every image object and every line of content has the same length.
    const images = Array.from({ length: 1000 }, (_, index) =>
      imageAt(1000 + index, '5 0 R', 1, Uint8Array.of(index % 2 === 0 ? 0x80 : 0x40), 10 + (index % 40) * 2, 10 + Math.floor(index / 40) * 2),
    );
    // A parse charges 128 bytes for each value and key it reads and one for each byte it scans, and a stream object's end, the line feed and `endobj` after `endstream`, 7 bytes more.
    // Once for the page, 34,732 bytes:
    // - the content stream's object, `<</Length 30999>>`: 3 values and the 32 bytes from `4 0 obj` to `stream`, 416, and its end, 7;
    // - the content stream's data, 1,000 lines of 30 bytes and 999 line feeds, 30,999;
    // - the Separation space, object 5: 25 values and the 109 bytes from `5 0 obj` to `endobj`, 3,309, and building its tint transform, 1.
    // For each image, 3,339.5 bytes:
    // - its object: 15 values and the 111 bytes from `1000 0 obj` to `stream`, 2,031, and its end, 7;
    // - its encoded data, 1 byte, and its one row, ROW_BYTES, 8;
    // - its row converter's table of 2^1 codes at CONVERSION_BYTES each, 64, and the two tint transform evaluations that build it, each 192 bytes and 96 for each of the four outputs, 1,152;
    // - the coverage of its unit square: 4 segments flattened at 16 bytes each, 64, and 9 steps of the coverage mode test, 9;
    // - 14 cells at one byte for every 4: the 4 pixels of its coverage, the 4 cells the scan converter sweeps, the 2 samples of its row and the 4 pixels the final pass samples, 3.5.
    // 34,732 + 1,000 × 3,339.5 = 3,374,232. Each image declares 1 byte of samples to the image budget.
    expect(charged(imagesPage(images, [space]))).toStrictEqual({ processed: 3_374_232, image: 1000, warnings: 0 });
  });

  it('converts the 2^n codes of one component drawn unreduced as its row converter is built', () => {
    // At 1, 2 and 4 bits both samples pack into one byte, at 8 bits into two.
    const oneBit = grayPage(1, Uint8Array.of(0x80));
    const others = [grayPage(2, Uint8Array.of(0x90)), grayPage(4, Uint8Array.of(0xc3)), grayPage(8, Uint8Array.of(0xc8, 0x37))];
    // Each depth's table charges 32 bytes for each of its 2^n codes beyond the 1-bit image's 2: 2, 14 and 254 codes more; the 8-bit image reads one encoded byte and declares one sample byte more.
    expect({
      warnings: [oneBit, ...others].map(({ warnings }) => warnings),
      more: others.map(({ processed, image }) => [processed - oneBit.processed, image - oneBit.image]),
    }).toStrictEqual({
      warnings: [0, 0, 0, 0],
      more: [
        [2 * 32, 0],
        [14 * 32, 0],
        [254 * 32 + 1, 1],
      ],
    });
  });
});
