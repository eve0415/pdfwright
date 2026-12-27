import type { LoadOptions } from '../../document/loadDocument.ts';
import type { Rgba } from '../../testing/imagePage.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { CLEAR, grey, imageObject, lzwLiterals, PLACEHOLDER, renderImagePage, rgbaRows, streamObject } from '../../testing/imagePage.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, dht, entropyBytes, jpeg, Q_EIGHT, sof, sos } from '../../testing/jpegFixture.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

// Every page here is drawn at 72 pixels per inch on a transparent background, so that one point is one pixel and a pixel an opaque image covers whole holds the image's colour as drawn.

/** The warning of image /Im1, object 100, drawn as the placeholder past the limit `reason`. */
interface OverLimitWarning {
  readonly kind: 'image-over-limit';
  readonly detail: unknown;
  readonly reason: string;
}

const overLimit = (reason: string): OverLimitWarning => {
  const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is not drawn: /u);
  return { kind: 'image-over-limit', detail, reason };
};

// Eight rows of two pixels, the greys `left` and `right`.
const eightRows = (left: number, right: number): Array<Array<Rgba>> => Array.from({ length: 8 }, () => [grey(left), grey(right)]);

const filled = (width: number, height: number, pixel: Rgba): Array<number> =>
  rgbaRows(...Array.from({ length: height }, () => Array.from({ length: width }, () => pixel)));

// 16 by 16 grey samples in four data units whose DC differences 3, −5, 10 and 1 make them 131, 126 over 136, 137 (ITU-T T.81 (1992), F.1.2.1).
const DIFFERENCES = [3, -5, 10, 1];

