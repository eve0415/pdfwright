import type { RenderMemory } from '../renderMemory.ts';
import type { TestObject } from '@pdfwright/core/testing';

import { createBudget, deflateZlib, loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { CLEAR, grey, imageObject, PLACEHOLDER, renderImagePage, rgbaRows, streamObject } from '../../testing/imagePage.ts';
import { dcJpeg } from '../../testing/jpegFixture.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPageObserved } from '../renderPage.ts';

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

// Image `number` with the entries `dictionary` beside Type and Subtype, holding `data`, and the line of content that draws it through the matrix `matrix`.
const placed = (number: number, dictionary: string, data: Uint8Array, matrix: string): PlacedImage => ({
  object: { number, body: streamBody(`/Type/XObject/Subtype/Image${dictionary}`, latin1Text(data)) },
  line: `q ${matrix} cm /I${String(number)} Do Q`,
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

// What a page charges that draws one image of 33 by 1 samples of 8 bits in the device space `space`, each sample the components `sample`, unreduced over 33 by 2 points, so that its window holds 33 cells.
const uniformPage = (space: string, sample: ReadonlyArray<number>): Charged =>
  charged(
    imagesPage([
      placed(
        1000,
        `/Width 33/Height 1/ColorSpace/${space}/BitsPerComponent 8`,
        Uint8Array.from(Array.from({ length: 33 }, () => sample).flat()),
        '33 0 0 2 10 10',
      ),
    ]),
  );

// What a page charges that draws a DeviceGray image of 2 by 2 samples of 8 bits unreduced over 2 by 2 points, with a soft mask of 1 bit, object 1001, of `width` by 1 samples holding the byte `data`.
const maskedPage = (width: number, data: number): Charged =>
  charged(
    imagesPage(
      [placed(1000, '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 1001 0 R', Uint8Array.of(0x20, 0x60, 0xa0, 0xe0), '2 0 0 2 10 10')],
      [
        {
          number: 1001,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(width)}/Height 1/ColorSpace/DeviceGray/BitsPerComponent 1`,
            latin1Text(Uint8Array.of(data)),
          ),
        },
      ],
    ),
  );

// The 256 samples of an unfiltered DeviceGray image of 16 by 16 samples of 8 bits.
const rawSamples = (step: number): Uint8Array => Uint8Array.from({ length: 256 }, (_, index) => (index * step) % 256);

// What a page charges that draws a DeviceGray image of 16 by 16 samples of 8 bits, `image` with the entries `filter` beside them, over 2 by 2 points, with a soft mask of its size, object 1001, with the entries `maskEntries` beside them, whose data is `mask` followed by `extra` zero bytes.
const sameSizeMaskPage = (filter: string, image: Uint8Array, maskEntries: string, mask: Uint8Array, extra: number): Charged =>
  charged(
    imagesPage(
      [placed(1000, `/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8${filter}/SMask 1001 0 R`, image, '2 0 0 2 10 10')],
      [
        {
          number: 1001,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8${maskEntries}`,
            latin1Text(Uint8Array.from([...mask, ...Array.from({ length: extra }, () => 0)])),
          ),
        },
      ],
    ),
  );

// What a page charges that draws a DeviceGray image of 1 by 3 samples of 8 bits, 0x20, 0x90 and 0xE0 top to bottom, whose data `rows` is behind FlateDecode with Predictor `predictor` of one column (ISO 32000-1:2008, 7.4.4.4, Table 8), stored uncompressed so that its encoded length is the data's plus 11.
const predicted = (predictor: number, rows: ReadonlyArray<number>): Charged =>
  charged(
    imagesPage([
      placed(
        1000,
        `/Width 1/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor ${String(predictor)}/Columns 1>>`,
        deflateZlib(Uint8Array.from(rows), { level: 0 }),
        '1 0 0 3 10 10',
      ),
    ]),
  );

// What a page charges that draws `image` under an ExtGState whose ca is `alpha` (ISO 32000-1:2008, 11.6.4.4), the nonstroking alpha, which applies to images.
const alphaPage = (image: PlacedImage, alpha: number): Charged =>
  charged(pagePdf(`/XObject<</I1000 1000 0 R>>/ExtGState<</G0<</ca ${String(alpha)}>>>>`, `/G0 gs ${image.line}`, [image.object]));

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
    // For each image, 3,266.5 bytes:
    // - its object: 15 values and the 111 bytes from `1000 0 obj` to `stream`, 2,031, and its end, 7;
    // - its encoded data, 1 byte, and its one row, ROW_BYTES, 8;
    // - its row converter's table of 2^1 codes at CONVERSION_BYTES each, 64, and the two tint transform evaluations that build it, each 192 bytes and 96 for each of the four outputs, 1,152;
    // - 14 cells at one byte for every 4: the 4 pixels whose centres its coverage tests, the 4 pixels the clip is multiplied into, the 2 samples of its row and the 4 pixels the final pass samples, 3.5.
    // 34,732 + 1,000 × 3,266.5 = 3,301,232. Each image declares 1 byte of samples to the image budget.
    expect(charged(imagesPage(images, [space]))).toStrictEqual({ processed: 3_301_232, image: 1000, warnings: 0 });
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

  it('charges a three-component image its row cache, each colour its cache misses and three cells for each sample read, where one component converts its 2^8 codes', () => {
    // Every sample one colour, so that the one colour misses the cache once.
    const gray = uniformPage('DeviceGray', [0x5a]);
    const rgb = uniformPage('DeviceRGB', [0xd2, 0x41, 0x1e]);
    // The DeviceRGB image against the DeviceGray one:
    // - its object scans one byte less, /DeviceRGB against /DeviceGray, and its Length of 99 has as many digits as 33: -1;
    // - its encoded data is 99 bytes against 33: +66, which its declared samples add to the image budget too;
    // - its row converter charges its cache of rowCacheSlots(33 cells) = 128 slots, the power of two from 64 at least 2 × 33, at ROW_CACHE_SLOTS_PER_BYTE 64 slots a byte, 2, and its one colour at CONVERSION_BYTES, 32, where the DeviceGray converter charges its 2^8 codes at 32 each, 8,192: 34 - 8,192 = -8,158;
    // - its row's 33 samples are charged as 33 × 3 cells against 33 × 1. The page charges its cells in whole bytes at one for every 4, carrying the rest: the DeviceGray page's 66 pixels whose centres its coverage tests, 66 pixels the clip is multiplied into, 33 samples and 66 pixels the final pass samples, 231 cells, are charged 57 bytes, and the DeviceRGB page's 297 cells 74: +17.
    // -1 + 66 - 8,158 + 17 = -8,076.
    expect({ warnings: [gray.warnings, rgb.warnings], more: [rgb.processed - gray.processed, rgb.image - gray.image] }).toStrictEqual({
      warnings: [0, 0],
      more: [-8076, 66],
    });
  });

  it('charges each row of a soft mask of another size than its image a cell for each mask sample the window reads', () => {
    // Masks of 1 by 1 and 5 by 1 samples, one byte of data each.
    const one = maskedPage(1, 0x80);
    const five = maskedPage(5, 0xa8);
    // Over 2 points the mask has min(1, 2) = 1 column of cells for 1 sample, or min(5, 2) = 2 columns for 5 samples, and the window of either covers every cell, so its one row reads 1 sample or ceil(2 × 5 / 2) - 0 = 5, which it is charged as cells.
    // Everything else, the objects' lengths, the data and the declared size of one byte, is the same. The page charges its cells in whole bytes at one for every 4, carrying the rest: 4 pixels whose centres the coverage tests, 4 pixels the clip is multiplied into, 2 rows of 2 image samples and 4 pixels the final pass samples, with the 1-sample mask's 1 cell 17 cells, charged 4 bytes, and with the 5-sample mask's 5 cells 21, charged 5.
    expect({ warnings: [one.warnings, five.warnings], more: [five.processed - one.processed, five.image - one.image] }).toStrictEqual({
      warnings: [0, 0],
      more: [1, 0],
    });
  });

  it('charges the encoded bytes of a soft mask of its image size once, whether it is read in step with the image or reduced apart from the rows of a JPEG decoded at an eighth', () => {
    // A grey baseline JPEG of 16 by 16 samples, 2 by 2 data units, drawn over 2 by 2 pixels: each of its 2 by 2 cells spans 8 samples, so it is decoded at an eighth of its size, 2 by 2 samples, and its unfiltered mask of 16 by 16 is reduced onto a grid of its own.
    const jpeg = dcJpeg({ width: 16, height: 16, differences: [20, -35, 50, -12] });
    // An unfiltered image, whose rows the mask is read in step with.
    const raw = rawSamples(13);
    const [jpegShort, jpegLong, rawShort, rawLong] = [
      sameSizeMaskPage('/Filter/DCTDecode', jpeg, '', rawSamples(7), 0),
      sameSizeMaskPage('/Filter/DCTDecode', jpeg, '', rawSamples(7), 40),
      sameSizeMaskPage('', raw, '', rawSamples(7), 0),
      sameSizeMaskPage('', raw, '', rawSamples(7), 40),
    ];
    // The 40 bytes past the mask's last row are never cut into rows, and its Length of 296 has as many digits as 256, so only its encoded bytes, charged once as the mask is opened, differ: 40 either way; the declared samples are the same.
    expect({
      warnings: [jpegShort, jpegLong, rawShort, rawLong].map(({ warnings }) => warnings),
      more: [
        jpegLong.processed - jpegShort.processed,
        jpegLong.image - jpegShort.image,
        rawLong.processed - rawShort.processed,
        rawLong.image - rawShort.image,
      ],
    }).toStrictEqual({
      warnings: [0, 0, 0, 0],
      more: [40, 0, 40, 0],
    });
  });

  it('reads and charges twice a JPEG soft mask with a Matte whose frame parts from its image, once at full scale beside the image and once at an eighth on its own grid', () => {
    // A grey baseline JPEG of 32 by 32 samples, 4 by 4 data units, as the soft mask of an unfiltered image, both declared 16 by 16 and drawn over 2 by 2 pixels.
    const mask = dcJpeg({ width: 32, height: 32, differences: Array.from({ length: 16 }, (_, index) => ((index * 37) % 61) - 30) });
    const page = (matte: string, extra: number): Charged => sameSizeMaskPage('', rawSamples(13), `/Filter/DCTDecode${matte}`, mask, extra);
    const [mattedShort, mattedLong, plainShort, plainLong] = [page('/Matte[0.5]', 0), page('/Matte[0.5]', 40), page('', 0), page('', 40)];
    // With a Matte the mask is opened at full scale to be read in step with the image, its frame of 32 by 32 parts from the image's 16 by 16 rows, and it is opened again where its 2 by 2 cells allow an eighth of its size: its encoded bytes, 40 more past its EOI marker, which the JPEG decoder ignores, and a Length of 209 with as many digits as 169, are charged at each opening, 80. Without a Matte it is opened once, at an eighth, 40.
    expect({
      warnings: [mattedShort, mattedLong, plainShort, plainLong].map(({ warnings }) => warnings),
      more: [mattedLong.processed - mattedShort.processed, plainLong.processed - plainShort.processed],
    }).toStrictEqual({
      warnings: [0, 0, 0, 0],
      more: [80, 40],
    });
  });

  it('opens once a soft mask with a Matte that is read in step with its image or is not a JPEG', () => {
    // A grey baseline JPEG mask of 16 by 16 samples with a Matte beside an unfiltered image of 16 by 16, both drawn over 2 by 2 pixels: opened at full scale for its Matte, its rows are the image's, and it is read in step with them.
    const jpegMask = dcJpeg({ width: 16, height: 16, differences: [20, -35, 50, -12] });
    const inStep = (extra: number): Charged => sameSizeMaskPage('', rawSamples(13), '/Filter/DCTDecode/Matte[0.5]', jpegMask, extra);
    // An unfiltered mask with a Matte beside a grey baseline JPEG of 32 by 32 samples declared 16 by 16: the image is decoded at full scale for the Matte, its 32 by 32 rows part from the mask's 16 by 16, and the mask, at the one scale it has, is reduced onto a grid of its own.
    const jpegImage = dcJpeg({ width: 32, height: 32, differences: Array.from({ length: 16 }, (_, index) => ((index * 37) % 61) - 30) });
    const apart = (extra: number): Charged => sameSizeMaskPage('/Filter/DCTDecode', jpegImage, '/Matte[0.5]', rawSamples(7), extra);
    const [inStepShort, inStepLong, apartShort, apartLong] = [inStep(0), inStep(40), apart(0), apart(40)];
    // 40 bytes more past the JPEG mask's EOI marker, a Length of 197 against 157, and past the unfiltered mask's last row, a Length of 296 against 256, are charged at the one opening of each: 40 and 40.
    expect({
      warnings: [inStepShort, inStepLong, apartShort, apartLong].map(({ warnings }) => warnings),
      more: [inStepLong.processed - inStepShort.processed, apartLong.processed - apartShort.processed],
    }).toStrictEqual({
      warnings: [0, 0, 0, 0],
      more: [40, 40],
    });
  });

  it('charges each row a TIFF predictor undoes before undoing it', () => {
    // Predictor 2 of one sample a row predicts nothing from the left, so the data is the same as with Predictor 1, and so is every byte of the object.
    const unpredicted = predicted(1, [0x20, 0x90, 0xe0]);
    const tiff = predicted(2, [0x20, 0x90, 0xe0]);
    // Each of its 3 rows is charged PREDICTOR_ROW_BYTES, 8, and undoing it charges its 1 byte of output: 3 × (8 + 1) = 27.
    expect({ warnings: tiff.warnings, more: [tiff.processed - unpredicted.processed, tiff.image - unpredicted.image] }).toStrictEqual({
      warnings: 0,
      more: [27, 0],
    });
  });

  it('charges each row a PNG predictor undoes before undoing it', () => {
    // Predictor 12, PNG Up on every row: each row is a tag byte 2 and its sample less the one above, 0x20, 0x90 - 0x20 = 0x70 and 0xE0 - 0x90 = 0x50.
    const unpredicted = predicted(1, [0x20, 0x90, 0xe0]);
    const png = predicted(12, [2, 0x20, 2, 0x70, 2, 0x50]);
    // Against Predictor 1:
    // - its object scans one byte more, 12 against 1, and its Length of 6 + 11 = 17 has as many digits as 14: +1;
    // - its encoded data is 3 bytes longer: +3, and inflating it charges its 3 tag bytes of output more: +3;
    // - each of its 3 rows is charged PREDICTOR_ROW_BYTES, 8: +24;
    // - each row is undone as the second record of a pair of 2 tagged rows of 1 sample, 4 bytes, whose output of 4 - 2 = 2 bytes is charged: +6.
    // 1 + 3 + 3 + 24 + 6 = 37; the declared samples are 3 bytes either way.
    expect({ warnings: png.warnings, more: [png.processed - unpredicted.processed, png.image - unpredicted.image] }).toStrictEqual({
      warnings: 0,
      more: [37, 0],
    });
  });

  it('charges an image painted at fill alpha 0 nothing for its data and gives no warning for it, whatever its filter', () => {
    const oneBit = imageAt(1000, '/DeviceGray', 1, Uint8Array.of(0x80), 10, 10);
    const eightBit = imageAt(1000, '/DeviceGray', 8, Uint8Array.of(0xc8, 0x37), 10, 10);
    const jpx = placed(1000, '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', Uint8Array.of(0, 0, 0, 0x0c), '2 0 0 2 10 10');
    // At alpha 1 the 8-bit image charges 254 × 32 + 1 more than the 1-bit one and declares one sample byte more, as above, and the JPXDecode image is drawn as the placeholder with one warning.
    // At alpha 0 neither data nor samples are read: the two objects scan the same bytes, so they charge the same and declare nothing, and the JPXDecode image is not warned of.
    const opaqueOne = alphaPage(oneBit, 1);
    const opaqueEight = alphaPage(eightBit, 1);
    const clearOne = alphaPage(oneBit, 0);
    const clearEight = alphaPage(eightBit, 0);
    const opaque = [opaqueOne, opaqueEight, alphaPage(jpx, 1)];
    const clear = [clearOne, clearEight, alphaPage(jpx, 0)];
    expect({
      warnings: [...opaque, ...clear].map(({ warnings }) => warnings),
      image: clear.map(({ image }) => image),
      more: [opaqueEight.processed - opaqueOne.processed, clearEight.processed - clearOne.processed],
    }).toStrictEqual({
      warnings: [0, 0, 1, 0, 0, 0],
      image: [0, 0, 0],
      more: [254 * 32 + 1, 0],
    });
  });
});

