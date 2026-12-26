import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../../colorConvert/convertToCmyk.ts';
import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { decodeJpegRows } from '../../jpeg/decodeJpeg.ts';
import { imageObject, PLACEHOLDER, streamObject } from '../../testing/imagePage.ts';
import { DC_CATEGORIES, dcBits, dcJpeg, entropyBytes, jpeg, Q_EIGHT, sof, sos } from '../../testing/jpegFixture.ts';
import { latin1Text } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// 2 by 2 RGB samples: red, green, blue and orange.
const SAMPLES = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 200, 100, 50);
const IMAGE = '/Width 2/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8';
const MASK_ENTRIES = '/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8';
const JPEG = dcJpeg({ width: 8, height: 8, sampling: [0x11, 0x11, 0x11], differences: [40, -30, 25] });

// JPEG as a progressive frame (SOF2) with one interleaved DC first scan (ITU-T T.81 (1992), G.1.2.1), which keeps 128 bytes of coefficients for its one data unit of each component until its rows are read.
const JPEG_COMPONENTS = [1, 2, 3];
const PROGRESSIVE = jpeg(
  [
    Q_EIGHT,
    DC_CATEGORIES,
    sof({ height: 8, width: 8, components: JPEG_COMPONENTS.map(id => [id, 0x11, 0]), marker: 0xc2 }),
    sos(
      JPEG_COMPONENTS.map(id => [id, 0x00]),
      [0, 0, 0],
    ),
  ],
  entropyBytes([40, -30, 25].map(dcBits).join('')),
);
const JPEG_IMAGE = '/Width 8/Height 8/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode';
const inlineJpeg = (data: Uint8Array): string => `2 0 0 2 0 0 cm BI /W 8 /H 8 /CS /RGB /BPC 8 /F /DCT ID ${latin1Text(data)} EI`;

// A page of 2 by 2 points that runs `content` with `objects`, its RGB converted to CMYK.
const converted = (objects: ReadonlyArray<TestObject>, content = '2 0 0 2 0 0 cm /Im1 Do'): LoadedDocument => {
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 2 2]' }], objects }));
  convertToCmyk(document, {
    sourceRgbProfile: srgbBytes,
    outputProfile: fograBytes,
    outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    compressedRgbImages: 'transcode',
  });
  return document;
};

const render = (document: LoadedDocument, options: RenderPageOptions = {}): RenderedPage =>
  renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent', ...options });

const shown = ({ rgba, warnings }: RenderedPage) => ({ rgba: [...rgba], warnings });

// An image of `width` by `height` samples of one colour, whose data deflates to about a thousandth of its size.
const flat = (height: number, width = 1000): LoadedDocument =>
  converted([
    imageObject(
      100,
      `/Width ${String(width)}/Height ${String(height)}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode`,
      deflateZlib(new Uint8Array(3 * width * height)),
    ),
  ]);
const spent = (document: LoadedDocument): number => {
  const budget = createBudget([document]);
  budget.run(() => render(document));
  return budget.processedBytes.spent;
};

// The least maxRenderBytes under which the page is drawn without a warning.
const leastRenderBytes = (document: LoadedDocument): number => {
  let refused = 0;
  let least = 1_048_576;
  while (refused + 1 < least) {
    const middle = Math.floor((refused + least) / 2);
    if (render(document, { maxRenderBytes: middle }).warnings.length === 0) {
      least = middle;
    } else {
      refused = middle;
    }
  }
  return least;
};