// The same samples as a progressive frame (SOF2) with one DC first scan (G.1.2.1), which keeps the coefficients of every data unit until the scan ends: 128 bytes for each of the four data units at full scale, 2 at an eighth.
const PROGRESSIVE = jpeg(
  [Q_EIGHT, DC_CATEGORIES, sof({ height: 16, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
  entropyBytes(DIFFERENCES.map(dcBits).join('')),
);

const QUARTERS = rgbaRows(
  [grey(131), grey(131), grey(126), grey(126)],
  [grey(131), grey(131), grey(126), grey(126)],
  [grey(136), grey(136), grey(137), grey(137)],
  [grey(136), grey(136), grey(137), grey(137)],
);

const JPEG_IMAGE = '/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode';

// The same samples as a baseline frame in one scan, which keeps no coefficients.
const BASELINE = dcJpeg({ width: 16, height: 16, differences: DIFFERENCES });

// At its size, moved 6 points left and down, the image shows its samples from column 6 to 9 and row 6 to 9 on a 4 by 4 page, where the four data units meet.
const AT_SIZE = '16 0 0 16 -6 -6 cm /Im1 Do';

// Image /Im1, the 16 by 16 grey JPEG `data`, drawn by `content` on a page of `size` by `size` points.
const drawJpeg = (size: number, content: string, data: Uint8Array, options: { readonly render?: RenderPageOptions; readonly load?: LoadOptions }) =>
  renderImagePage({ width: size, height: size, content, objects: [imageObject(100, JPEG_IMAGE, data)], ...options });

describe('the coefficients of one JPEG', () => {
  describe('drawn at its size', () => {
    it('decodes at full scale with maxCoefficientBytes at its 512 coefficient bytes', () => {
      const page = drawJpeg(4, AT_SIZE, PROGRESSIVE, { render: { maxCoefficientBytes: 512 } });
      expect([...page.rgba]).toStrictEqual(QUARTERS);
      expect(page.warnings).toStrictEqual([]);
    });

    it('draws the placeholder one byte under them', () => {
      const page = drawJpeg(4, AT_SIZE, PROGRESSIVE, { render: { maxCoefficientBytes: 511 } });
      expect([...page.rgba]).toStrictEqual(filled(4, 4, PLACEHOLDER));
      expect(page.warnings).toStrictEqual([overLimit('max-coefficient-bytes')]);
    });
  });

  describe('drawn reduced eightfold', () => {
    // 16 by 16 samples into 2 by 2 pixels: min(16, ceil(1 / (1 / 2))) = 2 cells along each axis and 2 × 8 ≤ 16, so the JPEG is decoded at an eighth of its size, one sample for each data unit, and each pixel centre falls on one of them.
    // At full scale its 512 coefficient bytes would pass either limit below.
    it('decodes at an eighth of its size with maxCoefficientBytes at its 8 coefficient bytes there', () => {
      const page = drawJpeg(2, '2 0 0 2 0 0 cm /Im1 Do', PROGRESSIVE, { render: { maxCoefficientBytes: 8 } });
      expect([...page.rgba]).toStrictEqual(rgbaRows([grey(131), grey(126)], [grey(136), grey(137)]));
      expect(page.warnings).toStrictEqual([]);
    });

    it('draws the placeholder one byte under them', () => {
      const page = drawJpeg(2, '2 0 0 2 0 0 cm /Im1 Do', PROGRESSIVE, { render: { maxCoefficientBytes: 7 } });
      expect([...page.rgba]).toStrictEqual(filled(2, 2, PLACEHOLDER));
      expect(page.warnings).toStrictEqual([overLimit('max-coefficient-bytes')]);
    });

    // 0 2 -2 0 2 0 cm turns the image a quarter turn: its sample columns run up the page and its rows from left to right, so that each axis takes its cells from the other device axis, 2 of them, and it is decoded at an eighth.
    // The top device row shows the right column, 126 over 137, and the bottom one the left column, 131 over 136, each with its top sample on the left.
    it('decodes it turned a quarter turn at an eighth of its size with maxCoefficientBytes at its 8 coefficient bytes there', () => {
      const page = drawJpeg(2, '0 2 -2 0 2 0 cm /Im1 Do', PROGRESSIVE, { render: { maxCoefficientBytes: 8 } });
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: rgbaRows([grey(126), grey(137)], [grey(131), grey(136)]),
        warnings: [],
      });
    });
  });

  describe('drawn reduced eightfold onto a grid that is not square', () => {
    // 32 by 16 grey samples, 4 by 2 data units in one DC first scan, whose differences make them 131, 126, 136, 137 over 130, 142, 140, 146; 128 coefficient bytes for each of the 8 data units at full scale, 2 at an eighth.
    const WIDE = jpeg(
      [Q_EIGHT, DC_CATEGORIES, sof({ height: 16, width: 32, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
      entropyBytes([3, -5, 10, 1, -7, 12, -2, 6].map(dcBits).join('')),
    );
    // Drawn into 4 by 2 pixels: min(32, ceil(1 / (1 / 4))) = 4 cells across and min(16, ceil(1 / (1 / 2))) = 2 down, and 4 × 8 ≤ 32 and 2 × 8 ≤ 16, so it is decoded at an eighth, each axis by its own cells; the cells of either axis taken for the other, 2 across and 4 down, would put 4 × 8 > 16 down and decode it at full scale.
    const drawWide = (maxCoefficientBytes: number) =>
      renderImagePage({
        width: 4,
        height: 2,
        content: '4 0 0 2 0 0 cm /Im1 Do',
        objects: [imageObject(100, '/Width 32/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', WIDE)],
        render: { maxCoefficientBytes },
      });

    it('decodes at an eighth of its size with maxCoefficientBytes at its 16 coefficient bytes there', () => {
      const page = drawWide(16);
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: rgbaRows([grey(131), grey(126), grey(136), grey(137)], [grey(130), grey(142), grey(140), grey(146)]),
        warnings: [],
      });
    });

    it('draws the placeholder one byte under them', () => {
      const page = drawWide(15);
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: filled(4, 2, PLACEHOLDER),
        warnings: [overLimit('max-coefficient-bytes')],
      });
    });

    // Turned a quarter turn by 0 32 −2 0 2 0 cm onto a page 2 by 32, its 32 columns run up the page over 32 pixels and its 16 rows across it over 2: u changes by 1 / 32 from one device row to the next and v by 1 / 2 from one device column to the next.
    // The cells across are taken from how fast u changes, min(32, ceil(32)) = 32, and 32 × 8 > 32, so it is decoded at full scale, 1,024 coefficient bytes; the cells taken from how fast v changes, 2, would allow an eighth.
    const drawTurned = (maxCoefficientBytes: number) =>
      renderImagePage({
        width: 2,
        height: 32,
        content: '0 32 -2 0 2 0 cm /Im1 Do',
        objects: [imageObject(100, '/Width 32/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', WIDE)],
        render: { maxCoefficientBytes },
      });

    it('decodes it turned a quarter turn at full scale, its columns drawn at their size, with maxCoefficientBytes at its 1,024 coefficient bytes', () => {
      // Device row y shows sample column 31 − y, of data unit column ⌊(31 − y) / 8⌋; device column 0 the top data unit row, its 8 rows reduced onto one cell, and column 1 the bottom one.
      const page = drawTurned(1024);
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: rgbaRows(...eightRows(137, 146), ...eightRows(136, 140), ...eightRows(126, 142), ...eightRows(131, 130)),
        warnings: [],
      });
    });

    it('draws the placeholder turned a quarter turn one byte under them', () => {
      const page = drawTurned(1023);
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: filled(2, 32, PLACEHOLDER),
        warnings: [overLimit('max-coefficient-bytes')],
      });
    });

    it('warns once of a limit that one paint of an image meets in its soft mask and another in its own data', () => {
      // The 16 by 16 JPEG with the 32 by 16 JPEG as its SMask, under maxCoefficientBytes 8, on a page 18 by 16. Drawn over 2 by 2 pixels both are decoded at an eighth: the image's 8 coefficient bytes fit and the mask's 16 do not. Drawn over 16 by 16 from x 2, the image is decoded at full scale, 512 bytes, which do not fit.
      // Both are drawn as the placeholder, and the limit is warned of once for the image, with the detail of the paint that met it first.
      const page = renderImagePage({
        width: 18,
        height: 16,
        content: 'q 2 0 0 2 0 0 cm /Im1 Do Q q 16 0 0 16 2 0 cm /Im1 Do Q',
        objects: [
          imageObject(100, `${JPEG_IMAGE}/SMask 101 0 R`, PROGRESSIVE),
          streamObject(101, '/Type/XObject/Subtype/Image/Width 32/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', WIDE),
        ],
        render: { maxCoefficientBytes: 8 },
      });
      const above = [CLEAR, CLEAR, ...Array.from({ length: 16 }, () => PLACEHOLDER)];
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        rgba: rgbaRows(...Array.from({ length: 14 }, () => above), ...Array.from({ length: 2 }, () => Array.from({ length: 18 }, () => PLACEHOLDER))),
        warnings: [
          {
            kind: 'image-over-limit',
            detail: 'image /Im1 (100 0 R) is not drawn: its soft mask: JPEG coefficients of 16 bytes exceed maxCoefficientBytes',
            reason: 'max-coefficient-bytes',
          },
        ],
      });
    });
  });
});

// Image /Im1 with the entries `dictionary` beside Type and Subtype and the data `data`, drawn by `content` on a page of `width` by `height` points, its document loaded with `load`.
const drawOne = (width: number, height: number, content: string, dictionary: string, data: Uint8Array, load: LoadOptions = {}) =>
  renderImagePage({ width, height, content, objects: [imageObject(100, dictionary, data)], load });

// ITU-T T.81 (1992), G.1.1.1: a progressive grey frame of 8 by 8 samples (SOF2) of its first `count` scans of a DC first scan and then, for each AC coefficient in turn, a first scan at Al 7 and its seven refinements, 505 scans in all. Each scan codes its one data unit with the one bit 0, which the tables give the symbol 0: a DC difference of 0, or an end of band, so every sample is 128.
const progression = (count: number): Uint8Array => {
  const scans = [
    sos([[1, 0x00]], [0, 0, 0]),
    ...Array.from({ length: 63 }, (_, index) =>
      Array.from({ length: 8 }, (__, step) => sos([[1, 0x00]], [index + 1, index + 1, step === 0 ? 7 : (8 - step) * 16 + 7 - step])),
    ).flat(),
  ];
  const frame = sof({ height: 8, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 });
  return jpeg([Q_EIGHT, dht(0x00, [1], [0]), AC_EOB, frame, ...scans.slice(0, count).flatMap(scan => [scan, entropyBytes('0')])], []);
};