// A DeviceGray image of 64 by 2 samples of 8 bits, sample (x, y) 0x10 + 3x + 0x30y, with a soft mask of its size of 1 bit whose rows are the bytes of MASK, 8 a row, drawn unreduced over a page of 64 by 2 points under `maxRenderBytes`, wide enough that the image's buffers hold more than computing its coverage does.
const level = (x: number, y: number): number => 0x10 + 3 * x + 0x30 * y;
const MASK = [0xf0, 0xcc, 0xaa, 0x0f, 0xff, 0x00, 0x81, 0x3c, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe];
const maskBit = (x: number, y: number): number => ((MASK[y * 8 + Math.floor(x / 8)] ?? 0) >> (7 - (x % 8))) & 1;
const drawMasked = (maxRenderBytes: number) =>
  renderImagePage({
    width: 64,
    height: 2,
    content: '64 0 0 2 0 0 cm /Im1 Do',
    objects: [
      imageObject(
        100,
        '/Width 64/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
        Uint8Array.from({ length: 128 }, (_, index) => level(index % 64, Math.floor(index / 64))),
      ),
      streamObject(101, '/Type/XObject/Subtype/Image/Width 64/Height 2/ColorSpace/DeviceGray/BitsPerComponent 1', Uint8Array.from(MASK)),
    ],
    render: { maxRenderBytes },
  });

