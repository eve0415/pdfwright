import type { Rgba } from '../../testing/imagePage.ts';

import { describe, expect, it } from 'vitest';

import { deflateZlib } from '../../flate/deflate.ts';
import { CLEAR, grey, imageObject, lzwLiterals, PLACEHOLDER, renderImagePage, rgbaRows } from '../../testing/imagePage.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, entropyBytes, jpeg, Q_EIGHT, segment, sof, sos } from '../../testing/jpegFixture.ts';

// Every page here is drawn at 72 pixels per inch on a transparent background, so that one point is one pixel and a pixel an opaque image covers whole holds the image's colour as drawn.

// 2 by 4 RGB samples, rows top to bottom; each filter below encodes these bytes.
const ROWS = [
  [10, 20, 30, 40, 60, 90],
  [12, 25, 33, 50, 70, 80],
  [100, 90, 80, 100, 50, 90],
  [101, 95, 70, 120, 40, 45],
];
const SAMPLES = Uint8Array.from(ROWS.flat());

const pixelsOf = (row: ReadonlyArray<number>): Array<Rgba> => [
  [row[0] ?? 0, row[1] ?? 0, row[2] ?? 0, 255],
  [row[3] ?? 0, row[4] ?? 0, row[5] ?? 0, 255],
];

// The page the image of ROWS draws at its size: 2 by 4 points, device row r showing sample row r.
const EXPECTED = rgbaRows(...ROWS.map(pixelsOf));

const drawRows = (filter: string, data: Uint8Array) =>
  renderImagePage({
    width: 2,
    height: 4,
    content: '2 0 0 4 0 0 cm /Im1 Do',
    objects: [imageObject(100, `/Width 2/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8${filter}`, data)],
  });

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The warning of image /Im1, object 100, whose data is damaged: after some rows, which are drawn, for `partial`, and before its first row for `placeholder`. */
interface DamagedWarning {
  readonly kind: 'image-damaged';
  readonly detail: unknown;
  readonly reason?: string;
}

const damagedWarning = (rows: 'partial' | 'placeholder', reason?: string): DamagedWarning => {
  const detail: unknown = expect.stringMatching(
    rows === 'partial'
      ? /^image \/Im1 \(100 0 R\) is damaged: the rows after its damage are not drawn: /u
      : /^image \/Im1 \(100 0 R\) is damaged: (?!the rows after)/u,
  );
  return reason === undefined ? { kind: 'image-damaged', detail } : { kind: 'image-damaged', detail, reason };
};

// The warning of image /Im1 drawn whole though its JPEG's data, or that of the mask `mask` names, holds bytes no block codes.
const passedOver = (mask: string): DamagedWarning => {
  const detail: unknown = expect.stringContaining(`image /Im1 (100 0 R) is damaged: ${mask}invalid JPEG: its data holds bytes that none of its blocks codes`);
  return { kind: 'image-damaged', detail, reason: 'image-invalid' };
};

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