const GREY_8 = '/Width 8/Height 8/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode';

describe("the limits of one JPEG's decoding", () => {
  // Each limit here bounds one image, so past it the image is drawn as the placeholder with image-over-limit naming the limit, and the page is drawn on rather than ended.
  it("draws a JPEG behind ASCIIHexDecode whose JPEG bytes are at the document's maxDecodedBytes, and the placeholder one byte under them", () => {
    // The filters before DCTDecode are decoded whole, within maxDecodedBytes, before the JPEG is read, so the limit holds the JPEG's own bytes; the page's content, 22 bytes, stays under either limit.
    const hex = new TextEncoder().encode(`${[...BASELINE].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`);
    const draw = (maxDecodedBytes: number) =>
      drawOne(4, 4, '4 0 0 4 0 0 cm /Im1 Do', '/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/ASCIIHexDecode/DCTDecode]', hex, {
        maxDecodedBytes,
      });
    const at = draw(BASELINE.length);
    const under = draw(BASELINE.length - 1);
    expect([
      { rgba: [...at.rgba], warnings: at.warnings },
      { rgba: [...under.rgba], warnings: under.warnings },
    ]).toStrictEqual([
      { rgba: QUARTERS, warnings: [] },
      { rgba: filled(4, 4, PLACEHOLDER), warnings: [overLimit('max-decoded-bytes')] },
    ]);
  });

  it('draws the placeholder for a JPEG whose MCU row passes the decoder’s 4 MiB maxRowBytes', () => {
    // A DeviceCMYK frame 65,535 samples wide whose four components each sample 4 by 4 data units an MCU (ITU-T T.81 (1992), A.1.1), drawn at its size so that it is decoded at full scale: ceil(65,535 / 32) = 2,048 MCUs across, each of 4 × 16 data units of 64 bytes, and an output row of 65,535 × 4 bytes, 8,388,608 + 262,140 = 8,650,748 bytes, past 4,194,304. The limit is checked as its first scan, of the first component alone, is read, before any of its data.
    const frame = sof({ height: 8, width: 65_535, components: [1, 2, 3, 4].map(id => [id, 0x44, 0]) });
    const page = drawOne(
      2,
      2,
      '65535 0 0 8 0 0 cm /Im1 Do',
      '/Width 65535/Height 8/ColorSpace/DeviceCMYK/BitsPerComponent 8/Filter/DCTDecode',
      jpeg([Q_EIGHT, DC_CATEGORIES, AC_EOB, frame, sos([[1, 0x00]])], []),
    );
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: filled(2, 2, PLACEHOLDER), warnings: [overLimit('max-row-bytes')] });
  });

  it('draws the placeholder for a JPEG whose entropy-coded bytes pass its decoding steps', () => {
    // One data unit of 8 by 8 samples gives a sequential frame 16 × 64 + 65,536 = 66,560 steps by default; its 70,000 entropy-coded bytes are walked a step each as its scan is read.
    const page = drawOne(
      2,
      2,
      '2 0 0 2 0 0 cm /Im1 Do',
      GREY_8,
      jpeg(
        [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x11, 0]] }), sos([[1, 0x00]])],
        Array.from({ length: 70_000 }, () => 0),
      ),
    );
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: filled(2, 2, PLACEHOLDER), warnings: [overLimit('max-decode-steps')] });
  });

  it('draws a progressive JPEG of 500 scans, and the placeholder for one of 501', () => {
    const at = drawOne(2, 2, '2 0 0 2 0 0 cm /Im1 Do', GREY_8, progression(500));
    const past = drawOne(2, 2, '2 0 0 2 0 0 cm /Im1 Do', GREY_8, progression(501));
    expect([
      { rgba: [...at.rgba], warnings: at.warnings },
      { rgba: [...past.rgba], warnings: past.warnings },
    ]).toStrictEqual([
      { rgba: filled(2, 2, grey(128)), warnings: [] },
      { rgba: filled(2, 2, PLACEHOLDER), warnings: [overLimit('max-scans')] },
    ]);
  });
});

describe("the document's maxDecodedBytes", () => {
  // 8 by 4 grey samples, 32 bytes decoded; the page's content, 22 bytes, also counts against the limit, so it stays under it.
  const SAMPLES = Array.from({ length: 32 }, (_, index) => (index * 29) % 256);
  const drawLzw = (maxDecodedBytes: number) =>
    renderImagePage({
      width: 8,
      height: 4,
      content: '8 0 0 4 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 8/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/LZWDecode', lzwLiterals(SAMPLES))],
      load: { maxDecodedBytes },
    });

  // Its rows are decoded as they are read and none is kept, so maxDecodedBytes, which bounds what is held, does not bound its samples: it draws one byte past its 32 decoded bytes as at them, the limit still holding the 22 bytes of the page's content.
  it.each([32, 31, 22])('draws an LZWDecode image of 32 decoded bytes under a maxDecodedBytes of %s, since its rows are not held', limit => {
    const page = drawLzw(limit);
    expect([...page.rgba]).toStrictEqual(rgbaRows(...[0, 1, 2, 3].map(row => SAMPLES.slice(row * 8, row * 8 + 8).map(grey))));
    expect(page.warnings).toStrictEqual([]);
  });

  // A baseline JPEG of the same samples, drawn into 4 by 4 pixels: reduced fourfold, so decoded at full scale, 16 × 16 = 256 bytes of samples, and each pixel the mean of 4 by 4 samples of one data unit.
  // Its rows are read one at a time and none is kept, so maxDecodedBytes, which bounds what is held, does not bound its samples: it draws below 256 as at it, the limit still holding the 22 bytes of the page's content.
  it.each([256, 255, 32])('draws a JPEG whose full-scale samples are 256 bytes under a maxDecodedBytes of %s, since its rows are not held', limit => {
    const page = drawJpeg(4, '4 0 0 4 0 0 cm /Im1 Do', BASELINE, { load: { maxDecodedBytes: limit } });
    expect([...page.rgba]).toStrictEqual(QUARTERS);
    expect(page.warnings).toStrictEqual([]);
  });
});

