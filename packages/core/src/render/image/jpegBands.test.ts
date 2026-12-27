import type { Rgba } from '../../testing/imagePage.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { decodeJpegRows } from '../../jpeg/decodeJpeg.ts';
import { grey, imageObject, PLACEHOLDER, rgbaRows } from '../../testing/imagePage.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, entropyBytes, jpeg, layout, Q_EIGHT, sof, sos } from '../../testing/jpegFixture.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

// A three-component JPEG of 200 by 40 samples, luma sampled 2 by 2 and both chroma components 1 by 1, so that an MCU is 16 by 16 samples and an MCU row 16 rows: 13 MCUs across and 3 down, the last column and row of MCUs padded past the image (ITU-T T.81 (1992), A.2.4).
const WIDTH = 200;
const HEIGHT = 40;
const SAMPLING = [0x22, 0x11, 0x11];
const LAYOUT = layout({ width: WIDTH, height: HEIGHT, sampling: SAMPLING });

// Each 8 by 8 luma data unit, padding included, is one level that depends on both of its coordinates in a way no reflection preserves; both chroma components are 128 throughout, so that YCbCr to RGB gives the luma level on every channel.
const lumaLevel = (unitX: number, unitY: number): number => 20 + 5 * unitX + 19 * unitY + ((unitX * unitY) % 7);

// The luma data unit an MCU's `unit`-th data unit is, in decoding order: the 2 by 2 luma units of the MCU in raster order, then Cb and Cr (A.2.3).
const lumaUnit = (mcu: number, unit: number) => ({
  x: (mcu % LAYOUT.mcuColumns) * 2 + (unit % 2),
  y: Math.floor(mcu / LAYOUT.mcuColumns) * 2 + Math.floor(unit / 2),
});

// The DC differences in decoding order: with the DC quantised by 8 and every AC coefficient 0, a data unit's samples are 128 plus its component's running sum of differences (F.1.2.1, A.3.1), so each luma difference is its level minus 128 minus the luma sum so far, and each chroma difference is 0.
const DIFFERENCES = (() => {
  const differences: Array<number> = [];
  let luma = 0;
  for (let mcu = 0; mcu < LAYOUT.mcuColumns * LAYOUT.mcuRows; mcu++) {
    for (let unit = 0; unit < LAYOUT.unitsPerMcu; unit++) {
      if (unit < 4) {
        const { x, y } = lumaUnit(mcu, unit);
        const dc = lumaLevel(x, y) - 128;
        differences.push(dc - luma);
        luma = dc;
      } else {
        differences.push(0);
      }
    }
  }
  return differences;
})();

const SEQUENTIAL = dcJpeg({ width: WIDTH, height: HEIGHT, sampling: SAMPLING, differences: DIFFERENCES });

// The same data units as a progressive frame (SOF2) with one interleaved DC first scan of all three components (G.1.2.1), which keeps the coefficients of every data unit of the padded grids until its rows are read.
const COMPONENTS = SAMPLING.map((factors, index) => [index + 1, factors, 0]);
const PROGRESSIVE_HEADERS = [
  Q_EIGHT,
  DC_CATEGORIES,
  sof({ height: HEIGHT, width: WIDTH, components: COMPONENTS, marker: 0xc2 }),
  sos(
    COMPONENTS.map(([id = 0]) => [id, 0x00]),
    [0, 0, 0],
  ),
];
const DC_ENTROPY = entropyBytes(DIFFERENCES.map(dcBits).join(''));
const PROGRESSIVE = jpeg(PROGRESSIVE_HEADERS, DC_ENTROPY);

// The same frame in two scans: the DC scan, then a first AC scan of coefficients 1 to 63 of the luma component alone (G.1.1.1.1), non-interleaved over its 25 by 5 data units, ceil(200 / 8) by ceil(40 / 8) (A.2.2), each coding only an end-of-block, the one-bit code 0 of AC_EOB, so that every AC coefficient stays 0 and the samples are those of the one-scan frame.
// Against PROGRESSIVE it adds AC_EOB's 22 bytes, the scan header's 10 and 125 bits of entropy-coded data padded to 16 bytes: 48 bytes, 374 in all against 326.
const TWO_SCANS = jpeg([AC_EOB, ...PROGRESSIVE_HEADERS], [...DC_ENTROPY, ...sos([[1, 0x00]], [1, 63, 0]), ...entropyBytes('0'.repeat(125))]);

// The image drawn over a page of 50 by 10 points at 72 pixels per inch: reduced fourfold along both axes, so that it is decoded at full scale, eight being the least reduction along both that decodes any JPEG at an eighth; each pixel then covers 4 by 4 samples of one data unit.
const IMAGE = `/Width ${String(WIDTH)}/Height ${String(HEIGHT)}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode`;

const documentOf = (data: Uint8Array) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: '50 0 0 10 0 0 cm /Im1 Do', resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 50 10]' }],
      objects: [imageObject(100, IMAGE, data)],
    }),
  );

// What renderPage charges a budget for the page that draws `data`, and the page it draws.
const charged = (data: Uint8Array) => {
  const document = documentOf(data);
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent' }));
  return { processed: budget.processedBytes.spent, page };
};

const draw = (data: Uint8Array, options: RenderPageOptions = {}) => {
  const memories: Array<RenderMemory> = [];
  const document = documentOf(data);
  const page = renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent', ...options }, memory => {
    memories.push(memory);
  });
  expect(memories).toHaveLength(1);
  return { page, peak: memories[0]?.peakBytes ?? Number.NaN };
};