// ISO 32000-1:2008, 7.4.3: each group of four bytes as five base-85 digits from '!', a group of four zeros as 'z', and a final group of n bytes, padded with zeros, as its first n + 1 digits; '~>' ends the data.
const ascii85 = (bytes: Uint8Array): Uint8Array => {
  let out = '';
  for (let at = 0; at < bytes.length; at += 4) {
    const group = [0, 1, 2, 3].map(offset => bytes[at + offset] ?? 0);
    const count = Math.min(4, bytes.length - at);
    let value = (((group[0] ?? 0) * 256 + (group[1] ?? 0)) * 256 + (group[2] ?? 0)) * 256 + (group[3] ?? 0);
    if (value === 0 && count === 4) {
      out += 'z';
      continue;
    }
    const digits: Array<string> = [];
    for (let digit = 0; digit < 5; digit++) {
      digits.unshift(String.fromCodePoint(33 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out += digits.slice(0, count + 1).join('');
  }
  return text(`${out}~>`);
};

describe('filters', () => {
  it.each([
    ['no filter', '', SAMPLES],
    ['FlateDecode', '/Filter/FlateDecode', deflateZlib(SAMPLES)],
    // ISO 32000-1:2008, 7.4.4.4: TIFF Predictor 2 stores each component less the same component of the sample to its left, modulo 256.
    [
      'FlateDecode with TIFF Predictor 2',
      '/Filter/FlateDecode/DecodeParms<</Predictor 2/Colors 3/Columns 2>>',
      deflateZlib(Uint8Array.of(10, 20, 30, 30, 40, 60, 12, 25, 33, 38, 45, 47, 100, 90, 80, 0, 216, 10, 101, 95, 70, 19, 201, 231)),
    ],
    // Each row is tagged with its PNG filter type (7.4.4.4, Table 8), and the byte to the left of a sample's component is three bytes back.
    // Sub: 10 20 30, then 40 − 10, 60 − 20, 90 − 30. Up: row 1 less row 0, 2 5 3 10 10 and 80 − 90 = 246.
    // Average: less floor((left + above) / 2): 100 − 6, 90 − 12, 80 − 16, then 100 − 75, 50 − 80 = 226, 90 − 80.
    // Paeth: the first sample predicts from above (left and upper left are 0), 101 − 100, 95 − 90, 70 − 80 = 246; the second picks left 101 for red (19), above 50 for green (246) and upper left 80 for blue (45 − 80 = 221).
    [
      'FlateDecode with PNG predictors Sub, Up, Average and Paeth',
      '/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors 3/Columns 2>>',
      deflateZlib(Uint8Array.of(1, 10, 20, 30, 30, 40, 60, 2, 2, 5, 3, 10, 10, 246, 3, 94, 78, 64, 25, 226, 10, 4, 1, 5, 246, 19, 246, 221)),
    ],
    ['LZWDecode', '/Filter/LZWDecode', lzwLiterals(SAMPLES)],
    // ISO 32000-1:2008, 7.4.5: a length byte n from 0 to 127 is followed by n + 1 bytes copied, 128 ends the data.
    ['RunLengthDecode', '/Filter/RunLengthDecode', Uint8Array.of(11, ...SAMPLES.subarray(0, 12), 11, ...SAMPLES.subarray(12), 128)],
    ['ASCIIHexDecode', '/Filter/ASCIIHexDecode', text(`${hex(SAMPLES.subarray(0, 10))} \n${hex(SAMPLES.subarray(10)).toUpperCase()}>`)],
    ['ASCII85Decode', '/Filter/ASCII85Decode', ascii85(SAMPLES)],
    ['ASCII85Decode then FlateDecode', '/Filter[/ASCII85Decode/FlateDecode]', ascii85(deflateZlib(SAMPLES))],
  ] as const)('draws the rows %s gives', (_name, filter, data) => {
    const page = drawRows(filter, data);
    expect([...page.rgba]).toStrictEqual(EXPECTED);
    expect(page.warnings).toStrictEqual([]);
  });

  // 16 by 16 grey samples in four 8 by 8 data units whose DC differences 3, −5, 10 and 1 make them 131, 126 over 136, 137.
  const JPEG = dcJpeg({ width: 16, height: 16, differences: [3, -5, 10, 1] });

  it.each([
    ['DCTDecode', '/Filter/DCTDecode', JPEG],
    ['ASCIIHexDecode then DCTDecode', '/Filter[/ASCIIHexDecode/DCTDecode]', text(`${hex(JPEG)}>`)],
  ] as const)('draws the samples %s gives', (_name, filter, data) => {
    // At its size, moved 6 points left and down, the image shows its samples from column 6 to 9 and row 6 to 9 on a 4 by 4 page, where the four data units meet.
    const page = renderImagePage({
      width: 4,
      height: 4,
      content: '16 0 0 16 -6 -6 cm /Im1 Do',
      objects: [imageObject(100, `/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8${filter}`, data)],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [grey(131), grey(131), grey(126), grey(126)],
        [grey(131), grey(131), grey(126), grey(126)],
        [grey(136), grey(136), grey(137), grey(137)],
        [grey(136), grey(136), grey(137), grey(137)],
      ),
    );
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('filters that are not decoded', () => {
  it.each([
    ['/JPXDecode', 'JPXDecode'],
    ['/JBIG2Decode', 'JBIG2Decode'],
    ['/CCITTFaxDecode', 'CCITTFaxDecode'],
    ['/NoSuchDecode', 'NoSuchDecode'],
    ['[/FlateDecode/JBIG2Decode]', 'JBIG2Decode'],
    // DCTDecode decodes only to an image, so it can only come last (ISO 32000-1:2008, 7.4.1).
    ['[/DCTDecode/FlateDecode]', 'DCTDecode'],
  ] as const)('draws the grey placeholder for the filter %s', (filter, named) => {
    // The data is not of any of these formats: an image behind a filter that is not decoded is never read.
    const page = drawRows(`/Filter${filter}`, text('not image data'));
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.map(() => [PLACEHOLDER, PLACEHOLDER])));
    expect(page.warnings).toStrictEqual([{ kind: 'image-not-drawn', detail: `image /Im1 (100 0 R) is not drawn: its ${named} filter is not decoded` }]);
  });
  it('draws the grey placeholder for a Crypt filter that needs decryption (ISO 32000-1:2008, 7.4.10)', () => {
    // A Crypt filter other than Identity needs the document's security handler, which pdfwright does not apply.
    const page = drawRows('/Filter[/Crypt]/DecodeParms[<</Name/StdCF>>]', SAMPLES);
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.map(() => [PLACEHOLDER, PLACEHOLDER])));
    const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is not drawn: /u);
    expect(page.warnings).toStrictEqual([{ kind: 'image-not-drawn', detail, reason: 'crypt-filter' }]);
  });
});

// A 16 by 24 grey JPEG of three MCU rows of two flat 8 by 8 blocks, greys 148 and 113, 163 and 151, 160 and 190; its entropy-coded data starts at offset 149, and its first 6 bytes hold MCU rows 0 and 1 whole but not row 2.
const CUT_IMAGE = { width: 16, height: 24, differences: [20, -35, 50, -12, 9, 30] };
const CUT_JPEG = dcJpeg(CUT_IMAGE);

// The 16 by 24 JPEG `data` drawn over a whole page, at its size unless the page is given another.
const drawJpeg = (data: Uint8Array, width = 16, height = 24) =>
  renderImagePage({
    width,
    height,
    content: `${String(width)} 0 0 ${String(height)} 0 0 cm /Im1 Do`,
    objects: [imageObject(100, '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', data)],
  });

// Eight rows of the 16 by 24 page: 8 pixels of each of an MCU row's two greys.
const band = (left: number, right: number): Array<Array<Rgba>> =>
  Array.from({ length: 8 }, () => [...Array.from({ length: 8 }, () => grey(left)), ...Array.from({ length: 8 }, () => grey(right))]);
const CLEAR_BAND = Array.from({ length: 8 }, () => Array.from({ length: 16 }, () => CLEAR));

// One 8 by 8 block of each of three components with the identifiers `ids`: 148, 128 and 128, which are grey 148 as YCbCr and (148, 128, 128) as RGB.
const labelled = (ids: ReadonlyArray<number>): Uint8Array =>
  jpeg(
    [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 8, width: 8, components: ids.map(id => [id, 0x11, 0]) }), sos(ids.map(id => [id, 0x00]))],
    entropyBytes([20, 0, 0].map(difference => `${dcBits(difference)}0`).join('')),
  );