describe("the document's maxImageBytes", () => {
  // A 4 by 4 grey image declares 4 × 4 = 16 bytes of samples.
  const SAMPLES = Array.from({ length: 16 }, (_, index) => (index * 53) % 256);
  const draw = (maxImageBytes: number) =>
    renderImagePage({
      width: 4,
      height: 4,
      content: '4 0 0 4 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 4/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.from(SAMPLES))],
      load: { maxImageBytes },
    });

  it('draws an image whose declared size is at the limit', () => {
    const page = draw(16);
    expect([...page.rgba]).toStrictEqual(rgbaRows(...[0, 1, 2, 3].map(row => SAMPLES.slice(row * 4, row * 4 + 4).map(grey))));
    expect(page.warnings).toStrictEqual([]);
  });

  it('ends the page for an image whose declared size is one byte past it', () => {
    expect(() => draw(15)).toThrow(ResourceLimitError);
    expect(() => draw(15)).toThrow(expect.objectContaining({ reason: 'max-image-bytes' }));
  });
});

describe('the render byte gauge', () => {
  // 256 grey samples in one row, (i × 37) mod 256, drawn into 4 by 1 pixels, then a red fill at x 5 to 6 on a 6 by 1 page.
  // The image matrix is 4 0 0 1 0 0 followed by the device matrix 1 0 0 −1 0 1, whose inverse is 0.25 0 0 −1 0 1: min(256, ceil(1 / 0.25)) = 4 columns of cells and min(1, ceil(1 / 1)) = 1 row, and the window, from the cell before the first pixel centre to the one after the last, clamped, is all 4 cells; the 4 cells take 64 samples each.
  // What drawImage.ts holds at once while it draws the image is listed below, one reservation a line.
  // The coverage of the unit square holds one byte for each of the 4 pixels of its band: 4.
  // The colour plane holds 4 bytes for each of the 4 window cells: 16.
  // BoxReducer.bytes(4 cells, 1 channel) is 2 × 4 × (1 + 1) × 8 + 4 × (1 + 1): 136.
  // The samples the window reads, as codes, sRGB and alpha, take 256 × (1 + 8): 2,304.
  // The row being cut and the row yielded take 2 × 256: 512.
  // One component has no row cache: 0.
  // The conversion row takes 4 cells × 4: 16.
  // The composite row, held while compositing, takes 4 pixels × 4: 16.
  // 4 + 16 + 136 + 2,304 + 512 + 16 + 16 = 3,004. Scanning the unit square's coverage, and the fill, hold less.
  const SAMPLES = Uint8Array.from({ length: 256 }, (_, index) => (index * 37) % 256);
  const draw = (maxRenderBytes: number) =>
    renderImagePage({
      width: 6,
      height: 1,
      content: 'q 4 0 0 1 0 0 cm /Im1 Do Q 1 0 0 rg 5 0 1 1 re f',
      objects: [imageObject(100, '/Width 256/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', SAMPLES)],
      render: { maxRenderBytes },
    });
  const RED: Rgba = [255, 0, 0, 255];

  it('draws the image at its peak of 3,004 bytes', () => {
    // Each pixel centre falls on one cell, the mean of its 64 samples: 7,776, 8,032, 8,288 and 8,544 / 64 are 121.5, 125.5, 129.5 and 133.5, rounded half up.
    const page = draw(3004);
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(122), grey(126), grey(130), grey(134), CLEAR, RED]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the placeholder through the coverage one byte under it, then the rest of the page', () => {
    const page = draw(3003);
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, CLEAR, RED]));
    expect(page.warnings).toStrictEqual([overLimit('max-render-bytes')]);
  });

  // The processed bytes the page charges a budget under `maxRenderBytes`, and the count of its warnings.
  const processed = (maxRenderBytes: number) => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: 'q 4 0 0 1 0 0 cm /Im1 Do Q 1 0 0 rg 5 0 1 1 re f', resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 6 1]' }],
        objects: [imageObject(100, '/Width 256/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', SAMPLES)],
      }),
    );
    const budget = createBudget([document]);
    const { warnings } = budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, maxRenderBytes }));
    return { processed: budget.processedBytes.spent, warnings: warnings.length };
  };

  it('charges the pixels it composites into before reserving its composite row, as much where the row is refused as where it is drawn', () => {
    // One byte under the peak, the composite row is the reservation refused, after the 4 pixels of the band are charged as cells; the placeholder composited over the same pixels charges nothing.
    const drawn = processed(3004);
    expect(processed(3003)).toStrictEqual({ processed: drawn.processed, warnings: 1 });
    expect(drawn.warnings).toBe(0);
  });
});

describe('the render byte gauge for an enlarged image', () => {
  // 32 grey samples in one row, (i × 37) mod 256, drawn into 512 by 40 pixels, each sample over 16 columns by nearest selection, on a page of that size.
  // What is held at once while compositing, one reservation a line:
  // The coverage of the unit square, one byte for each of the 20,480 pixels of its band: 20,480.
  // The colour plane, 4 bytes for each of the 32 window cells: 128.
  // BoxReducer.bytes(32 cells, 1 channel): 2 × 32 × (1 + 1) × 8 + 32 × (1 + 1): 1,088.
  // The samples the window reads, as codes, sRGB and alpha, 32 × (1 + 8): 288.
  // The row being cut and the row yielded, 2 × 32: 64.
  // The conversion row, 32 cells × 4: 128.
  // The composite row and its column indices, 512 pixels × 8: 4,096.
  // 20,480 + 128 + 1,088 + 288 + 64 + 128 + 4,096 = 26,272. Scanning the unit square's coverage holds less.
  const SAMPLES = Uint8Array.from({ length: 32 }, (_, index) => (index * 37) % 256);
  const PEAK = 26_272;
  const draw = (maxRenderBytes: number) => {
    const memories: Array<RenderMemory> = [];
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '512 0 0 40 0 0 cm /Im1 Do', resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 512 40]' }],
        objects: [imageObject(100, '/Width 32/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', SAMPLES)],
      }),
    );
    const page = renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent', maxRenderBytes }, memory => {
      memories.push(memory);
    });
    return { page, peak: memories[0]?.peakBytes };
  };

  it('counts the column indices of nearest sampling and draws the image at its peak', () => {
    const { page, peak } = draw(PEAK);
    const row = Array.from({ length: 512 }, (_, x) => grey(SAMPLES[Math.floor(x / 16)] ?? 0));
    expect([...page.rgba]).toStrictEqual(rgbaRows(...Array.from({ length: 40 }, () => row)));
    expect([page.warnings, peak]).toStrictEqual([[], PEAK]);
  });

  it('draws the placeholder one byte under it', () => {
    expect(draw(PEAK - 1).page.warnings).toStrictEqual([overLimit('max-render-bytes')]);
  });
});