describe('the render memory of an image with a soft mask of its size', () => {
  // What drawImage.ts holds at once while it composites the image, one reservation a line. The grid has min(64, ceil(1 / (1 / 64))) = 64 columns and min(2, ceil(1 / (1 / 2))) = 2 rows of cells, and the window, from the cell before the first pixel centre to the one after the last, clamped, is all 128 cells; it overlaps all 64 samples of a row.
  // The coverage of the unit square holds one byte for each of the 128 pixels of its band: 128.
  // The colour plane holds 4 bytes for each of the 128 window cells: 512.
  // BoxReducer.bytes(64 cells, 1 channel) is 3 × 64 × (1 + 1) × 8 + 64 × (1 + 1): 3,200.
  // The samples the window reads, as codes, sRGB and alpha, take 64 × (1 + 8): 576.
  // The image's row being cut and the row yielded take 2 × 64: 128.
  // The conversion row takes 64 cells × 4: 256.
  // The mask read row by row beside the image takes the alpha of the 64 samples the window reads, 64, and its row being cut and the row yielded, 2 × 8 bytes of 1-bit samples: 80.
  // The composite row takes 64 pixels × 4: 256.
  // 128 + 512 + 3,200 + 576 + 128 + 256 + 80 + 256 = 5,136.
  const PEAK = 5136;

  it('draws the image with maxRenderBytes at the bytes it holds, the mask rows among them', () => {
    // Each pixel centre falls on its own cell, drawn in its sample's grey where its mask bit is 1 and left undrawn where it is 0 (ISO 32000-1:2008, 11.6.5.3).
    const page = drawMasked(PEAK);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(...Array.from({ length: 2 }, (_, y) => Array.from({ length: 64 }, (__, x) => (maskBit(x, y) === 1 ? grey(level(x, y)) : CLEAR)))),
      warnings: [],
    });
  });

  it('draws the placeholder with image-over-limit for max-render-bytes one byte under them', () => {
    const page = drawMasked(PEAK - 1);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(...Array.from({ length: 2 }, () => Array.from({ length: 64 }, () => PLACEHOLDER))),
      warnings: [expect.objectContaining({ kind: 'image-over-limit', reason: 'max-render-bytes' })],
    });
  });
});