// The pixel an 8 by 8 RGB JPEG draws over a page of one.
const drawPixel = (data: Uint8Array) =>
  renderImagePage({
    width: 1,
    height: 1,
    content: '/Im1 Do',
    objects: [imageObject(100, '/Width 8/Height 8/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode', data)],
  });

describe('damaged data', () => {
  it.each([
    ['no filter', '', SAMPLES.subarray(0, 15)],
    ['FlateDecode', '/Filter/FlateDecode', deflateZlib(SAMPLES.subarray(0, 12))],
  ] as const)('draws the two rows %s gives before the data ends and leaves the other two undrawn', (_name, filter, data) => {
    // The data holds two of the four rows of 6 bytes, and the unfiltered data three bytes of the third.
    const page = drawRows(filter, data);
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.slice(0, 2).map(pixelsOf), [CLEAR, CLEAR], [CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([damagedWarning('partial', 'image-truncated')]);
  });

  it('draws the two rows a FlateDecode stream inflates before it breaks off inside its first block, short of a whole 64 KiB chunk, and warns that the data ends early', () => {
    // A zlib header and one stored block declaring the 24 bytes of the four rows (RFC 1951, 3.2.4), cut after 13 of them: the two whole rows inflated before the cut are drawn, the third row's single byte is not.
    const data = Uint8Array.from([0x78, 0x01, 0x01, 24, 0, 255 - 24, 255, ...SAMPLES.subarray(0, 13)]);
    const page = drawRows('/Filter/FlateDecode', data);
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.slice(0, 2).map(pixelsOf), [CLEAR, CLEAR], [CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([damagedWarning('partial', 'image-truncated')]);
  });

  it.each([
    // ISO 32000-1:2008, 7.4.4.2: a clear-table code, 15 literal codes, then code 400, past the 272 entries the table holds by then, so the decoder fails after 15 bytes on data that does not end there.
    ['LZWDecode', '/Filter/LZWDecode', lzwLiterals([...SAMPLES.subarray(0, 15), 400]), 'stream-data'],
    // 7.4.5: a literal run of 15 bytes, then a run declaring 6 bytes of which only 2 follow, so the data ends inside that run after 15 bytes.
    ['RunLengthDecode', '/Filter/RunLengthDecode', Uint8Array.of(14, ...SAMPLES.subarray(0, 15), 5, ...SAMPLES.subarray(15, 17)), 'image-truncated'],
    [
      'ASCIIHexDecode then RunLengthDecode',
      '/Filter[/ASCIIHexDecode/RunLengthDecode]',
      text(`${hex(Uint8Array.of(14, ...SAMPLES.subarray(0, 15), 5, ...SAMPLES.subarray(15, 17)))}>`),
      'image-truncated',
    ],
  ] as const)(
    'draws the two rows %s decodes before its data fails inside the third, leaves the rest undrawn, and warns with image-truncated only where the data ends inside an element',
    (_name, filter, data, reason) => {
      const page = drawRows(filter, data);
      expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.slice(0, 2).map(pixelsOf), [CLEAR, CLEAR], [CLEAR, CLEAR]));
      expect(page.warnings).toStrictEqual([damagedWarning('partial', reason)]);
    },
  );

  describe('DCTDecode', () => {
    it('draws the whole MCU rows a JPEG decodes before its data ends short of its EOI marker, and leaves the rest undrawn', () => {
      expect([...drawJpeg(CUT_JPEG).rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
      const page = drawJpeg(CUT_JPEG.subarray(0, 155));
      expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...CLEAR_BAND));
      expect(page.warnings).toStrictEqual([damagedWarning('partial', 'image-truncated')]);
    });

    it('draws a JPEG in one sequential scan whose data ends after its last MCU row, short of only its EOI marker, whole and with no warning', () => {
      // The eight entropy-coded bytes end at offset 157, where the 2-byte EOI marker begins: every MCU row is in the data, so none is missing.
      const page = drawJpeg(CUT_JPEG.subarray(0, 157));
      expect({ length: CUT_JPEG.length, rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
        length: 159,
        rgba: rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)),
        warnings: [],
      });
    });

    it.each([
      // ICC.1:2022, Annex B.4: chunk 1 of 2, with no chunk 2.
      ['an ICC profile whose second chunk is missing', dcJpeg({ ...CUT_IMAGE, before: [segment(0xe2, [...text('ICC_PROFILE\0'), 1, 2, 7])] })],
      // The blocks' codes end after 60 bits, so the last 4 bits of the 8 entropy-coded bytes are pad bits.
      ['pad bits of 0 after its last block', Uint8Array.of(...CUT_JPEG.subarray(0, 156), (CUT_JPEG[156] ?? 0) & 0xf0, 0xff, 0xd9)],
    ])('draws a JPEG with %s whole and with no warning, since its samples do not depend on it', (_name, data) => {
      const page = drawJpeg(data);
      expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
      expect(page.warnings).toStrictEqual([]);
    });

    const TRAILED_JPEG = Uint8Array.of(...CUT_JPEG.subarray(0, 157), 0, 0, 0xff, 0xd9);
    it('draws a JPEG with bytes after its last block whole, with a warning that names them', () => {
      const page = drawJpeg(TRAILED_JPEG);
      expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
      expect(page.warnings).toStrictEqual([passedOver('')]);
    });

    it.each([
      ['its size', 16, 24],
      ['another size', 1, 1],
    ])('draws an image of %s under a JPEG soft mask with bytes after its last block, with a warning that names the mask', (_name, width, height) => {
      const masked = (mask: Uint8Array) =>
        renderImagePage({
          width: 16,
          height: 24,
          content: '16 0 0 24 0 0 cm /Im1 Do',
          objects: [
            imageObject(
              100,
              `/Width ${String(width)}/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R`,
              new Uint8Array(width * height).fill(90),
            ),
            imageObject(101, '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', mask),
          ],
        });
      const whole = masked(CUT_JPEG);
      const page = masked(TRAILED_JPEG);
      expect([whole.rgba[3], whole.warnings]).toStrictEqual([148, []]);
      expect([...page.rgba]).toStrictEqual([...whole.rgba]);
      expect(page.warnings).toStrictEqual([passedOver('its soft mask: ')]);
    });

    // The same blocks in one progressive DC first scan, each block its DC difference's code alone (ITU-T T.81 (1992), G.1.2.1), then, when `scans` is 2, an AC first scan of all six blocks, each an end of block, the one bit 0.
    const progressive = (scans: 1 | 2): Uint8Array =>
      jpeg(
        [
          Q_EIGHT,
          DC_CATEGORIES,
          AC_EOB,
          sof({ height: 24, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }),
          sos([[1, 0x00]], [0, 0, 0]),
          entropyBytes(CUT_IMAGE.differences.map(difference => dcBits(difference)).join('')),
          ...(scans === 2 ? [sos([[1, 0x00]], [1, 63, 0]), entropyBytes('000000')] : []),
        ],
        [],
      );

    it('draws the rows of a progressive JPEG whose blocks have DC coefficients before its data ends, and leaves the rest undrawn', () => {
      const whole = progressive(1);
      expect([...drawJpeg(whole).rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
      const page = drawJpeg(whole.subarray(0, whole.length - 4));
      expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...CLEAR_BAND));
      expect(page.warnings).toStrictEqual([damagedWarning('partial', 'image-truncated')]);
    });

    it('draws every row of a progressive JPEG whose data ends before or inside its AC scan from its DC scan, with a warning that says so', () => {
      const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: the scans its data lacks are not drawn: invalid JPEG: /u);
      for (const data of [progressive(1).subarray(0, -2), progressive(2).subarray(0, -3)]) {
        const page = drawJpeg(data);
        expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
        expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', detail, reason: 'image-truncated' }]);
      }
    });

    it.each([
      // A mask of the image's size is opened before the image's rows are read, and one of another size after them.
      ['its size', 16, 24, true],
      ['another size', 1, 1, false],
    ])(
      'draws the placeholder for a progressive JPEG cut short under a soft mask of %s damaged before its first row, each warning naming only its damage',
      (_name, width, height, maskFirst) => {
        const page = renderImagePage({
          width: 16,
          height: 24,
          content: '16 0 0 24 0 0 cm /Im1 Do',
          objects: [
            imageObject(100, '/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode/SMask 101 0 R', progressive(1).subarray(0, -2)),
            imageObject(101, `/Width ${String(width)}/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode`, text('zzzz')),
          ],
        });
        const imageDetail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: invalid JPEG: /u);
        const maskDetail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: its soft mask: /u);
        const ofImage = { kind: 'image-damaged', detail: imageDetail, reason: 'image-truncated' };
        const ofMask = { kind: 'image-damaged', detail: maskDetail, reason: 'stream-data' };
        expect([...page.rgba]).toStrictEqual(rgbaRows(...Array.from({ length: 24 }, () => Array.from({ length: 16 }, () => PLACEHOLDER))));
        expect(page.warnings).toStrictEqual(maskFirst ? [ofMask, ofImage] : [ofImage, ofMask]);
      },
    );

    it('draws a progressive JPEG whose data ends before its AC scan with no warning at an eighth of its size, which reads its DC scans alone', () => {
      const page = drawJpeg(progressive(1).subarray(0, -2), 2, 3);
      expect([...page.rgba]).toStrictEqual(rgbaRows([grey(148), grey(113)], [grey(163), grey(151)], [grey(160), grey(190)]));
      expect(page.warnings).toStrictEqual([]);
    });

    it.each([
      ['a comment after its last scan', Uint8Array.of(...progressive(2).subarray(0, -2), ...segment(0xfe, [104, 105]), 0xff, 0xd9)],
      ['no EOI marker', progressive(2).subarray(0, -2)],
    ])('draws a progressive JPEG with %s whole and with no warning', (_name, data) => {
      const page = drawJpeg(data);
      expect([...page.rgba]).toStrictEqual(rgbaRows(...band(148, 113), ...band(163, 151), ...band(160, 190)));
      expect(page.warnings).toStrictEqual([]);
    });

    it('warns that a JPEG whose components are labelled R, G and B is read as YCbCr when nothing gives its transform', () => {
      const page = drawPixel(labelled([82, 71, 66]));
      const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) has an ambiguous colour transform: .* where libjpeg reads RGB$/u);
      expect([[...page.rgba], page.warnings]).toStrictEqual([[148, 148, 148, 255], [{ kind: 'image-color-ambiguous', detail }]]);
      expect(drawPixel(labelled([1, 2, 3]))).toMatchObject({ rgba: page.rgba, warnings: [] });
    });

    it('draws the placeholder for a JPEG cut inside its headers', () => {
      const page = drawJpeg(CUT_JPEG.subarray(0, 30));
      expect([...page.rgba]).toStrictEqual(rgbaRows(...Array.from({ length: 24 }, () => Array.from({ length: 16 }, () => PLACEHOLDER))));
      expect(page.warnings).toStrictEqual([damagedWarning('placeholder', 'image-truncated')]);
    });
  });

  it('draws the placeholder for data that ends before its first row', () => {
    const page = drawRows('/Filter/FlateDecode', deflateZlib(SAMPLES.subarray(0, 5)));
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.map(() => [PLACEHOLDER, PLACEHOLDER])));
    expect(page.warnings).toStrictEqual([damagedWarning('placeholder', 'image-truncated')]);
  });

  it('draws the placeholder for FlateDecode data that is not a zlib stream', () => {
    const page = drawRows('/Filter/FlateDecode', text('zzzz'));
    expect([...page.rgba]).toStrictEqual(rgbaRows(...ROWS.map(() => [PLACEHOLDER, PLACEHOLDER])));
    expect(page.warnings).toStrictEqual([damagedWarning('placeholder', 'stream-data')]);
  });
});