describe('the render byte gauge for a streamed filter', () => {
  // 128 grey samples in one row, (i × 13) mod 256, behind LZWDecode, drawn into 4 by 1 pixels, then a red fill at x 5 to 6 on a 6 by 1 page; as above, the window is all 4 cells, which take 32 samples each.
  // What is held at once while the rows are read, one reservation a line:
  // The coverage of the unit square: 4.
  // The colour plane, 4 bytes for each of the 4 window cells: 16.
  // BoxReducer.bytes(4 cells, 1 channel): 136.
  // The samples the window reads, as codes, sRGB and alpha, 128 × (1 + 8): 1,152.
  // The row being cut and the row yielded, 2 × 128: 256.
  // The conversion row, 4 cells × 4: 16.
  // The LZWDecode stage: its 64 KiB output chunk and the full one being read, 2 × 65,536, its table of 4,096 prefix codes and lengths of two bytes and appended and first bytes of one, 4,096 × 6, and an entry of 4,096 bytes: 159,744.
  // 4 + 16 + 136 + 1,152 + 256 + 16 + 159,744 = 161,324. The stage is released when the rows are returned, before the composite row of 16 bytes is reserved, so compositing holds 1,596.
  const SAMPLES = Array.from({ length: 128 }, (_, index) => (index * 13) % 256);
  const PEAK = 161_324;
  const draw = (options: RenderPageOptions = {}) => {
    const memories: Array<RenderMemory> = [];
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: 'q 4 0 0 1 0 0 cm /Im1 Do Q 1 0 0 rg 5 0 1 1 re f', resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 6 1]' }],
        objects: [imageObject(100, '/Width 128/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/LZWDecode', lzwLiterals(SAMPLES))],
      }),
    );
    const page = renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent', ...options }, memory => {
      memories.push(memory);
    });
    expect(memories).toHaveLength(1);
    return { page, peak: memories[0]?.peakBytes ?? Number.NaN };
  };
  const RED: Rgba = [255, 0, 0, 255];
  // Each pixel centre falls on one cell, the mean of its 32 samples: 3,376, 4,400, 4,144 and 3,888 / 32 are 105.5, 137.5, 129.5 and 121.5, rounded half up.
  const DRAWN = rgbaRows([grey(106), grey(138), grey(130), grey(122), CLEAR, RED]);

  it('draws the image with the gauge peaking at the reservations above, the LZWDecode stage among them', () => {
    const { page, peak } = draw();
    expect([...page.rgba]).toStrictEqual(DRAWN);
    expect(page.warnings).toStrictEqual([]);
    expect(peak).toBe(PEAK);
  });

  it('draws the image with maxRenderBytes at that peak', () => {
    const { page } = draw({ maxRenderBytes: PEAK });
    expect([...page.rgba]).toStrictEqual(DRAWN);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the placeholder through the coverage one byte under it, then the rest of the page', () => {
    const { page } = draw({ maxRenderBytes: PEAK - 1 });
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, PLACEHOLDER, CLEAR, RED]));
    expect(page.warnings).toStrictEqual([overLimit('max-render-bytes')]);
  });
});

// A grey image 2 samples wide and `height` tall drawn at its size from the top of a page 2 by 1 points, so that the page shows its first row; only the rows the page reaches are read, so the data holds two rows, 40 210 over 90 150.
// At its size the grid has one cell for each sample, 2 columns and `height` rows. The units along an axis, samples × cells, must stay a safe integer: 2 × 2 = 4 across, and height × height down.
const drawTall = (height: number) =>
  renderImagePage({
    width: 2,
    height: 1,
    content: `2 0 0 ${String(height)} 0 ${String(1 - height)} cm /Im1 Do`,
    objects: [imageObject(100, `/Width 2/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 8`, Uint8Array.of(40, 210, 90, 150))],
  });