// A DeviceGray image of 64 by 2 samples of 8 bits, sample (x, y) as `level` gives it, with a soft mask of 32 by 1 samples of 1 bit, another size than the image, whose bits are those of OTHER_MASK, drawn unreduced over a page of 64 by 2 points under `maxRenderBytes`, with the render memory of the call.
const OTHER_MASK = [0xb4, 0x1e, 0xc9, 0x6a];
const otherMaskBit = (x: number): number => ((OTHER_MASK[Math.floor(x / 16)] ?? 0) >> (7 - (Math.floor(x / 2) % 8))) & 1;
const drawOtherMask = (maxRenderBytes: number) => {
  const memories: Array<RenderMemory> = [];
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '64 0 0 2 0 0 cm /Im1 Do', resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 64 2]' }],
      objects: [
        imageObject(
          100,
          '/Width 64/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
          Uint8Array.from({ length: 128 }, (_, index) => level(index % 64, Math.floor(index / 64))),
        ),
        streamObject(101, '/Type/XObject/Subtype/Image/Width 32/Height 1/ColorSpace/DeviceGray/BitsPerComponent 1', Uint8Array.from(OTHER_MASK)),
      ],
    }),
  );
  const page = renderPageObserved(document, 0, { size: PPI_72, background: 'transparent', maxRenderBytes }, memory => {
    memories.push(memory);
  });
  expect(memories).toHaveLength(1);
  return { rgba: [...page.rgba], warnings: page.warnings, peak: memories[0]?.peakBytes, used: memories[0]?.usedBytes };
};