describe('an image a colour conversion made, drawn before the document is saved', () => {
  it.each<{ readonly image: string; readonly objects: ReadonlyArray<TestObject>; readonly content?: string }>([
    { image: 'an image', objects: [imageObject(100, IMAGE, SAMPLES)] },
    { image: 'an image drawn twice', objects: [imageObject(100, IMAGE, SAMPLES)], content: 'q 1 0 0 1 0 0 cm /Im1 Do Q q 1 0 0 1 1 1 cm /Im1 Do Q' },
    // The conversion replaces a colour key by a stencil mask it makes too.
    { image: 'an image with a colour key', objects: [imageObject(100, `${IMAGE}/Mask[0 0 255 255 0 0]`, SAMPLES)] },
    {
      image: 'an image with a soft mask that has a Matte',
      objects: [imageObject(100, `${IMAGE}/SMask 101 0 R`, SAMPLES), streamObject(101, `${MASK_ENTRIES}/Matte[0 0 0]`, Uint8Array.of(255, 128, 200, 60))],
    },
    { image: 'a JPEG', objects: [imageObject(100, JPEG_IMAGE, JPEG)] },
    { image: 'an inline JPEG', objects: [], content: inlineJpeg(JPEG) },
  ])('is drawn as it is once saved and loaded: $image', ({ objects, content }) => {
    const document = converted(objects, content);
    const unsaved = shown(render(document));
    const saved = shown(render(loadDocument(document.save().toBytes())));
    expect(unsaved).toStrictEqual(saved);
    expect(unsaved.warnings).toStrictEqual([]);
    expect(unsaved.rgba.slice(0, 4)).not.toStrictEqual([...PLACEHOLDER]);
  });

  it('charges the samples the conversion reads again beside what drawing the saved image charges', () => {
    // 100 rows more are 300,000 bytes of RGB more, read again to make 400,000 bytes of CMYK, which drawing the saved image charges too.
    const saved = (height: number): LoadedDocument => loadDocument(flat(height).save().toBytes());
    const more = spent(flat(300)) - spent(flat(200)) - (spent(saved(300)) - spent(saved(200)));
    expect(Math.abs(more - 300_000)).toBeLessThan(1000);
  });

  it('reserves 6 bytes for each byte of samples its encoder gathers, 1 MiB of them at most, and draws the placeholder where that does not fit', () => {
    // Images 100 samples wide, 400 bytes a row in CMYK, that differ in their height alone, so that what else is held while each is drawn is the same.
    const low = flat(10, 100);
    const least = leastRenderBytes(low);
    const reasons = (height: number, maxRenderBytes: number) =>
      render(flat(height, 100), { maxRenderBytes }).warnings.map(({ kind, reason }) => [kind, reason]);
    const eleven = least + 6 * 400;
    const most = least + 6 * (1_048_576 - 4000);
    expect([reasons(11, eleven), reasons(11, eleven - 1), reasons(3000, most), reasons(3000, most - 1)]).toStrictEqual([
      [],
      [['image-over-limit', 'max-render-bytes']],
      [],
      [['image-over-limit', 'max-render-bytes']],
    ]);
  });

  // Three data units of 128 bytes each; the stencil mask made from a colour key decodes the JPEG for itself, under the same limit.
  it.each<{ readonly image: string; readonly objects: ReadonlyArray<TestObject>; readonly content?: string }>([
    { image: 'an image', objects: [imageObject(100, JPEG_IMAGE, PROGRESSIVE)] },
    { image: 'an image with a colour key', objects: [imageObject(100, `${JPEG_IMAGE}/Mask[0 1 0 1 0 1]`, PROGRESSIVE)] },
    { image: 'an inline image', objects: [], content: inlineJpeg(PROGRESSIVE) },
  ])('draws a progressive JPEG with maxCoefficientBytes at its 384 coefficient bytes and the placeholder one below: $image', ({ objects, content }) => {
    const document = converted(objects, content);
    const under = (maxCoefficientBytes: number) => {
      const { rgba, warnings } = render(document, { maxCoefficientBytes });
      return { placeholder: [...rgba.subarray(0, 4)].join() === PLACEHOLDER.join(), warnings: warnings.map(({ kind, reason }) => [kind, reason]) };
    };
    expect([under(384), under(383)]).toStrictEqual([
      { placeholder: false, warnings: [] },
      { placeholder: true, warnings: [['image-over-limit', 'max-coefficient-bytes']] },
    ]);
  });

  it('reserves the row of blocks the source JPEG is decoded in, beside what its encoder gathers', () => {
    // Both images convert to the same 256 bytes of CMYK, so that only the decoding of the source differs.
    const samples = converted([imageObject(100, '/Width 8/Height 8/ColorSpace/DeviceRGB/BitsPerComponent 8', new Uint8Array(192))]);
    const band = decodeJpegRows(JPEG).bandBytes;
    expect(band).toBeGreaterThan(0);
    expect(leastRenderBytes(converted([imageObject(100, JPEG_IMAGE, JPEG)])) - leastRenderBytes(samples)).toBe(band);
  });
});