describe('the weights box filtering counts', () => {
  it('draws an image whose units down reach 94,906,265² = 9,007,199,136,250,225, the most below 2^53, though the product of both axes passes 2^53', () => {
    // Each pixel centre falls on a cell of the first row. The product of both axes, 4 × 9,007,199,136,250,225, passes 2^53, but each axis stays exact on its own.
    const page = drawTall(94_906_265);
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(40), grey(210)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the placeholder for an image one row taller, whose units down reach 94,906,266² = 9,007,199,326,062,756, past 2^53 − 1', () => {
    const page = drawTall(94_906_266);
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER]));
    const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is not drawn: .* pass the weights box filtering counts exactly$/u);
    expect(page.warnings).toStrictEqual([{ kind: 'image-over-limit', detail, reason: 'render-image-weights' }]);
  });

  // 2^19 by 2^19 samples of 1 bit drawn over 2 by 2 pixels, on a grid of 2 by 2 cells: 2^20 units along each axis, but a cell's sums reach 2^38 × 65,025 ≈ 1.8 × 10^16, past 2^53 − 1, so it is refused before the data, one byte of it, is read.
  it('draws the placeholder with render-image-weights for an image whose cells would sum more than 2^53 − 1, however small its grid', () => {
    const page = drawOne(2, 2, '2 0 0 2 0 0 cm /Im1 Do', '/Width 524288/Height 524288/ColorSpace/DeviceGray/BitsPerComponent 1', Uint8Array.of(0), {
      maxImageBytes: Number.MAX_SAFE_INTEGER,
    });
    expect([...page.rgba]).toStrictEqual(filled(2, 2, PLACEHOLDER));
    expect(page.warnings).toStrictEqual([overLimit('render-image-weights')]);
  });

  // 2^31 by 3 samples of 1 bit, held in 3 rows of 2^28 bytes that the image never reads, drawn 10^7 times its unit square: along its width min(2^31, ⌈1 / 10^-7⌉) = 10^7 cells, whose units 2^31 × 10^7 ≈ 2.1 × 10^16 pass 2^53 − 1, while its cells' sums, 3 × 2^31 × 65,025 ≈ 4.2 × 10^14, do not.
  const WIDE = '/Width 2147483648/Height 3/ColorSpace/DeviceGray/BitsPerComponent 1';

  it('draws the placeholder with render-image-weights for an image of 2^31 by 3 samples drawn at 10^7 times its size', () => {
    const page = renderImagePage({
      width: 2,
      height: 2,
      content: '10000000 0 0 10000000 -5000000 -5000000 cm /Im1 Do',
      objects: [imageObject(100, WIDE, Uint8Array.of(0))],
    });
    expect([...page.rgba]).toStrictEqual(filled(2, 2, PLACEHOLDER));
    expect(page.warnings).toStrictEqual([overLimit('render-image-weights')]);
  });

  it('draws the placeholder with render-image-weights for an image whose soft mask of another size is such a grid', () => {
    const page = renderImagePage({
      width: 2,
      height: 2,
      content: '10000000 0 0 10000000 -5000000 -5000000 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(90)),
        imageObject(101, WIDE, Uint8Array.of(0)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(filled(2, 2, PLACEHOLDER));
    const detail: unknown = expect.stringMatching(
      /^image \/Im1 \(100 0 R\) is not drawn: its soft mask's samples pass the weights box filtering counts exactly$/u,
    );
    expect(page.warnings).toStrictEqual([{ kind: 'image-over-limit', detail, reason: 'render-image-weights' }]);
  });
});

// ISO 32000-1:2008, 7.4.5: a literal run of n bytes is the length byte n − 1 and the bytes, and 128 ends the data; each RunLengthDecode filter of a chain undoes one level, so `levels` filters give back the one sample.
const runLengthLevels = (sample: number, levels: number): Uint8Array =>
  Array.from({ length: levels }).reduce<Uint8Array>(bytes => Uint8Array.of(bytes.length - 1, ...bytes, 128), Uint8Array.of(sample));

// Image /Im1, one grey sample of 77 behind `levels` RunLengthDecode filters, drawn on a page of 1 by 1 point.
const drawBehindRunLength = (levels: number) =>
  renderImagePage({
    width: 1,
    height: 1,
    content: '1 0 0 1 0 0 cm /Im1 Do',
    objects: [
      imageObject(100, `/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[${'/RunLengthDecode'.repeat(levels)}]`, runLengthLevels(77, levels)),
    ],
  });

describe('the filters of one image', () => {
  it('draws an image behind 32 decoding filters', () => {
    const page = drawBehindRunLength(32);
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(77)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the placeholder for an image behind 33', () => {
    const page = drawBehindRunLength(33);
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER]));
    expect(page.warnings).toStrictEqual([overLimit('render-filter-stages')]);
  });
});

// A DeviceGray image of 2 by 2 samples, 64 and 192 over 128 and 32, behind FlateDecode with PNG predictor rows of `columns` samples, each tagged None, drawn over a 2 by 2 page.
const predictedPage = (columns: number, render: RenderPageOptions = {}) =>
  renderImagePage({
    width: 2,
    height: 2,
    content: '2 0 0 2 0 0 cm /Im1 Do',
    objects: [
      imageObject(
        100,
        `/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 15/Columns ${String(columns)}>>`,
        deflateZlib(Uint8Array.from(columns === 2 ? [0, 64, 192, 0, 128, 32] : [0, 64, 192, 128, 0, 32])),
      ),
    ],
    render,
  });

// A DeviceGray image of 2 by 2 samples behind FlateDecode with PNG rows of 10^9 × 99,999,999 bytes, of which the data holds the tag and 5 bytes of the first, tagged Up from a row of zeros: the samples 0 0 over 2 0, drawn beside a red fill.
const vastPredictorPage = (render: RenderPageOptions = {}) =>
  renderImagePage({
    width: 3,
    height: 2,
    content: 'q 2 0 0 2 0 0 cm /Im1 Do Q 1 0 0 rg 2 0 1 2 re f',
    objects: [
      imageObject(
        100,
        '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors 1000000000/Columns 99999999>>',
        deflateZlib(Uint8Array.of(2, 0, 0, 2, 0, 0)),
      ),
    ],
    render,
  });

describe('the rows of a lone FlateDecode predictor', () => {
  it('draws an image whose predictor rows are as long as its rows, and the placeholder for one whose rows are a byte longer, unless predictorRows is any', () => {
    const image = rgbaRows([grey(64), grey(192)], [grey(128), grey(32)]);
    const equal = predictedPage(2);
    const longer = predictedPage(3);
    const any = predictedPage(3, { predictorRows: 'any' });
    expect([[...equal.rgba], [...longer.rgba], [...any.rgba]]).toStrictEqual([image, filled(2, 2, PLACEHOLDER), image]);
    expect([equal.warnings, longer.warnings, any.warnings]).toStrictEqual([[], [overLimit('predictor-row-bytes')], []]);
  });

  it('draws the placeholder for an image whose predictor rows, sized by their Colors and Columns, pass 2^53 bytes, then the rest of the page, and under predictorRows any the bytes its data holds', () => {
    const refused = vastPredictorPage();
    const any = vastPredictorPage({ predictorRows: 'any' });
    expect([[...refused.rgba], [...any.rgba]]).toStrictEqual([
      rgbaRows([PLACEHOLDER, PLACEHOLDER, [255, 0, 0, 255]], [PLACEHOLDER, PLACEHOLDER, [255, 0, 0, 255]]),
      rgbaRows([grey(0), grey(0), [255, 0, 0, 255]], [grey(2), grey(0), [255, 0, 0, 255]]),
    ]);
    expect([refused.warnings, any.warnings]).toStrictEqual([[overLimit('predictor-row-bytes')], []]);
  });
});