describe('the render memory of an image with a soft mask of another size', () => {
  // What drawImage.ts holds at once while it composites the image, one reservation a line. The image's grid is 64 by 2 cells, its window all 128 of them, and it reads all 64 samples of a row; the mask's grid has min(32, ceil(1 / (1 / 64))) = 32 columns and min(1, ceil(1 / (1 / 2))) = 1 row of cells, its window all 32 of them.
  // The coverage of the unit square, one byte for each of the 128 pixels of its band: 128.
  // The colour plane, 4 bytes for each of the 128 window cells: 512.
  // The image's reading: BoxReducer.bytes(64 cells, 1 channel), 3 × 64 × 2 × 8 + 64 × 2 = 3,200, its 64 samples as codes, sRGB and alpha, 64 × 9 = 576, and its row being cut and the row yielded, 2 × 64 = 128: 3,904.
  // The conversion row, 64 cells × 4: 256.
  // The mask's plane, one byte for each of its 32 window cells: 32.
  // The mask's reading: BoxReducer.bytes(32 cells, 1 channel), 3 × 32 × 2 × 8 + 32 × 2 = 1,600, its 32 samples, 32 × 9 = 288, and its row being cut and the row yielded, 2 × 4 bytes of 1-bit samples: 1,896.
  // The composite row, 64 pixels × 4: 256.
  // 128 + 512 + 3,904 + 256 + 32 + 1,896 + 256 = 6,984.
  const PEAK = 6984;

  it('draws the image with maxRenderBytes at the bytes it holds, the mask grid among them, and holds none after the call', () => {
    // The mask enlarges each of its samples over two columns, by the nearest sample: a pixel is drawn in its sample's grey where the mask bit for its column is 1 and left undrawn where it is 0 (ISO 32000-1:2008, 11.6.5.3).
    expect(drawOtherMask(PEAK)).toStrictEqual({
      rgba: rgbaRows(...Array.from({ length: 2 }, (_, y) => Array.from({ length: 64 }, (__, x) => (otherMaskBit(x) === 1 ? grey(level(x, y)) : CLEAR)))),
      warnings: [],
      peak: PEAK,
      used: 0,
    });
  });

  it('draws the placeholder with image-over-limit for max-render-bytes one byte under them, and holds none after the call', () => {
    const ANY_PEAK: unknown = expect.any(Number);
    expect(drawOtherMask(PEAK - 1)).toStrictEqual({
      rgba: rgbaRows(...Array.from({ length: 2 }, () => Array.from({ length: 64 }, () => PLACEHOLDER))),
      warnings: [expect.objectContaining({ kind: 'image-over-limit', reason: 'max-render-bytes' })],
      peak: ANY_PEAK,
      used: 0,
    });
  });
});