// Pixel (x, y) is the mean of samples 4x to 4x + 3 across and 4y to 4y + 3 down, all inside luma data unit (x / 2, y / 2) rounded down, and each pixel centre falls on its own cell of the reduced grid.
const DRAWN = rgbaRows(...Array.from({ length: 10 }, (_, y) => Array.from({ length: 50 }, (_, x) => grey(lumaLevel(Math.floor(x / 2), Math.floor(y / 2))))));

const filled = (pixel: Rgba): Array<number> => rgbaRows(...Array.from({ length: 10 }, () => Array.from({ length: 50 }, () => pixel)));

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

// What drawImage.ts and sampleRows.ts hold at once while the image's rows are read, one reservation a line. The grid has min(200, ceil(1 / (1 / 50))) = 50 columns of cells and min(40, ceil(1 / (1 / 10))) = 10 rows, and the window, from the cell before the first pixel centre to the one after the last, clamped, is all 500 cells; it overlaps all 200 samples of a row.
// The coverage of the unit square holds one byte for each of the 500 pixels of its band: 500.
// The colour plane holds 4 bytes for each of the 500 window cells: 2,000.
// BoxReducer.bytes(50 cells, 3 channels) is 2 × 50 × (3 + 1) × 8 + 50 × (3 + 1): 3,400.
// The samples the window reads, as codes, sRGB and alpha, take 200 × (3 + 8): 2,200.
// The row being cut and the row yielded take 2 × 600: 1,200.
// The row converter's cache of three components holds 8 bytes for each of its slots, 64 doubled until it reaches 2 × 500 cells, 1,024: 8,192.
// The conversion row takes 50 cells × 4: 200.
// The JPEG's band, the row planes of one MCU row and one output row: 13 MCUs × 64 samples × 6 data units + 200 × 3: 5,592.
// 500 + 2,000 + 3,400 + 2,200 + 1,200 + 8,192 + 200 + 5,592 = 23,284. Scanning the unit square's coverage holds 500 + 8 × 500 bytes and the composite row with its column indices, held once the band is released, 50 × 8, so neither reaches the peak; a band held twice would give 28,876, and none would leave the composite row as the peak's last term, 18,092.
const PEAK = 23_284;
const BAND = 5592;

describe('the band of a JPEG drawn row by row', () => {
  it('reserves one band of the bytes decodeJpegRows gives for the JPEG', () => {
    const { jpeg: decoded, bandBytes, bandRows } = decodeJpegRows(SEQUENTIAL);
    expect([decoded.progressive, decoded.coefficientBytes, bandBytes, bandRows]).toStrictEqual([false, 0, BAND, 16]);
  });

  it('draws the JPEG with the gauge peaking at the reservations above, one band among them', () => {
    const { page, peak } = draw(SEQUENTIAL);
    expect([...page.rgba]).toStrictEqual(DRAWN);
    expect(page.warnings).toStrictEqual([]);
    expect(peak).toBe(PEAK);
  });

  it('draws the JPEG with maxRenderBytes at that peak', () => {
    const { page } = draw(SEQUENTIAL, { maxRenderBytes: PEAK });
    expect([...page.rgba]).toStrictEqual(DRAWN);
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the placeholder one byte under it', () => {
    const { page } = draw(SEQUENTIAL, { maxRenderBytes: PEAK - 1 });
    expect([...page.rgba]).toStrictEqual(filled(PLACEHOLDER));
    expect(page.warnings).toStrictEqual([overLimit('max-render-bytes')]);
  });
});

describe('the coefficients of a progressive JPEG drawn row by row', () => {
  // The padded grids hold 26 by 6 luma data units and 13 by 3 of each chroma component, 234 in all, each of 64 coefficients of 2 bytes.
  const COEFFICIENTS = 29_952;

  it('keeps 29,952 coefficient bytes and the same band', () => {
    const { jpeg: decoded, bandBytes } = decodeJpegRows(PROGRESSIVE);
    expect([decoded.progressive, decoded.coefficientBytes, bandBytes]).toStrictEqual([true, COEFFICIENTS, BAND]);
  });

  it('draws the JPEG with maxCoefficientBytes at its coefficient bytes, the gauge peaking where the sequential frame does since the coefficients are not reserved against it', () => {
    const { page, peak } = draw(PROGRESSIVE, { maxCoefficientBytes: COEFFICIENTS });
    expect([...page.rgba]).toStrictEqual(DRAWN);
    expect(page.warnings).toStrictEqual([]);
    expect(peak).toBe(PEAK);
  });

  it('draws the placeholder with maxCoefficientBytes one byte under them', () => {
    const { page } = draw(PROGRESSIVE, { maxCoefficientBytes: COEFFICIENTS - 1 });
    expect([...page.rgba]).toStrictEqual(filled(PLACEHOLDER));
    expect(page.warnings).toStrictEqual([overLimit('max-coefficient-bytes')]);
  });

  it('charges the frame its coefficient bytes for each of its scans before its first row', () => {
    const { jpeg: decoded } = decodeJpegRows(TWO_SCANS);
    const one = charged(PROGRESSIVE);
    const two = charged(TWO_SCANS);
    // Both draw the same samples. The two-scan frame reads 48 encoded bytes more, its Length of 374 having as many digits as 326, and is charged its 29,952 coefficient bytes twice where the one-scan frame is charged them once: 48 + 29,952 = 30,000.
    expect({
      frame: [decoded.scans, decoded.coefficientBytes],
      rgba: [[...one.page.rgba], [...two.page.rgba]],
      warnings: [one.page.warnings, two.page.warnings],
      more: two.processed - one.processed,
    }).toStrictEqual({ frame: [2, COEFFICIENTS], rgba: [DRAWN, DRAWN], warnings: [[], []], more: 48 + COEFFICIENTS });
  });
});