describe('the buffers of one image', () => {
  it('draws the placeholder for an image whose row buffers pass 2^53 bytes, 1.3 × 10^11 samples of 20,000 components of 16 bits, with maxImageBytes raised to admit its declared size', () => {
    // Its 130,000,000,000 samples are few enough for their weights to stay exact, and each holds 20,000 components of 2 bytes; the reading buffers reserve (20,000 + 8) bytes for each sample and two packed rows of 40,000 bytes a sample, about 1.3 × 10^16 bytes, past 2^53 − 1.
    const names = Array.from({ length: 20_000 }, (_, index) => `/C${String(index)}`).join('');
    const domain = Array.from({ length: 20_000 }, () => '0 1').join(' ');
    const page = renderImagePage({
      width: 1,
      height: 1,
      content: '1 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 130000000000/Height 1/ColorSpace 101 0 R/BitsPerComponent 16', new Uint8Array(16)),
        { number: 101, body: `[/DeviceN[${names}]/DeviceGray 102 0 R]` },
        streamObject(102, `/FunctionType 4/Domain[${domain}]/Range[0 1]`, new TextEncoder().encode('{}')),
      ],
      load: { maxImageBytes: Number.MAX_SAFE_INTEGER },
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER]));
    expect(page.warnings).toStrictEqual([overLimit('max-render-bytes')]);
  });
});

// The warning of image /Im1, object 100, drawn as the placeholder because of `why`.
const notDrawn = (why: string) => ({ kind: 'image-not-drawn', detail: `image /Im1 (100 0 R) is not drawn: ${why}` });

describe('images that cannot be drawn as written', () => {
  it('ignores a Decode array that is not two numbers for each component, with a warning, and draws the image', () => {
    // Decode [1 0 1] would invert the samples if its first pair were used.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0 1]', Uint8Array.of(64, 200))],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(64), grey(200)]));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: its Decode array is not two numbers for each colour component, so the default Decode is used',
      },
    ]);
  });

  it('reports an ignored Decode array and data that ends early as two warnings, each once however often the image is drawn', () => {
    // The 2 by 4 image's data holds rows 0 and 1, so rows 2 and 3 are left transparent; Decode [1 0 1] is ignored, so the samples are not inverted.
    const page = renderImagePage({
      width: 2,
      height: 4,
      content: 'q 2 0 0 4 0 0 cm /Im1 Do Q 2 0 0 4 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 2/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0 1]', Uint8Array.of(64, 200, 30, 90))],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(64), grey(200)], [grey(30), grey(90)], [CLEAR, CLEAR], [CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: its Decode array is not two numbers for each colour component, so the default Decode is used',
      },
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: the data ends at row 2',
        reason: 'image-truncated',
      },
    ]);
  });

  it('draws the placeholder for a BitsPerComponent of 3 (ISO 32000-1:2008, 8.9.5, Table 89)', () => {
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 3', Uint8Array.of(0x29))],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER]));
    expect(page.warnings).toStrictEqual([
      { kind: 'image-not-drawn', detail: 'image /Im1 (100 0 R) is not drawn: its BitsPerComponent 3 is not 1, 2, 4, 8 or 16' },
    ]);
  });

  // The warning for a Decode array of three numbers on a grey image, ignored as written.
  const DECODE_IGNORED = {
    kind: 'image-damaged',
    detail: 'image /Im1 (100 0 R) is damaged: its Decode array is not two numbers for each colour component, so the default Decode is used',
  };
  it.each([
    ['a BitsPerComponent of 3', '/ColorSpace/DeviceGray/BitsPerComponent 3', [DECODE_IGNORED, notDrawn('its BitsPerComponent 3 is not 1, 2, 4, 8 or 16')]],
    [
      '16-bit samples in an Indexed space',
      '/ColorSpace[/Indexed/DeviceRGB 1<FF000000FF00>]/BitsPerComponent 16',
      [DECODE_IGNORED, notDrawn('its 16-bit samples are indices into a lookup, which takes at most 8 bits (8.6.6.3)')],
    ],
    // A mask's filter is judged before the rest of its dictionary is read, so of its entries none is warned of.
    [
      'an SMask behind JPXDecode',
      '/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
      [DECODE_IGNORED, notDrawn("its soft mask's JPXDecode filter is not decoded")],
      '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode',
    ],
    [
      'an SMask of a BitsPerComponent of 3 whose Decode and Matte are ignored as written',
      '/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
      [
        DECODE_IGNORED,
        { kind: 'image-damaged', detail: "image /Im1 (100 0 R) is damaged: its soft mask's Decode array is not two numbers, so the default Decode is used" },
        {
          kind: 'image-damaged',
          detail: "image /Im1 (100 0 R) is damaged: its soft mask's Matte is not one number for each colour component, so it is ignored",
        },
        notDrawn("its soft mask's BitsPerComponent 3 is not 1, 2, 4, 8 or 16"),
      ],
      '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 3/Decode[0 1 0]/Matte[0 0]',
    ],
    [
      'an SMask in DeviceRGB',
      '/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
      [
        DECODE_IGNORED,
        {
          kind: 'image-damaged',
          detail: "image /Im1 (100 0 R) is damaged: its soft mask's ColorSpace is not DeviceGray or another space of one colour component (11.6.5.3)",
          reason: 'image-invalid',
        },
      ],
      '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8',
    ],
    // The image's filters are judged before the rest of its dictionary is read, and a dictionary that cannot be read gives no entry to warn of.
    ['a JPXDecode filter', '/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', [notDrawn('its JPXDecode filter is not decoded')]],
    [
      'a Filter array of 34 filters',
      `/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[${'/RunLengthDecode'.repeat(34)}]`,
      [
        {
          kind: 'image-over-limit',
          detail:
            'image /Im1 (100 0 R) is not drawn: its Filter array has 34 entries, more than the 33 a chain of 32 filters that decode and the identity Crypt filter takes',
          reason: 'render-filter-stages',
        },
      ],
    ],
    [
      'an SMask of Width 0',
      '/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R',
      [{ kind: 'image-damaged', detail: 'image /Im1 (100 0 R) is damaged: the image SMask Width is not a positive integer', reason: 'image-invalid' }],
      '/Width 0/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8',
    ],
    // Data that ends before its first row is found after the entries are read.
    [
      'data that ends before its first row',
      '/ColorSpace/DeviceGray/BitsPerComponent 8',
      [DECODE_IGNORED, { kind: 'image-damaged', detail: 'image /Im1 (100 0 R) is damaged: the data ends at row 0', reason: 'image-truncated' }],
      undefined,
      new Uint8Array(0),
    ],
  ] as const)(
    'draws the placeholder for %s with the warning of a Decode array ignored as written, where its entries are read',
    (_name, entries, warnings, mask?: string, data: Uint8Array = Uint8Array.of(0, 0, 0, 0)) => {
      const page = renderImagePage({
        width: 2,
        height: 1,
        content: '2 0 0 1 0 0 cm /Im1 Do',
        objects: [
          imageObject(100, `/Width 2/Height 1${entries}/Decode[1 0 1]`, data),
          ...(mask === undefined ? [] : [streamObject(101, `/Type/XObject/Subtype/Image${mask}`, Uint8Array.of(0, 0, 0, 0, 0, 0))]),
        ],
      });
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: rgbaRows([PLACEHOLDER, PLACEHOLDER]), warnings });
    },
  );

  it('draws the placeholder for an inline image with no colour space with no warning of its Decode array, whose components it cannot count', () => {
    const page = renderImagePage({ width: 2, height: 1, content: '2 0 0 1 0 0 cm BI /W 2 /H 1 /BPC 8 /D [1 0 1] /F /AHx ID 0aff> EI' });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows([PLACEHOLDER, PLACEHOLDER]),
      warnings: [{ kind: 'image-damaged', detail: "an inline image in the page's content is damaged: it has no colour space" }],
    });
  });

  it('draws the placeholder for an inline image with no colour space', () => {
    const page = renderImagePage({ width: 2, height: 1, content: '2 0 0 1 0 0 cm BI /W 2 /H 1 /BPC 8 /F /AHx ID 0aff> EI' });
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER]));
    expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', detail: "an inline image in the page's content is damaged: it has no colour space" }]);
  });

  it('reads nothing of an image whose turned square of entries past 10^155 misses the page, and reads one whose square covers it', () => {
    // On a page 64 by 64, the square is turned 45° about the page's centre (32, 32) and scaled by 10^200, whose products of two entries overflow. Moved by (−1.1, −0.5) before the scale, it spans u from −1.1 to −0.1 of its own axes about the centre, so the page, within 32√2 pixels of the centre, lies about 0.1 × 10^200 off its side, though its turned box covers the page: nothing is read and the page stays clear.
    // Moved by (−0.5, −0.5), the square holds the centre and reaches about 0.5 × 10^200 beyond it every way, covering all 4,096 pixels: its dictionary is read, its JPXDecode filter is not decoded, and it draws the placeholder everywhere.
    const scale = `${'1000000000000000 0 0 1000000000000000 0 0 cm '.repeat(13)}100000 0 0 100000 0 0 cm`;
    const drawnBy = (move: string) => {
      const page = renderImagePage({
        width: 64,
        height: 64,
        content: `q 1 0 0 1 32 32 cm 0.7071067811865476 0.7071067811865476 -0.7071067811865476 0.7071067811865476 0 0 cm ${scale} ${move} cm /Im1 Do Q`,
        objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', Uint8Array.of(9))],
      });
      return { rgba: [...page.rgba], warnings: page.warnings };
    };
    expect([drawnBy('1 0 0 1 -1.1 -0.5'), drawnBy('1 0 0 1 -0.5 -0.5')]).toStrictEqual([
      { rgba: rgbaRows(...Array.from({ length: 64 }, () => Array.from({ length: 64 }, () => CLEAR))), warnings: [] },
      {
        rgba: rgbaRows(...Array.from({ length: 64 }, () => Array.from({ length: 64 }, () => PLACEHOLDER))),
        warnings: [{ kind: 'image-not-drawn', detail: 'image /Im1 (100 0 R) is not drawn: its JPXDecode filter is not decoded' }],
      },
    ]);
  });

  it('reads nothing of an image 10^-308 wide, which has no extent at device x 5.3, and skips one at device x 0, whose inverse is not finite', () => {
    // At x 5.3 the width is lost when added to 5.3, so the square's corners lie on one vertical line and its box holds no pixel: nothing is read and nothing warned of, though its inverse, whose first entry would be 10^308, is not finite as it is computed.
    // At x 0 the square spans 10^-308 of a pixel, which the device coordinates hold, so its box holds column 0; its inverse is not finite, and the paint is skipped with paint-not-drawn.
    const thin = `0.${'0'.repeat(307)}1`;
    const drawnAt = (x: string) => {
      const page = renderImagePage({
        width: 20,
        height: 20,
        content: `q ${thin} 0 0 10 ${x} 5 cm /Im1 Do Q`,
        objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', Uint8Array.of(9))],
      });
      return { rgba: [...page.rgba], warnings: page.warnings };
    };
    const clear = rgbaRows(...Array.from({ length: 20 }, () => Array.from({ length: 20 }, () => CLEAR)));
    expect([drawnAt('5.3'), drawnAt('0')]).toStrictEqual([
      { rgba: clear, warnings: [] },
      { rgba: clear, warnings: [{ kind: 'paint-not-drawn', detail: 'paint 0 is not drawn: The image matrix must be finite and invertible.' }] },
    ]);
  });

  it('skips an image whose matrix is singular', () => {
    // 1 0 2 0 0 0 sends the unit square onto a line, which the interpreter accepts as a CTM.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '1 0 2 0 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(9))],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail: 'paint 0 is not drawn: The image matrix must be finite and invertible.' }]);
  });

  it('skips an image whose matrix is all zeros, though its square has no extent', () => {
    // 0 0 0 0 1 1 cm sends the whole unit square to one point, which the interpreter accepts as a CTM. A square with no extent and a matrix that is not singular would draw nothing silently; this matrix has no largest entry to divide by, so it is singular and the paint is skipped with paint-not-drawn.
    const page = renderImagePage({
      width: 4,
      height: 4,
      content: 'q 0 0 0 0 1 1 cm /Im1 Do Q',
      objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(9))],
    });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(...Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => CLEAR))),
      warnings: [{ kind: 'paint-not-drawn', detail: 'paint 0 is not drawn: The image matrix must be finite and invertible.' }],
    });
  });
});
