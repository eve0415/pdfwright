import type { IccProfile } from '../../icc/iccProfile.ts';
import type { Rgba } from '../../testing/imagePage.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../../color/createColorTransform.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { gammaCurveTag, iccProfileBytes } from '../../testing/iccProfileBytes.ts';
import { CLEAR, grey, imageObject, renderImagePage, rgbaRows, streamObject } from '../../testing/imagePage.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';
import { renderPage } from '../renderPage.ts';

// Every page here is drawn at 72 pixels per inch on a transparent background, so that one point is one pixel, device row r covers the page's y from height − r − 1 to height − r, and a pixel an opaque image covers whole holds the image's colour and alpha as drawn.

// One image XObject, object 100, drawn by `content` on a page of `width` by `height` points.
const drawn = (width: number, height: number, content: string, dictionary: string, data: Uint8Array) =>
  renderImagePage({ width, height, content, objects: [imageObject(100, dictionary, data)] });

// The bytes of 16-bit samples, high byte first (ISO 32000-1:2008, 8.9.3).
const sixteen = (samples: ReadonlyArray<number>): Uint8Array => Uint8Array.from(samples.flatMap(sample => [sample >> 8, sample & 255]));

// A component from 0 to 1 as the nearest 8-bit level.
const level = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 255);

// The sRGB a colour converts to as the renderer's ICC conversions convert it: relative colorimetric with black point compensation into sRGB2014, each channel rounded to the nearest level.
const iccSrgb = (profile: IccProfile, components: ReadonlyArray<number>): Rgba => {
  const transform = createColorTransform({ kind: 'icc', profile }, srgbColorSource().profile, {
    intent: 'relativeColorimetric',
    blackPointCompensation: true,
  });
  const output = new Float64Array(3);
  transform.convert(Float64Array.from(components), output);
  return [level(output[0] ?? 0), level(output[1] ?? 0), level(output[2] ?? 0), 255];
};

describe('sample depths and Decode', () => {
  it('rescales 1-, 2- and 4-bit RGB samples to the 8-bit codes floor((255 × c + h) / (2^n − 1))', () => {
    // Three images of two RGB samples drawn side by side, each 2 by 1 points. For n bits the codes are c × 255 / (2^n − 1), exact since 2^n − 1 divides 255: 1 bit gives 0 and 255, 2 bits 0, 85, 170 and 255, and 4 bits c × 17.
    // Shifting the samples left instead would give 128 for a 1-bit 1, 64, 128 and 192 for 2 bits, and c × 16 for 4 bits.
    // 1 bit: samples 1 0 1, 0 1 1 are the bits 101011, padded to 0xAC. 2 bits: 1 2 3, 0 3 2 are 01 10 11 00 11 10, 0x6C 0xE0. 4 bits: 3 12 5, 15 0 9 are 0x3C 0x5F 0x09.
    const page = renderImagePage({
      width: 6,
      height: 1,
      content: 'q 2 0 0 1 0 0 cm /Im1 Do Q q 2 0 0 1 2 0 cm /Im2 Do Q q 2 0 0 1 4 0 cm /Im3 Do Q',
      resources: '/XObject<</Im1 100 0 R/Im2 101 0 R/Im3 102 0 R>>',
      objects: [
        imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 1', Uint8Array.of(0xac)),
        imageObject(101, '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 2', Uint8Array.of(0x6c, 0xe0)),
        imageObject(102, '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 4', Uint8Array.of(0x3c, 0x5f, 0x09)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [255, 0, 255, 255],
        [0, 255, 255, 255],
        [85, 170, 255, 255],
        [0, 255, 170, 255],
        [51, 204, 85, 255],
        [255, 0, 153, 255],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('rounds 16-bit samples to the nearest 8-bit code rather than taking their high byte', () => {
    // floor((255 × c + 32767) / 65535): 0x0080 is 65407 / 65535, code 0; 0x0081 is 65662 / 65535, code 1, where its high byte is 0; 0xFF00 is 16679167 / 65535 = 254.5..., code 254, where its high byte is 255.
    // The second sample, 0x1234 0xABCD 0x7FFF, gives 18, 171 and 127.
    const rgb = drawn(
      2,
      1,
      '2 0 0 1 0 0 cm /Im1 Do',
      '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 16',
      sixteen([0x00_80, 0x00_81, 0xff_00, 0x12_34, 0xab_cd, 0x7f_ff]),
    );
    expect([...rgb.rgba]).toStrictEqual(
      rgbaRows([
        [0, 1, 254, 255],
        [18, 171, 127, 255],
      ]),
    );
    const gray = drawn(2, 1, '2 0 0 1 0 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 16', sixteen([0x00_81, 0xff_00]));
    expect([...gray.rgba]).toStrictEqual(rgbaRows([grey(1), grey(254)]));
  });

  it('draws one grey component of 1, 2 or 4 bits at its size through the values of its 2^n codes', () => {
    // 1 bit: 0 1 1 0 is 0x60; 2 bits: 2 0 3 1 is 10 00 11 01, 0x8D; 4 bits: 7 0 15 10 is 0x70 0xFA. A sample c of n bits is the grey c / (2^n − 1).
    const page = renderImagePage({
      width: 4,
      height: 3,
      content: 'q 4 0 0 1 0 2 cm /Im1 Do Q q 4 0 0 1 0 1 cm /Im2 Do Q q 4 0 0 1 0 0 cm /Im3 Do Q',
      resources: '/XObject<</Im1 100 0 R/Im2 101 0 R/Im3 102 0 R>>',
      objects: [
        imageObject(100, '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 1', Uint8Array.of(0x60)),
        imageObject(101, '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 2', Uint8Array.of(0x8d)),
        imageObject(102, '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 4', Uint8Array.of(0x70, 0xfa)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([grey(0), grey(255), grey(255), grey(0)], [grey(170), grey(0), grey(255), grey(85)], [grey(119), grey(0), grey(255), grey(170)]),
    );
  });

  it('averages the 8-bit codes of a reduced 4-bit grey image, not its raw samples', () => {
    // Samples 1 2 15 6 (0x12 0xF6) into 2 by 1 pixels: two cells of two samples. The codes are 17, 34, 255 and 102, so the cells are (17 + 34) / 2 = 25.5, rounded half up to 26, and (255 + 102) / 2 = 178.5, 179.
    // Averaging the samples first would give 1.5 → 2 → 34 and 10.5 → 11 → 187.
    const page = drawn(2, 1, '2 0 0 1 0 0 cm /Im1 Do', '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 4', Uint8Array.of(0x12, 0xf6));
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(26), grey(179)]));
  });

  it('maps the codes through an inverted Decode [1 0] and a Decode of another range for each component (ISO 32000-1:2008, 8.9.5.2)', () => {
    // Grey through [1 0]: 255 − c. RGB through [0 1 0.2 0.6 1 0]: red c, green 255 × (0.2 + 0.4 × c / 255) = 51 + 0.4 × c rounded, blue 255 − c.
    // Samples 10 and 200 in grey give 245 and 55; RGB samples 10 77 30 and 200 200 230 give 10, 51 + 30.8 = 81.8 → 82, 225 and 200, 51 + 80 = 131, 25.
    const gray = drawn(2, 1, '2 0 0 1 0 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0]', Uint8Array.of(10, 200));
    expect([...gray.rgba]).toStrictEqual(rgbaRows([grey(245), grey(55)]));
    const rgb = drawn(
      2,
      1,
      '2 0 0 1 0 0 cm /Im1 Do',
      '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Decode[0 1 0.2 0.6 1 0]',
      Uint8Array.of(10, 77, 30, 200, 200, 230),
    );
    expect([...rgb.rgba]).toStrictEqual(
      rgbaRows([
        [10, 82, 225, 255],
        [200, 131, 25, 255],
      ]),
    );
    expect([...gray.warnings, ...rgb.warnings]).toStrictEqual([]);
  });
});

describe('colour spaces', () => {
  it('converts DeviceCMYK samples through the built-in default CMYK profile', () => {
    const samples = [77, 153, 26, 13, 0, 179, 230, 51];
    const profile = defaultCmykProfile();
    const page = drawn(2, 1, '2 0 0 1 0 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceCMYK/BitsPerComponent 8', Uint8Array.from(samples));
    // A code c is the component c / 255 under the default Decode [0 1] of each component.
    const expected = [samples.slice(0, 4), samples.slice(4)].map(colour =>
      iccSrgb(
        profile,
        colour.map(code => code / 255),
      ),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows(expected));
    expect(page.warnings).toStrictEqual([]);
  });

  it('converts an ICCBased grey image through its profile', () => {
    const profile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 2/Height 1/ColorSpace[/ICCBased 101 0 R]/BitsPerComponent 8', Uint8Array.of(64, 200)),
        streamObject(101, '/N 1', profile),
      ],
    });
    const parsed = parseIccProfile(profile);
    expect([...page.rgba]).toStrictEqual(rgbaRows([iccSrgb(parsed, [64 / 255]), iccSrgb(parsed, [200 / 255])]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('looks each 2-bit index up in an Indexed space, the entries a short lookup lacks being black, with one warning', () => {
    // hival 3 needs 12 bytes; the lookup holds 6, entries 0 (255 0 0) and 1 (0 128 255), so entries 2 and 3 are 0 0 0. The samples 0 1 2 3 are 00 01 10 11, 0x1B.
    const page = drawn(
      4,
      1,
      '4 0 0 1 0 0 cm /Im1 Do',
      '/Width 4/Height 1/ColorSpace[/Indexed/DeviceRGB 3<ff00000080ff>]/BitsPerComponent 2',
      Uint8Array.of(0x1b),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([[255, 0, 0, 255], [0, 128, 255, 255], grey(0), grey(0)]));
    expect(page.warnings).toStrictEqual([
      { kind: 'indexed-lookup-short', detail: 'colour space Indexed: the Indexed lookup holds 6 of the 12 bytes its entries use' },
    ]);
  });

  it('averages the sRGB of a reduced Indexed image, never its indices', () => {
    // Indices 0 and 1 into one pixel: (255 0 0 + 0 128 255) / 2 = 127.5, 64, 127.5, rounded half up to 128 64 128. The mean index, 0.5, would give entry 1 or 0 whole.
    const page = drawn(
      1,
      1,
      '1 0 0 1 0 0 cm /Im1 Do',
      '/Width 2/Height 1/ColorSpace[/Indexed/DeviceRGB 1<ff00000080ff>]/BitsPerComponent 8',
      Uint8Array.of(0, 1),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([[128, 64, 128, 255]]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('evaluates the Type 2 tint transform of a Separation space for each sample', () => {
    // C0 1 1 1 and C1 0.2 0.4 0.8 with N 1 give 1 − 0.8t, 1 − 0.6t and 1 − 0.2t (ISO 32000-1:2008, 7.10.3). The sample 77 is the tint 77 / 255, about 0.3: 255 − 0.8 × 77 = 193.4 → 193, 255 − 0.6 × 77 = 208.8 → 209 and 255 − 0.2 × 77 = 239.6 → 240.
    // The sample 255 is the tint 1: 51, 102 and 204.
    const page = drawn(
      2,
      1,
      '2 0 0 1 0 0 cm /Im1 Do',
      '/Width 2/Height 1/ColorSpace[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.2 0.4 0.8]/N 1>>]/BitsPerComponent 8',
      Uint8Array.of(77, 255),
    );
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [193, 209, 240, 255],
        [51, 102, 204, 255],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('evaluates the tint transform of a DeviceN space on its components in order', () => {
    // The calculator {exch 0.25} turns the tints a b into red b, green a and blue 0.25, 63.75 → 64: samples 30 200 and 180 5 give 200 30 64 and 5 180 64.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 2/Height 1/ColorSpace[/DeviceN[/A/B]/DeviceRGB 101 0 R]/BitsPerComponent 8', Uint8Array.of(30, 200, 180, 5)),
        streamObject(101, '/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', new TextEncoder().encode('{exch 0.25}')),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [200, 30, 64, 255],
        [5, 180, 64, 255],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws nothing for a Separation space whose colorant is None (ISO 32000-1:2008, 8.6.6.4)', () => {
    const page = drawn(
      2,
      1,
      '2 0 0 1 0 0 cm /Im1 Do',
      '/Width 2/Height 1/ColorSpace[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]/BitsPerComponent 8',
      Uint8Array.of(64, 200),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('inline images', () => {
  it('expands abbreviated keys and filter names, and applies its Decode and decode parameters (ISO 32000-1:2008, 8.9.7, Tables 93 and 94)', () => {
    // The rows 10 30 and 200 150 under TIFF Predictor 2 are 10 20 and 200 206 (150 − 200 modulo 256), deflated and then written in hexadecimal; Decode [1 0] gives 245 225 and 55 105.
    // Ignoring DP would draw 245 235 and 55 49, and ignoring D 10 30 and 200 150.
    const encoded = Array.from(deflateZlib(Uint8Array.of(10, 20, 200, 206)), byte => byte.toString(16).padStart(2, '0')).join('');
    const page = renderImagePage({
      width: 2,
      height: 2,
      content: `2 0 0 2 0 0 cm BI /W 2 /H 2 /CS /G /BPC 8 /D [1 0] /F [/AHx /Fl] /DP [null << /Predictor 2 /Columns 2 >>] ID ${encoded}> EI`,
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(245), grey(225)], [grey(55), grey(105)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws in the colour space a ColorSpace resource names', () => {
    // /Cs1 is Indexed over two entries, 255 128 0 and 0 64 192; read as DeviceGray the samples 0 and 1 would be black and nearly black.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm BI /W 2 /H 1 /BPC 8 /CS /Cs1 /F /AHx ID 0001> EI',
      resources: '/ColorSpace<</Cs1[/Indexed/DeviceRGB 1<ff80000040c0>]>>',
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [255, 128, 0, 255],
        [0, 64, 192, 255],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });
});

// 8 by 8 grey samples, rows top to bottom; each 2 by 2 block's last sample is set so that the blocks' sums leave each remainder modulo 4.
const EIGHT = [
  [0, 37, 74, 111, 148, 185, 222, 3],
  [23, 68, 111, 157, 199, 246, 31, 75],
  [46, 97, 148, 199, 250, 45, 96, 147],
  [69, 130, 185, 243, 45, 104, 161, 221],
  [92, 157, 222, 31, 96, 161, 226, 35],
  [115, 188, 3, 77, 147, 222, 35, 107],
  [138, 217, 40, 119, 198, 21, 100, 179],
  [161, 250, 77, 163, 249, 80, 165, 253],
];

describe('resampling', () => {
  it('takes the cell to the right on a mirrored boundary even when the first row misses the image', () => {
    // The top edge is at device y = 0.75, below the first row's centres. The centre at x = 1.5 belongs to source column 0 on every covered row.
    const page = drawn(3, 4, '-3 0 0 3 3 0.25 cm /Im1 Do', '/Width 2/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(10, 20, 30, 40, 50, 60));
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([CLEAR, CLEAR, CLEAR], [grey(20), grey(10), grey(10)], [grey(40), grey(30), grey(30)], [grey(60), grey(50), grey(50)]),
    );
  });

  it('reduces 8 by 8 samples into 4 by 4 pixels as the mean of each 2 by 2 block, rounded half up', () => {
    // The grid has min(8, ceil(1 / 0.25)) = 4 cells along each axis, and each pixel centre (x + 0.5) / 4 falls on the centre of cell x, so each pixel is one block's mean.
    // Block sums, rows top to bottom: 128 453 778 331, 342 775 444 625, 552 333 626 403, 766 399 548 697; divided by 4 they are 32, 113.25, 194.5, 82.75 and so on, rounded half up to the pixels below (194.5 → 195, 85.5 → 86, 156.5 → 157, 191.5 → 192).
    const page = drawn(4, 4, '4 0 0 4 0 0 cm /Im1 Do', '/Width 8/Height 8/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.from(EIGHT.flat()));
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [grey(32), grey(113), grey(195), grey(83)],
        [grey(86), grey(194), grey(111), grey(156)],
        [grey(138), grey(83), grey(157), grey(101)],
        [grey(192), grey(100), grey(137), grey(174)],
      ),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('weights each sample by the length it shares with a cell when 3 samples are reduced into 2 pixels', () => {
    // In units of 1 / 6 of the square, sample s covers [2s, 2s + 2) and cell k covers [3k, 3k + 3): cell 0 takes all of sample 0 and a third of sample 1, (2 × 31 + 90) / 3 = 50.67 → 51; cell 1 (90 + 2 × 241) / 3 = 190.67 → 191.
    const page = drawn(2, 1, '2 0 0 1 0 0 cm /Im1 Do', '/Width 3/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(31, 90, 241));
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(51), grey(191)]));
  });

  it('reduces 8 samples drawn 2.5 pixels wide onto ceil(2.5) = 3 cells, not 2, taking the cell each centre falls in with or without Interpolate', () => {
    // The inverse matrix steps u by 1 / 2.5 = 0.4 a device pixel, so the grid has min(8, ceil(1 / 0.4)) = 3 cells across. In units of 1 / 24 of the square, sample s covers [3s, 3s + 3) and cell k covers [8k, 8k + 8).
    // The samples are 10 50 30 200 90 241 0 120. Cell 0 takes 3, 3 and 2 units of samples 0 to 2: (30 + 150 + 60) / 8 = 30. Cell 1 takes 1, 3, 3 and 1 of samples 2 to 5: (30 + 600 + 270 + 241) / 8 = 142.6 → 143. Cell 2 takes 2, 3 and 3 of samples 5 to 7: (482 + 0 + 360) / 8 = 105.25 → 105.
    // Pixel centres lie at u 0.2 and 0.6, which fall in cells 0 and 1, [0, 1/3) and [1/3, 2/3): a reduced axis takes the cell its centre falls in, 30 and 143, where sampling between the cell centres would give 0.9 × 30 + 0.1 × 143 = 41.3 and 0.7 × 143 + 0.3 × 105 = 131.6.
    // The unit square ends at x 2.5, on the third pixel's centre, which lies on its right side and so outside it (ISO 32000-1:2008, 10.6.4): that pixel is not painted. Two cells of four samples each would give 72.5 at the first pixel.
    // Interpolate true changes nothing along a reduced axis.
    const samples = Uint8Array.of(10, 50, 30, 200, 90, 241, 0, 120);
    const page = drawn(3, 1, '2.5 0 0 1 0 0 cm /Im1 Do', '/Width 8/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', samples);
    const interpolated = drawn(3, 1, '2.5 0 0 1 0 0 cm /Im1 Do', '/Width 8/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true', samples);
    const expected = rgbaRows([grey(30), grey(143), CLEAR]);
    expect([[...page.rgba], [...interpolated.rgba]]).toStrictEqual([expected, expected]);
    expect(page.warnings).toStrictEqual([]);
  });

  it('blends the last pixel a page cuts from an enlarged image with the cell after it when the image asks for interpolation', () => {
    // 2 samples, 20 and 220, drawn 8 pixels wide on a page 3 pixels wide with Interpolate true: pixel centre X + 0.5 lies at u = (X + 0.5) / 8, which is 2u − 0.5 in cells, clamped below at 0.
    // Pixels 0 and 1 lie at −0.375 and −0.125, clamped to cell 0, 20. Pixel 2 lies at 0.125: 0.875 × 20 + 0.125 × 220 = 45, so it reads cell 1, which lies past the last pixel centre the page shows.
    const page = drawn(3, 1, '8 0 0 1 0 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true', Uint8Array.of(20, 220));
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(20), grey(20), grey(45)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('blends the first pixel a page cuts from an enlarged image with the cell before it when the image asks for interpolation', () => {
    // 4 samples, 0 100 200 250, drawn 16 pixels wide from x −5 on a page 11 pixels wide with Interpolate true: pixel centre X + 0.5 lies at u = (X + 5.5) / 16, which is 4u − 0.5 = (X + 3.5) / 4 in cells, clamped above at 3.
    // Pixel 0 lies at 0.875, between the centre of cell 0, left of the page, and that of cell 1: 0.125 × 0 + 0.875 × 100 = 87.5 → 88. Taking cell 1 as the first cell the page reads would clamp it to 100.
    // Pixels 1 to 8 lie at 1.125 to 2.875 in steps of 0.25: 112.5 → 113, 137.5 → 138, 162.5 → 163, 187.5 → 188, 206.25 → 206, 218.75 → 219, 231.25 → 231 and 243.75 → 244; pixels 9 and 10 lie past 3, clamped to 250.
    const page = drawn(
      11,
      1,
      '16 0 0 1 -5 0 cm /Im1 Do',
      '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true',
      Uint8Array.of(0, 100, 200, 250),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([88, 113, 138, 163, 188, 206, 219, 231, 244, 250, 250].map(value => grey(value))));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws the top rows of an image a page cuts at the bottom, row 0 being at v = 1', () => {
    // 1 by 8 samples drawn 1 by 8 pixels from y −6 to 2 on a page 2 pixels tall, which shows v from 0.75 to 1 (ISO 32000-1:2008, 8.9.4): sample rows 0 and 1, each pixel centre on one cell.
    // The rows are 10 60 35 200 90 240 5 150; the bottom rows of the image, 5 and 150 among them, lie below the page.
    const page = drawn(
      1,
      2,
      '1 0 0 8 0 -6 cm /Im1 Do',
      '/Width 1/Height 8/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.of(10, 60, 35, 200, 90, 240, 5, 150),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(10)], [grey(60)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('enlarges 2 by 2 samples bilinearly between the cell centres, clamped at the edges, with row 0 at the top, when the image asks for interpolation', () => {
    // ISO 32000-1:2008, 8.9.5.3: Interpolate true enables interpolation. Pixel k along an axis lies at (k + 0.5) / 4 of the square, which is k / 2 − 0.25 in cells, clamped to 0 to 1: the weights of cells 0 and 1 are 1 0, 0.75 0.25, 0.25 0.75 and 0 1.
    // The samples are 10 210 over 90 30. Pixel (1, 1) is 0.75 × 0.75 × 10 + 0.25 × 0.75 × 210 + 0.75 × 0.25 × 90 + 0.25 × 0.25 × 30 = 63.75 → 64; pixel (2, 1) is 131.25 → 131 and pixel (2, 2) 73.75 → 74.
    const page = drawn(
      4,
      4,
      '4 0 0 4 0 0 cm /Im1 Do',
      '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true',
      Uint8Array.of(10, 210, 90, 30),
    );
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [grey(10), grey(60), grey(160), grey(210)],
        [grey(30), grey(64), grey(131), grey(165)],
        [grey(70), grey(71), grey(74), grey(75)],
        [grey(90), grey(75), grey(45), grey(30)],
      ),
    );
  });

  it('samples an image turned a quarter turn through the inverse of its matrix', () => {
    // 0 2 -2 0 2 0 cm sends (u, v) to (2 − 2v, 2u), so device pixel (X, Y) samples u = (2 − Y) / 2 and v = (2 − X) / 2, and the samples A B over C D (row 0 at v = 1) land as B D over A C.
    const page = drawn(2, 2, '0 2 -2 0 2 0 cm /Im1 Do', '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(20, 90, 160, 230));
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(90), grey(230)], [grey(20), grey(160)]));
  });

  it('puts as many cells across a turned image as the device rows its columns span', () => {
    // 0 3 -4 0 4 0 cm sends (u, v) to (4 − 4v, 3u), so device row r, its centres at page y 2.5 − r, samples u = (2.5 − r) / 3: u changes by 1 / 3 from one device row to the next and not at all along a row, and v by 1 / 4 along a row.
    // The 8 samples across are reduced onto min(8, ⌈3⌉) = 3 cells of 8 / 3 samples. The samples are 0 0 240 0 0 0 0 0: cell 0 holds two thirds of sample 2, 240 × (2 / 3) / (8 / 3) = 60, cell 1 its last third, 30, and cell 2 nothing, 0.
    // Rows 0, 1 and 2 lie at u 5 / 6, 1 / 2 and 1 / 6, in cells 2, 1 and 0, across all four columns. Sizing the cells across by how fast v changes, 1 / 4, would make 4 cells of two samples, 0, 120, 0 and 0, and draw row 2, at u 1 / 6, as 0.
    const page = drawn(4, 3, '0 3 -4 0 4 0 cm /Im1 Do', '/Width 8/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0, 0, 240, 0, 0, 0, 0, 0));
    expect([...page.rgba]).toStrictEqual(rgbaRows(...[0, 30, 60].map(value => Array.from({ length: 4 }, () => grey(value)))));
    expect(page.warnings).toStrictEqual([]);
  });

  it('samples a skewed image at each pixel centre and paints the pixels whose centres lie inside the parallelogram', () => {
    // 2 0 1 2 1 0 cm sends (u, v) to (1 + 2u + v, 2v): the corners (1, 0), (3, 0), (4, 2) and (2, 2), with sides x = 1 + y / 2 and x = 3 + y / 2.
    // ISO 32000-1:2008, 10.6.4 paints only the pixels whose centres lie inside, at the full alpha: device row 0, its centres at page y 1.5, between x 1.75 and 3.75, holds columns 2 and 3; device row 1, at page y 0.5, between x 1.25 and 3.25, holds columns 1 and 2.
    // The inverse is v = 1 − Y / 2 and u = X / 2 + Y / 4 − 1, and the samples 40 and 220 are cells whose centres lie at u 0.25 and 0.75, sampled between their centres since the image asks for interpolation.
    // Device row 0 (Y 0.5): column 2 has u 0.375, 40 × 0.75 + 220 × 0.25 = 85, and column 3 u 0.875, clamped to 220.
    // Device row 1 (Y 1.5): column 1 has u 0.125, clamped to 40, and column 2 u 0.625, 40 × 0.25 + 220 × 0.75 = 175.
    const page = drawn(4, 2, '2 0 1 2 1 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true', Uint8Array.of(40, 220));
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, CLEAR, grey(85), grey(220)], [CLEAR, grey(40), grey(175), CLEAR]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws only inside a rectangular clip', () => {
    // The clip is x 1 to 3 and y 1 to 3: device rows 1 and 2, columns 1 and 2, of the 4 by 4 enlargement above.
    const page = drawn(
      4,
      4,
      '1 1 2 2 re W n 4 0 0 4 0 0 cm /Im1 Do',
      '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true',
      Uint8Array.of(10, 210, 90, 30),
    );
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([CLEAR, CLEAR, CLEAR, CLEAR], [CLEAR, grey(64), grey(131), CLEAR], [CLEAR, grey(71), grey(74), CLEAR], [CLEAR, CLEAR, CLEAR, CLEAR]),
    );
  });

  it('draws inside a triangular clip, halving the pixels its diagonal crosses corner to corner', () => {
    // The triangle (0, 0), (4, 0), (0, 4): device pixel (x, r) lies below the diagonal when x < r and is cut in half when x = r, its alpha 128.
    const page = drawn(
      4,
      4,
      '0 0 m 4 0 l 0 4 l h W n 4 0 0 4 0 0 cm /Im1 Do',
      '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8/Interpolate true',
      Uint8Array.of(10, 210, 90, 30),
    );
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [[10, 10, 10, 128], CLEAR, CLEAR, CLEAR],
        [grey(30), [64, 64, 64, 128], CLEAR, CLEAR],
        [grey(70), grey(71), [74, 74, 74, 128], CLEAR],
        [grey(90), grey(75), grey(45), [30, 30, 30, 128]],
      ),
    );
  });

  it('enlarges 2 by 2 samples by the nearest sample when the image does not ask for interpolation', () => {
    // ISO 32000-1:2008, 8.9.5.3 and Table 89: Interpolate is false by default, and each pixel centre takes the sample whose cell it falls in: pixels 0 and 1 along each axis lie at 0.125 and 0.375 of the square, in cell 0, and pixels 2 and 3 at 0.625 and 0.875, in cell 1.
    const page = drawn(4, 4, '4 0 0 4 0 0 cm /Im1 Do', '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(10, 210, 90, 30));
    const top = [grey(10), grey(10), grey(210), grey(210)];
    const bottom = [grey(90), grey(90), grey(30), grey(30)];
    expect([...page.rgba]).toStrictEqual(rgbaRows(top, top, bottom, bottom));
  });

  describe('properties', () => {
    it('renders an image page to the same bytes and warnings twice', async () => {
      const depth = fc.constantFrom(1, 2, 4, 8, 16);
      const matrix = fc
        .tuple(
          fc.integer({ min: -6, max: 6 }),
          fc.integer({ min: -6, max: 6 }),
          fc.integer({ min: -6, max: 6 }),
          fc.integer({ min: -6, max: 6 }),
          fc.integer({ min: 0, max: 8 }),
          fc.integer({ min: 0, max: 6 }),
        )
        .filter(([a, b, c, d]) => a * d - b * c !== 0);
      const image = fc
        .record({ width: fc.integer({ min: 1, max: 5 }), height: fc.integer({ min: 1, max: 5 }), bits: depth, rgb: fc.boolean(), matrix })
        .chain(shape =>
          fc.record({
            shape: fc.constant(shape),
            data: fc.uint8Array({
              minLength: Math.ceil((shape.width * (shape.rgb ? 3 : 1) * shape.bits) / 8) * shape.height,
              maxLength: Math.ceil((shape.width * (shape.rgb ? 3 : 1) * shape.bits) / 8) * shape.height,
            }),
          }),
        );
      await fc.assert(
        fc.property(image, ({ shape, data }) => {
          const { width, height, bits, rgb } = shape;
          const document = loadDocument(
            textPdfBytes({
              pages: [{ content: `${shape.matrix.join(' ')} cm /Im1 Do`, resources: '/XObject<</Im1 100 0 R>>', entries: '/CropBox[0 0 8 6]' }],
              objects: [
                imageObject(
                  100,
                  `/Width ${String(width)}/Height ${String(height)}/ColorSpace/${rgb ? 'DeviceRGB' : 'DeviceGray'}/BitsPerComponent ${String(bits)}`,
                  data,
                ),
              ],
            }),
          );
          const options = { size: { kind: 'resolution', pixelsPerInch: 72 } } as const;
          const first = renderPage(document, 0, options);
          const second = renderPage(document, 0, options);
          expect({ rgba: [...second.rgba], warnings: second.warnings }).toStrictEqual({ rgba: [...first.rgba], warnings: first.warnings });
        }),
      );
    });
  });
});

// The middle row of the 1-bit pattern black, white, black enlarged tenfold with Interpolate true: sample centres lie at pixels 5, 15 and 25, pixel x at (x + 0.5) / 10 − 0.5 in cells, clamped to 0 to 2, so pixels 5 to 14 rise by 25.5 from 12.75 and pixels 15 to 24 fall back, each rounded half up.
const RAMP = [0, 0, 0, 0, 0, 13, 38, 64, 89, 115, 140, 166, 191, 217, 242, 242, 217, 191, 166, 140, 115, 89, 64, 38, 13, 0, 0, 0, 0, 0];

// Ten pixels of each of `values` in turn.
const tenfold = (...values: ReadonlyArray<Rgba>): Array<Rgba> => values.flatMap(value => Array.from({ length: 10 }, () => value));

// Ten rows of `row`.
const rows = (row: ReadonlyArray<Rgba>): Array<number> => rgbaRows(...Array.from({ length: 10 }, () => row));

// Four pixels of `cell` and four of 255.
const blocks = (cell: number): Array<Rgba> => [cell, cell, cell, cell, 255, 255, 255, 255].map(value => grey(value));

// A row `width` pixels wide holding the grey samples `data` from column `at`, clear elsewhere.
const pixels = (data: Uint8Array, at: number, width: number): Array<Rgba> => [
  ...Array.from({ length: at }, () => CLEAR),
  ...Array.from(data, value => grey(value)),
  ...Array.from({ length: width - at - data.length }, () => CLEAR),
];

describe('interpolation', () => {
  // A 1-bit DeviceGray image of three samples, black, white and black, the bits 010 padded to 0x40, drawn 30 by 10 pixels.
  const PATTERN = '/Width 3/Height 1/ColorSpace/DeviceGray/BitsPerComponent 1';

  it('enlarges a 1-bit pattern by the nearest sample, in its two colours only, when Interpolate is absent or not a boolean', () => {
    // ISO 32000-1:2008, 8.9.5.3: interpolation "shall be disabled by default". Pixel x's centre (x + 0.5) / 30 falls in sample ⌊(x + 0.5) / 10⌋: pixels 0 to 9 black, 10 to 19 white, 20 to 29 black, in every row.
    const expected = rows(tenfold(grey(0), grey(255), grey(0)));
    const absent = drawn(30, 10, '30 0 0 10 0 0 cm /Im1 Do', PATTERN, Uint8Array.of(0x40));
    const number = drawn(30, 10, '30 0 0 10 0 0 cm /Im1 Do', `${PATTERN}/Interpolate 1`, Uint8Array.of(0x40));
    const off = drawn(30, 10, '30 0 0 10 0 0 cm /Im1 Do', `${PATTERN}/Interpolate false`, Uint8Array.of(0x40));
    expect([[...absent.rgba], [...number.rgba], [...off.rgba]]).toStrictEqual([expected, expected, expected]);
  });

  it('enlarges the same pattern bilinearly when Interpolate is true, an inline image through its abbreviation I', () => {
    // 8.9.7, Table 93: I abbreviates Interpolate in an inline image.
    const expected = rows(RAMP.map(value => grey(value)));
    const image = drawn(30, 10, '30 0 0 10 0 0 cm /Im1 Do', `${PATTERN}/Interpolate true`, Uint8Array.of(0x40));
    const inline = renderImagePage({ width: 30, height: 10, content: '30 0 0 10 0 0 cm BI /W 3 /H 1 /CS /G /BPC 1 /I true ID @ EI', resources: '' });
    expect([[...image.rgba], [...inline.rgba]]).toStrictEqual([expected, expected]);
  });

  it('enlarges a stencil mask with hard edges, and smooths them only when it asks for interpolation (ISO 32000-1:2008, 8.9.6.2)', () => {
    // The mask's samples 0, 1 and 0 paint the red fill where they are 0: the first and last ten columns, at full alpha, and nothing between.
    // With Interpolate true the alpha is the ramp's complement, 255 − RAMP[x], in the fill colour.
    const mask = '/Width 3/Height 1/ImageMask true/BitsPerComponent 1';
    const hard = drawn(30, 10, '1 0 0 rg 30 0 0 10 0 0 cm /Im1 Do', mask, Uint8Array.of(0x40));
    const smooth = drawn(30, 10, '1 0 0 rg 30 0 0 10 0 0 cm /Im1 Do', `${mask}/Interpolate true`, Uint8Array.of(0x40));
    expect([[...hard.rgba], [...smooth.rgba]]).toStrictEqual([
      rows(tenfold([255, 0, 0, 255], CLEAR, [255, 0, 0, 255])),
      rows(RAMP.map((value): Rgba => [255, 0, 0, 255 - value])),
    ]);
  });

  it("samples a soft mask of another size by its image's Interpolate", () => {
    // A 1 by 1 grey image of 200 whose SMask, object 101, is 3 by 1 samples of alpha 255, 0 and 255, drawn 30 by 10: the mask is enlarged tenfold beside the image.
    // By default its alpha takes the nearest sample, so the middle ten columns are not painted; with Interpolate true on the image the alpha is the ramp's complement, 255 − RAMP[x].
    const mask = streamObject(101, '/Type/XObject/Subtype/Image/Width 3/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(255, 0, 255));
    const page = (entries: string) =>
      renderImagePage({
        width: 30,
        height: 10,
        content: '30 0 0 10 0 0 cm /Im1 Do',
        objects: [imageObject(100, `/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R${entries}`, Uint8Array.of(200)), mask],
      });
    expect([[...page('').rgba], [...page('/Interpolate true').rgba]]).toStrictEqual([
      rows(tenfold([200, 200, 200, 255], CLEAR, [200, 200, 200, 255])),
      rows(RAMP.map((value): Rgba => [200, 200, 200, 255 - value])),
    ]);
  });

  it('samples a skewed image by the nearest sample when it does not ask for interpolation', () => {
    // The parallelogram of 2 0 1 2 1 0 cm, as with Interpolate true above: device row 0 holds columns 2 and 3 at u 0.375 and 0.875, and row 1 columns 1 and 2 at u 0.125 and 0.625, which fall in samples 0, 1, 0 and 1.
    const page = drawn(4, 2, '2 0 1 2 1 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(40, 220));
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, CLEAR, grey(40), grey(220)], [CLEAR, grey(40), grey(220), CLEAR]));
  });

  it('gives each sample one pixel of an image drawn at its size half a pixel off the grid, mirrored or not', () => {
    // Every pixel centre lies on a boundary between two samples, which the inverse matrix leaves a few units in the last place to either side. The sample on the boundary's device right takes it, as an image's own edge gives such a centre to the image on its right.
    // 10 samples from x 10.5 to 20.5 fill columns 10 to 19 in order, and mirrored, from x 20.5 back to 10.5, in reverse; 7 samples from x 3.5 fill columns 3 to 9.
    const ten = Uint8Array.from({ length: 10 }, (_, index) => 10 + 20 * index);
    const seven = Uint8Array.from({ length: 7 }, (_, index) => 15 + 30 * index);
    const tenDictionary = '/Width 10/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8';
    expect([
      [...drawn(22, 1, '10 0 0 1 10.5 0 cm /Im1 Do', tenDictionary, ten).rgba],
      [...drawn(22, 1, '-10 0 0 1 20.5 0 cm /Im1 Do', tenDictionary, ten).rgba],
      [...drawn(11, 1, '7 0 0 1 3.5 0 cm /Im1 Do', '/Width 7/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', seven).rgba],
    ]).toStrictEqual([rgbaRows(pixels(ten, 10, 22)), rgbaRows(pixels(ten.toReversed(), 10, 22)), rgbaRows(pixels(seven, 3, 11))]);
  });

  it('takes the cell a centre falls in along a reduced axis and samples the enlarged axis by Interpolate', () => {
    // 2 by 6 samples drawn 8 wide and 2.5 tall from y 0 on a page 8 by 3. Column 0 runs 0, 40, 80, 120, 160, 200 down the rows and column 1 is 255 throughout.
    // The rows are reduced onto ⌈2.5⌉ = 3 cells of two rows each: 20, 100 and 180 in column 0, 255 in column 1. Device rows 0, 1 and 2 have their centres at 1 − v = 0, 0.4 and 0.8, in cells 0, 1 and 2; sampling between the cell centres instead would mix cells 0 and 1 in row 1 and cells 1 and 2 in row 2.
    // The columns are enlarged fourfold: by default pixels 0 to 3 take column 0 and pixels 4 to 7 column 1. With Interpolate true pixel x lies at (x + 0.5) / 4 − 0.5 in cells, clamped to 0 to 1: weights of column 1 of 0, 0, 0.125, 0.375, 0.625, 0.875, 1 and 1.
    // Row 0 then holds 20, 20, 0.875 × 20 + 0.125 × 255 = 49.375 → 49, 108.125 → 108, 166.875 → 167, 225.625 → 226, 255 and 255; row 1 from cell 100, 119.375 → 119, 158.125 → 158, 196.875 → 197 and 235.625 → 236; row 2 from cell 180, 189.375 → 189, 208.125 → 208, 226.875 → 227 and 245.625 → 246.
    const grid = '/Width 2/Height 6/ColorSpace/DeviceGray/BitsPerComponent 8';
    const data = Uint8Array.of(0, 255, 40, 255, 80, 255, 120, 255, 160, 255, 200, 255);
    const nearest = drawn(8, 3, '8 0 0 2.5 0 0 cm /Im1 Do', grid, data);
    const interpolated = drawn(8, 3, '8 0 0 2.5 0 0 cm /Im1 Do', `${grid}/Interpolate true`, data);
    expect([[...nearest.rgba], [...interpolated.rgba]]).toStrictEqual([
      rgbaRows(blocks(20), blocks(100), blocks(180)),
      rgbaRows(
        [20, 20, 49, 108, 167, 226, 255, 255].map(value => grey(value)),
        [100, 100, 119, 158, 197, 236, 255, 255].map(value => grey(value)),
        [180, 180, 189, 208, 227, 246, 255, 255].map(value => grey(value)),
      ),
    ]);
  });
});

// A DeviceRGB image 1 sample wide and `count` tall whose sample j is j >> 8, j & 255 and 0, so that a pixel's colour names the sample it took.
const numbered = (count: number) =>
  imageObject(
    100,
    `/Width 1/Height ${String(count)}/ColorSpace/DeviceRGB/BitsPerComponent 8`,
    Uint8Array.from({ length: count * 3 }, (_, index) => {
      const sample = Math.floor(index / 3);
      return [sample >> 8, sample & 255, 0][index % 3] ?? 0;
    }),
  );

// The rows of a page 1 wide and `height` tall: row `first` + i holds sample `from` + i for i below `count`, and every other row is clear.
const column = (height: number, first: number, from: number, count: number): Array<number> =>
  rgbaRows(
    ...Array.from({ length: height }, (_, y): Array<Rgba> => [
      y >= first && y < first + count ? [(from + y - first) >> 8, (from + y - first) & 255, 0, 255] : CLEAR,
    ]),
  );

// The image `count` tall drawn at its size by 1 0 0 count 0 f cm on a page 1 wide and `height` tall, given as its MediaBox: its top edge lies at device y height − f − count, a few units in the last place off the decimal value where height − f is not exact.
const strip = (height: number, count: number, f: string): Array<number> => [
  ...renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content: `q 1 0 0 ${String(count)} 0 ${f} cm /Im1 Do Q`, resources: '/XObject<</Im1 100 0 R>>', mediaBox: `0 0 1 ${String(height)}` }],
        objects: [numbered(count)],
      }),
    ),
    0,
    { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent' },
  ).rgba,
];

// A number as a PDF real, written out in full, since a PDF number has no exponent (ISO 32000-1:2008, 7.3.3).
const real = (value: number): string => value.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');

// The pixels [column, row] each grey value is drawn in, on a page `width` pixels wide.
const pixelsOf = (rgba: ReadonlyArray<number>, width: number): Map<number, Array<readonly [number, number]>> => {
  const found = new Map<number, Array<readonly [number, number]>>();
  for (let index = 0; index * 4 < rgba.length; index++) {
    const value = rgba[index * 4] ?? 0;
    if ((rgba[index * 4 + 3] ?? 0) !== 0) {
      found.set(value, [...(found.get(value) ?? []), [index % width, Math.floor(index / width)]]);
    }
  }
  return found;
};

// A page 67,971 by 1 drawing a 1 by 1 red image through 67971 0 0 `height` 0 −1 cm.
const wideRed = (height: string): Uint8ClampedArray =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content: `q 67971 0 0 ${height} 0 -1 cm /Im1 Do Q`, resources: '/XObject<</Im1 100 0 R>>', mediaBox: '0 0 67971 1' }],
        objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(255, 0, 0))],
      }),
    ),
    0,
    { size: { kind: 'resolution', pixelsPerInch: 72 }, background: 'transparent' },
  ).rgba;

describe('images drawn at their size with an edge on a pixel centre', () => {
  it('draws each sample row once for an image whose top edge lies on a row centre by other arithmetic', () => {
    // On a page 10 by 16.44, 3 0 0 5 2.5 1.94 cm puts the image from page y 1.94 to 6.94, device y 9.5 to 14.5, the top edge reached as 16.44 − 1.94 − 5, a few units in the last place off 9.5, and from x 2.5 to 5.5.
    // Rows 9 to 13 and columns 2 to 4 have their centres inside, each on a boundary between samples, and each takes the sample below it and to its right: sample row r in device row 9 + r and sample column c in column 2 + c.
    const samples = [0, 1, 2, 3, 4].map(row => [0, 1, 2].map(index => 10 + 50 * row + 10 * index));
    const page = drawn(
      10,
      16.44,
      'q 3 0 0 5 2.5 1.94 cm /Im1 Do Q',
      '/Width 3/Height 5/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.from(samples.flat()),
    );
    const blank = [undefined, undefined, undefined];
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        ...Array.from({ length: 16 }, (_, y) =>
          [undefined, undefined, ...(samples[y - 9] ?? blank), undefined, undefined, undefined, undefined, undefined].map(value =>
            value === undefined ? CLEAR : grey(value),
          ),
        ),
      ),
    );
  });

  it("takes an edge within the page's tolerance of a row centre near device y 0 as on it, and decides one 10^-6 off on a page 3 tall by the centre alone", () => {
    // f = 0.5 − δ on a page count + 1 tall puts the top edge at device y 0.5 + δ and the bottom edge at count + 0.5 + δ. The page's tolerance is 10^-9 of its larger side: 3 × 10^-9 on the page 3 tall and 2.001 × 10^-6 on the page 2001 tall.
    // For δ of 10^-12, 10^-10 and −10^-12, within either tolerance, each edge and each boundary between samples is on a row centre, which the image takes on its top edge and leaves on its bottom edge: rows 0 to count − 1 hold samples 0 to count − 1, and row count is clear. An edge 10^-12 below the centre and not taken would leave row 0 clear and draw one row lower.
    // For δ of ±10^-6 in the image 2 tall, past the tolerance, the centre alone decides: below the centre, row 0 lies outside and rows 1 and 2 hold samples 0 and 1, the centre of row 2, 2.5, lying above the bottom edge at 2.5 + 10^-6; above it, rows 0 and 1 hold them.
    const offsets = ['0.499999999999', '0.4999999999', '0.500000000001'];
    expect([
      ...offsets.flatMap(f => [2, 2000].map(count => ({ f, count, rgba: strip(count + 1, count, f) }))),
      ...['0.499999', '0.500001'].map(f => ({ f, count: 2, rgba: strip(3, 2, f) })),
    ]).toStrictEqual([
      ...offsets.flatMap(f => [2, 2000].map(count => ({ f, count, rgba: column(count + 1, 0, 0, count) }))),
      { f: '0.499999', count: 2, rgba: column(3, 1, 0, 2) },
      { f: '0.500001', count: 2, rgba: column(3, 0, 0, 2) },
    ]);
  });

  it("takes an edge exactly the page's tolerance from a row centre as on it, and one 10^-9 of a pixel further as off it", () => {
    // On a page 67,971 by 1, whose tolerance is 10^-9 × 67,971 = 6.7971 × 10^-5 of a pixel, 67971 0 0 h 0 −1 cm puts the image from device y 2 − h down to 2, so h = 1.499932029 puts its top edge at 0.500067971, exactly the tolerance below row 0's centre: the edge is on the centre, which the image takes on its top edge, and row 0 is red.
    // h = 1.499932028 puts the edge at 0.500067972, past the tolerance: row 0's centre lies above it, and the row is clear.
    expect([[...wideRed('1.499932029')], [...wideRed('1.499932028')]]).toStrictEqual([
      rgbaRows(Array.from({ length: 67_971 }, (): Rgba => [255, 0, 0, 255])),
      rgbaRows(Array.from({ length: 67_971 }, () => CLEAR)),
    ]);
  });

  it("takes an edge within the page's tolerance of a row centre near device y 800 as on it", () => {
    // f = 0.5 − δ on a page count + 801 tall puts the top edge at device y 800.5 + δ.
    // The page's tolerance is 10^-9 of its larger side, 8.03 × 10^-7 on the page 803 tall and 2.801 × 10^-6 on the page 2801 tall, so for every δ here each edge and each boundary between samples is on a row centre: rows 800 to 799 + count hold samples 0 to count − 1.
    // A tolerance of 10^-9 of the sample coordinate, which lies between 0 and 2 in the image 2 tall, would leave the boundary between its samples at 801.5 + δ off row 801's centre for δ of 10^-8 and more, and the row would take sample 0 again.
    const offsets = ['0.499999999999', '0.4999999999', '0.49999999', '0.4999999', '0.4999996', '0.500000000001', '0.50000001', '0.5000001', '0.5000004'];
    expect(offsets.flatMap(f => [2, 2000].map(count => ({ f, count, rgba: strip(count + 801, count, f) })))).toStrictEqual(
      offsets.flatMap(f => [2, 2000].map(count => ({ f, count, rgba: column(count + 801, 800, 0, count) }))),
    );
  });

  it('decides both edges of an image and every boundary between its samples by the one tolerance of the page', () => {
    // An image 2000 tall at its size by 1 0 0 2000 0 f cm. A tolerance that grew with the device coordinate would decide its top and bottom edges, or its boundaries near device y 0 and near y 800, differently, and skip a sample.
    // On a page 2001 tall, f = 0.499999 puts the top edge at device y 0.5 + 10^-6, within the page's tolerance of 2.001 × 10^-6: rows 0 to 1999 hold samples 0 to 1999 and row 2000 is clear.
    // On a page 800 tall, f = 0.5 − δ puts the image from device y −1200.5 + δ to 799.5 + δ, and for δ of 10^-8, 10^-7 and 4 × 10^-7, within the page's tolerance of 8 × 10^-7, row y's centre lies on the boundary above sample y + 1201, which it takes: rows 0 to 798 hold samples 1201 to 1999 and row 799, whose centre lies on the bottom edge, is clear.
    const below = ['0.49999999', '0.4999999', '0.4999996'];
    expect([{ f: '0.499999', rgba: strip(2001, 2000, '0.499999') }, ...below.map(f => ({ f, rgba: strip(800, 2000, f) }))]).toStrictEqual([
      { f: '0.499999', rgba: column(2001, 0, 0, 2000) },
      ...below.map(f => ({ f, rgba: column(800, 0, 1201, 799) })),
    ]);
  });

  it('keeps a pixel centre 0.05 of a pixel before a boundary between samples in the sample before it', () => {
    // Two samples, 0 and 255, drawn 201.1 wide on a page 202 by 1: the boundary between them lies at x 100.55, 0.05 of a pixel past column 100's centre and far outside the page's tolerance of 2.02 × 10^-7, so column 100 is the first sample's; columns 101 to 200, their centres up to 200.5, are the second's, and column 201, its centre 201.5 past the image's right edge at 201.1, is clear.
    const page = drawn(202, 1, '201.1 0 0 1 0 0 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0, 255));
    expect([...page.rgba]).toStrictEqual(rgbaRows([...Array.from({ length: 101 }, () => grey(0)), ...Array.from({ length: 100 }, () => grey(255)), CLEAR]));
  });

  it('takes the side of a quarter turn for an inverse matrix a rounding away from it', () => {
    // 5 0 0 7 3.5 3.5 cm then T 1 −1 T 1 0 cm draws a 7 by 5 image through [5T 7 −5 7T 8.5 3.5]: for T = 0 a quarter turn, sample column c running up the page from y 3.5 + c and sample row r leftwards from x 8.5 − r, half a pixel off the grid on a page 12 by 12.
    // Device row Y's centre lies at page y 11.5 − Y, on the boundary at u = (8 − Y) / 7, and column X's at x X + 0.5, on the boundary at 1 − v = X − 3, so every centre in columns 3 to 7 and rows 1 to 7 lies on a corner of four samples and takes the one below it and to its right: column X takes sample row X − 3 and row Y sample column 7 − Y.
    // An entry of 10^-17 to 10^-10 in place of 0 turns the image by no more than 10^-10 and draws the same: each of the 35 samples once, in that place.
    const data = Uint8Array.from({ length: 35 }, (_, index) => 5 + 7 * index);
    const turned = ['0', '0.00000000000000001', '-0.00000000000000001', '0.000000000001', '-0.000000000001', '0.0000000001'];
    const expected = rgbaRows(
      ...Array.from({ length: 12 }, (_, y) =>
        Array.from({ length: 12 }, (_, x) => (x >= 3 && x <= 7 && y >= 1 && y <= 7 ? grey(data[(x - 3) * 7 + 7 - y] ?? 0) : CLEAR)),
      ),
    );
    expect(
      turned.map(t => ({
        t,
        rgba: [
          ...drawn(12, 12, `q 5 0 0 7 3.5 3.5 cm ${t} 1 -1 ${t} 1 0 cm /Im1 Do Q`, '/Width 7/Height 5/ColorSpace/DeviceGray/BitsPerComponent 8', data).rgba,
        ],
      })),
    ).toStrictEqual(turned.map(t => ({ t, rgba: expected })));
  });

  it('gives a pixel centre on the boundary between two samples to the sample on its device right, or below it where the boundary runs along device x, whichever way the axis runs', () => {
    // Two samples, 0 then 255, stretched over 5 pixels along the axis that holds them and 1 pixel across, so that the boundary between them lies on the centre of the middle pixel; the pixels are listed left to right, or top to bottom on a page 1 wide.
    // The columns are u, sample column 0 at u 0; the rows are 1 − v, sample row 0 at v 1. An axis running right or down puts sample 1 after the boundary, giving 0 0 255 255 255; one running left or up puts sample 0 there, giving 255 255 0 0 0.
    const across = [0, 0, 255, 255, 255];
    const back = [255, 255, 0, 0, 0];
    const cases = [
      { axis: 'columns running right', width: 5, height: 1, matrix: '5 0 0 1 0 0', image: '/Width 2/Height 1', samples: across },
      { axis: 'columns running left', width: 5, height: 1, matrix: '-5 0 0 1 5 0', image: '/Width 2/Height 1', samples: back },
      { axis: 'columns running down', width: 1, height: 5, matrix: '0 -5 1 0 0 5', image: '/Width 2/Height 1', samples: across },
      { axis: 'columns running up', width: 1, height: 5, matrix: '0 5 -1 0 1 0', image: '/Width 2/Height 1', samples: back },
      { axis: 'rows running right', width: 5, height: 1, matrix: '0 1 -5 0 5 0', image: '/Width 1/Height 2', samples: across },
      { axis: 'rows running left', width: 5, height: 1, matrix: '0 1 5 0 0 0', image: '/Width 1/Height 2', samples: back },
      { axis: 'rows running down', width: 1, height: 5, matrix: '1 0 0 5 0 0', image: '/Width 1/Height 2', samples: across },
      { axis: 'rows running up', width: 1, height: 5, matrix: '1 0 0 -5 0 5', image: '/Width 1/Height 2', samples: back },
    ];
    const drawnAlong = cases.map(({ axis, width, height, matrix, image }) => ({
      axis,
      rgba: [...drawn(width, height, `${matrix} cm /Im1 Do`, `${image}/ColorSpace/DeviceGray/BitsPerComponent 8`, Uint8Array.of(0, 255)).rgba],
    }));
    expect(drawnAlong).toStrictEqual(
      cases.map(({ axis, width, samples }) => ({
        axis,
        rgba: width === 5 ? rgbaRows(samples.map(value => grey(value))) : rgbaRows(...samples.map(value => [grey(value)])),
      })),
    );
  });

  it('gives a pixel centre on the boundary between two samples of a turned image to the sample on its device right', () => {
    // 2 1 −1 2 2 1 cm on a page 5 by 5 sends the unit square to device [2 −1 −1 −2 2 4], whose inverse has u = 0.4 (x − 2) − 0.2 (y − 4) and v = −0.2 (x − 2) − 0.4 (y − 4) at a device point (x, y): u grows to the right and up the page.
    // The square, of area 5, holds 5 pixel centres: (2.5, 1.5) at u 0.7, (1.5, 2.5) at u 0.1, (2.5, 2.5) at u 0.5, (3.5, 2.5) at u 0.9 and (2.5, 3.5) at u 0.3. The centre (2.5, 2.5) lies on the boundary between the samples 0 and 255, and takes 255, the sample on its right along its row; the sample below it would be 0.
    const page = drawn(5, 5, '2 1 -1 2 2 1 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0, 255));
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [CLEAR, CLEAR, CLEAR, CLEAR, CLEAR],
        [CLEAR, CLEAR, grey(255), CLEAR, CLEAR],
        [CLEAR, grey(0), grey(255), grey(255), CLEAR],
        [CLEAR, CLEAR, grey(0), CLEAR, CLEAR],
        [CLEAR, CLEAR, CLEAR, CLEAR, CLEAR],
      ),
    );
  });

  it('measures the tolerance of a boundary between samples in device pixels, not in samples', () => {
    // Four samples drawn 16 wide from x 0.50000004 on a page 17 by 1, whose tolerance is 1.7 × 10^-8 of a pixel: the boundaries lie at 4.50000004, 8.50000004 and 12.50000004, each 4 × 10^-8 of a pixel past a column's centre, outside the tolerance, so columns 4, 8 and 12 keep the sample before. Measured in samples, 10^-8 of a sample from the boundary, the same distance would lie within it and give those columns the sample after. Column 0's centre lies as far before the image's left edge, so it is clear.
    const page = drawn(
      17,
      1,
      '16 0 0 1 0.50000004 0 cm /Im1 Do',
      '/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8',
      Uint8Array.of(10, 80, 150, 220),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, ...[10, 80, 150, 220].flatMap(value => Array.from({ length: 4 }, () => grey(value)))]));
  });

  it('decides a pixel centre whose sample coordinate is computed twice the tolerance from a boundary between samples against the boundary itself', () => {
    // 36028798 0 0 1 −18014398.5 0 cm on a page 1 by 1, whose tolerance is 10^-9 of a pixel, puts the boundary between the two samples at device x 36028798 × 0.5 − 18014398.5 = 0.5, on column 0's centre, which takes the sample to its right: the pixel is blue.
    // Through the inverse matrix, about 1 / 36028798 = 2.7755574859866264 × 10^-8 of the image's width a device pixel, the centre's position is computed as 1 − 2^-53 cells, not 1: 2^-53 / (2 × 2.7755574859866264 × 10^-8) = 2.00000005 × 10^-9 of a pixel before the boundary, just over twice the tolerance. A centre within four times the tolerance of a boundary is decided against the boundary placed as the image's sides are. A margin of twice the tolerance, 2 × 10^-9 × 2 × 2.7755574859866264 × 10^-8 = 1.11022299 × 10^-16 cells, is less than 2^-53 = 1.11022302 × 10^-16, so under it the centre would be decided by its computed position and take the first sample, red.
    const page = drawn(
      1,
      1,
      'q 36028798 0 0 1 -18014398.5 0 cm /Im1 Do Q',
      '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8',
      Uint8Array.of(255, 0, 0, 0, 0, 255),
    );
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: rgbaRows([[0, 0, 255, 255]]), warnings: [] });
  });

  it('takes the side of a quarter turn for an axis turned from it by exactly the grid tolerance', () => {
    // 0 −4 1 −10^-9 0 4.5 cm on a page 1 by 5 sends the unit square to device [0 4 1 10^-9 0 0.5]: u runs down from row 0's centre to row 4's, and v across the one column, falling 10^-9 of a pixel over it.
    // Its inverse has u changing by 0.25 for each device pixel down and by −2.5 × 10^-10, exactly 10^-9 of that, for each pixel right, which counts as no change: u runs down, so row 2, whose centre lies on the boundary between the samples 0 and 255, takes the one below it. Taking the side from the change along x, u falling to the right, would give row 2 the sample above it.
    const page = drawn(1, 5, '0 -4 1 -0.000000001 0 4.5 cm /Im1 Do', '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(0, 255));
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(0)], [grey(0)], [grey(255)], [grey(255)], [CLEAR]));
  });

  it('draws each sample row once for an image whose sides along device x are turned by less than the tolerance, or by more', () => {
    // 5 b 0 4 100.5 100.5 cm on a page 200 by 200, whose tolerance is 2 × 10^-7 of a pixel, puts the image's top corners at device (100.5, 95.5) and (105.5, 95.5 − b) and its bottom corners 4 lower: its left side and top side pass through pixel centres, and so does every boundary between its sample rows, at device y 96.5 to 98.5.
    // For |b| of 1.5 × 10^-8, 4.37 × 10^-8 and 10^-7, within the tolerance, each side along device x has both ends on one row's centre line and runs along it: rows 95 to 98 hold sample rows 0 to 3, each taking the sample below its boundary, and columns 100 to 104 hold sample columns 0 to 4.
    // For b = −10^-6 the sides fall 10^-6 over the image's width, past the tolerance, so every centre right of the left side lies above the side or boundary through its row: row 95 is clear, and rows 96 to 99 hold sample rows 0 to 3. For b = 10^-6 they rise, every such centre lies below, and row 99 is clear.
    const data = Uint8Array.from({ length: 20 }, (_, index) => 10 + 10 * index);
    const placed = (firstRow: number): Array<number> =>
      rgbaRows(
        ...Array.from({ length: 200 }, (_, y) =>
          Array.from({ length: 200 }, (_, x) =>
            y >= firstRow && y < firstRow + 4 && x >= 100 && x < 105 ? grey(data[(y - firstRow) * 5 + x - 100] ?? 0) : CLEAR,
          ),
        ),
      );
    const tilts = ['-0.000000015', '0.000000015', '-0.0000000437', '-0.0000001', '0.0000001', '-0.000001', '0.000001'];
    expect(
      tilts.map(b => ({
        b,
        rgba: [...drawn(200, 200, `q 5 ${b} 0 4 100.5 100.5 cm /Im1 Do Q`, '/Width 5/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8', data).rgba],
      })),
    ).toStrictEqual(tilts.map(b => ({ b, rgba: placed(b === '-0.000001' ? 96 : 95) })));
  });

  describe('properties', () => {
    it('draws each sample of an image at its size once, in its place, at any offset in hundredths in any quarter turn or flip, and once within a pixel of its place when turned from it by 10^-12 to 10^-6', async () => {
      // A DeviceGray image 3 by 4 whose sample at column c and row r is 10 + 20 × (3r + c), drawn through [3a 3b 4c 4d e f] for a quarter turn or flip [a b c d], on a page 12 wide and between 12.01 and 14 tall.
      // Its footprint is the device box from `left` to `top`, both in hundredths and either any hundredth or on a pixel centre, the top edge reached by the device matrix as height − f − the image's own extent, and its pixels are those whose centres lie in it (ISO 32000-1:2008, 10.6.4).
      // Each device cell of the footprint holds one sample, which the pixel whose centre it holds takes: the cell of sample (c, r) is found by mapping its centre, u = (c + 0.5) / 3 and v = 1 − (r + 0.5) / 4, through the orientation.
      // The two entries the orientation leaves 0 may instead be 10^-12 to 10^-6 of the image's extent, which turns or skews it a little. Where each such entry is at most 6 × 10^-9, half the page's tolerance of at least 1.2 × 10^-8, every side whose ends lie on one row's centre stays on it and the page is the one drawn with the entries 0. Past that, a side through a pixel centre can leave the centre outside, and the samples move by a pixel together, so each sample is still drawn once, at most one pixel from its place.
      const orientation = fc.constantFrom(
        [1, 0, 0, 1],
        [0, 1, -1, 0],
        [-1, 0, 0, -1],
        [0, -1, 1, 0],
        [-1, 0, 0, 1],
        [0, 1, 1, 0],
        [1, 0, 0, -1],
        [0, -1, -1, 0],
      );
      const fraction = fc.oneof(fc.constant(50), fc.integer({ min: 0, max: 99 }));
      const tilt = fc.tuple(fc.double({ min: -12, max: -6, noNaN: true }), fc.boolean()).map(([exponent, negative]) => (negative ? -1 : 1) * 10 ** exponent);
      const placement = fc.record({
        orientation,
        left: fc.tuple(fc.integer({ min: 1, max: 5 }), fraction).map(([whole, part]) => whole * 100 + part),
        top: fc.tuple(fc.integer({ min: 1, max: 5 }), fraction).map(([whole, part]) => whole * 100 + part),
        height: fc.integer({ min: 1201, max: 1400 }),
        tilts: fc.oneof(fc.constant([0, 0] as const), fc.tuple(fc.oneof(fc.constant(0), tilt), tilt)),
      });
      const data = Uint8Array.from({ length: 12 }, (_, index) => 10 + 20 * index);
      await fc.assert(
        fc.property(placement, ({ orientation: [a, b, c, d], left, top, height, tilts: [first, second] }) => {
          const e = left - Math.min(0, 300 * a) - Math.min(0, 400 * c);
          const raised = Math.max(0, 300 * b) + Math.max(0, 400 * d);
          const f = height - top - raised;
          const entries = [3 * a, 3 * b, 4 * c, 4 * d];
          const zeros = [0, 1, 2, 3].filter(index => entries[index] === 0);
          const turned = entries.map((value, index) => (index === zeros[0] ? first : index === zeros[1] ? second : 0) * (index < 2 ? 3 : 4) + value);
          const matrix = [...turned.map(value => real(value)), (e / 100).toFixed(2), (f / 100).toFixed(2)].join(' ');
          const page = drawn(12, height / 100, `q ${matrix} cm /Im1 Do Q`, '/Width 3/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8', data);
          const placed = new Map<string, number>();
          for (let index = 0; index < 12; index++) {
            const u = ((index % 3) + 0.5) / 3;
            const v = 1 - (Math.floor(index / 3) + 0.5) / 4;
            const x = 3 * a * u + 4 * c * v - Math.min(0, 3 * a) - Math.min(0, 4 * c);
            const y = raised / 100 - (3 * b * u + 4 * d * v);
            placed.set(`${String(Math.floor(x))} ${String(Math.floor(y))}`, data[index] ?? 0);
          }
          const firstColumn = Math.ceil((left - 50) / 100);
          const firstRow = Math.ceil((top - 50) / 100);
          const expected = Array.from({ length: Math.floor(height / 100 + 0.5) }, (_, y) =>
            Array.from({ length: 12 }, (_, x) => {
              const value = placed.get(`${String(x - firstColumn)} ${String(y - firstRow)}`);
              return value === undefined ? CLEAR : grey(value);
            }),
          );
          const rgba = [...page.rgba];
          // Within half the tolerance, the page itself; past it, where each sample is drawn: the count of its pixels and whether the first lies within a pixel of its place.
          const within = Math.max(Math.abs(first), Math.abs(second)) * 4 <= 6e-9;
          const drawnAt = pixelsOf(rgba, 12);
          const placedAt = pixelsOf(rgbaRows(...expected), 12);
          const where = (value: number) => {
            const [x = -9, y = -9] = drawnAt.get(value)?.[0] ?? [];
            const [px = 0, py = 0] = placedAt.get(value)?.[0] ?? [];
            return { value, pixels: drawnAt.get(value)?.length ?? 0, near: Math.abs(x - px) <= 1 && Math.abs(y - py) <= 1 };
          };
          expect(within ? rgba : { values: [...drawnAt.keys()].toSorted((x, y) => x - y), samples: [...data].map(value => where(value)) }).toStrictEqual(
            within ? rgbaRows(...expected) : { values: [...data], samples: [...data].map(value => ({ value, pixels: 1, near: true })) },
          );
        }),
      );
    });
  });
});

// The page `width` by `height` with `colour` at each pixel [column, row] of `painted` and clear elsewhere.
const paintedAt = (width: number, height: number, painted: ReadonlyArray<readonly [number, number]>, colour: (x: number, y: number) => Rgba): Array<number> => {
  const at = new Set(painted.map(([x, y]) => y * width + x));
  return rgbaRows(...Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => (at.has(y * width + x) ? colour(x, y) : CLEAR))));
};

// The pixels [column, row] from (`x`, `y`) on, `count` of them, each one column right and `down` rows lower than the one before.
const stepped = (x: number, y: number, count: number, across: number, down: number): Array<readonly [number, number]> =>
  Array.from({ length: count }, (_, index) => [x + across * index, y + down * index] as const);

// The page `width` by `height` drawing a 1 by 1 grey image of 77 through `matrix`.
const grey77 = (width: number, height: number, matrix: string): Array<number> => [
  ...drawn(width, height, `q ${matrix} cm /Im1 Do Q`, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(77)).rgba,
];

// ISO 32000-1:2008, 10.6.4 paints the pixels whose centres lie inside an image's square, which leaves a square less than one device pixel across broken or undrawn; such a square is drawn instead as its centre line, one pixel wide: one pixel in each column it spans, or each row where it runs more down than across, the columns chosen by the centre rule on its ends, and in each the pixel its centre line passes through at the column's centre, the lower or right one on a pixel edge, the upper or left one on the page's bottom or right edge. A line spanning no centre covers the pixel holding its midpoint.
describe('images less than a pixel across', () => {
  // Each square, drawn as a 1 by 1 grey image of 77 and as a 1 by 1 stencil mask whose sample 0 paints the fill 0 0 1, and the pixels [column, row] it paints.
  const HAIRLINES: ReadonlyArray<{
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly matrix: string;
    readonly painted: ReadonlyArray<readonly [number, number]>;
  }> = [
    // Device y 9.6 to 10 and x 2 to 22: row 9, its centre line at 9.8, in columns 2 to 21. Flipped and mirrored, the same square.
    { name: 'a horizontal line', width: 24, height: 20, matrix: '20 0 0 0.4 2 10', painted: stepped(2, 9, 20, 1, 0) },
    { name: 'a horizontal line flipped', width: 24, height: 20, matrix: '20 0 0 -0.4 2 10.4', painted: stepped(2, 9, 20, 1, 0) },
    { name: 'a horizontal line mirrored', width: 24, height: 20, matrix: '-20 0 0 0.4 22 10', painted: stepped(2, 9, 20, 1, 0) },
    // Device x 5 to 5.3 and y 3 to 18: column 5 in rows 3 to 17.
    { name: 'a vertical line', width: 10, height: 20, matrix: '0.3 0 0 15 5 2', painted: stepped(5, 3, 15, 0, 1) },
    // Device x 11.6 to 12 and y 8 to 28: column 11 in rows 8 to 27.
    { name: 'a line turned a quarter turn', width: 30, height: 30, matrix: '0 20 -0.4 0 12 2', painted: stepped(11, 8, 20, 0, 1) },
    // The centre line runs from (2.9, 24.82679492) by (17.320508, −10), and lies at y 24.48, 23.90, 23.33, 22.75, 22.17, 21.59, 21.02, 20.44, 19.86, 19.28, 18.71, 18.13, 17.55, 16.97, 16.40, 15.82 and 15.24 at the centres of columns 3 to 19.
    {
      name: 'a line turned 30 degrees',
      width: 30,
      height: 30,
      matrix: '17.320508 10 -0.2 0.34641016 3 5',
      painted: [24, 23, 23, 22, 22, 21, 21, 20, 19, 19, 18, 18, 17, 16, 16, 15, 15].map((row, index) => [3 + index, row] as const),
    },
    // The centre line runs from (2.9, 24.9) by (13.6, −13.6): one pixel in each of the 13 columns 3 to 15 whose centres it spans, at y 27.3 − k, where one pixel in each row it spans would be 14.
    { name: 'a line turned 45 degrees', width: 30, height: 30, matrix: '13.6 13.6 -0.2 0.2 3 5', painted: stepped(3, 24, 13, 1, -1) },
    // Device y 9.8 to 10.2: the centre line runs along the edge between rows 9 and 10, and row 10 takes it. Device x 4.8 to 5.2: column 5 takes it.
    { name: 'a horizontal line centred on a pixel edge', width: 24, height: 20, matrix: '20 0 0 0.4 2 9.8', painted: stepped(2, 10, 20, 1, 0) },
    { name: 'a vertical line centred on a pixel edge', width: 10, height: 20, matrix: '0.4 0 0 15 4.8 2', painted: stepped(5, 3, 15, 0, 1) },
    // Device x 2.5 to 21.5: the centre of column 2 lies on the left end and is in, that of column 21 on the right end and is out.
    { name: 'a line whose ends lie on column centres', width: 24, height: 20, matrix: '19 0 0 0.4 2.5 10', painted: stepped(2, 9, 19, 1, 0) },
    // Device x 5.1 to 5.4 and y 4.6 to 4.9, spanning no centre: the pixel holding its midpoint. Device x 5.35 to 5.65 and y 5.35 to 5.65, holding the centre of column 5, row 5.
    { name: 'a dot 0.3 by 0.3', width: 12, height: 10, matrix: '0.3 0 0 0.3 5.1 5.1', painted: [[5, 4]] },
    { name: 'a dot 0.3 by 0.3 round a pixel centre', width: 12, height: 10, matrix: '0.3 0 0 0.3 5.35 4.35', painted: [[5, 5]] },
    // Device y 8.5 to 9.5, one pixel thick: the centre rule paints row 8, whose centre lies on the top side, where a centre line, at 9, would paint row 9. The same holds 1 − 2^-53 and 1 − 5 × 10^-10 thick, within the tolerance of one pixel; 1 − 2 × 10^-9 thick is a hairline, its centre line at 9.000000001, in row 9.
    { name: 'a band one pixel thick', width: 24, height: 20, matrix: '20 0 0 1 2 10.5', painted: stepped(2, 8, 20, 1, 0) },
    { name: 'a band 1 − 2^-53 thick', width: 24, height: 20, matrix: '20 0 0 0.9999999999999999 2 10.5', painted: stepped(2, 8, 20, 1, 0) },
    { name: 'a band 1 − 5 × 10^-10 thick', width: 24, height: 20, matrix: '20 0 0 0.9999999995 2 10.5', painted: stepped(2, 8, 20, 1, 0) },
    { name: 'a band 1 − 2 × 10^-9 thick', width: 24, height: 20, matrix: '20 0 0 0.999999998 2 10.5', painted: stepped(2, 9, 20, 1, 0) },
  ];

  it.each(HAIRLINES)('draws $name as an image and as a stencil mask', ({ width, height, matrix, painted }) => {
    const image = drawn(width, height, `q ${matrix} cm /Im1 Do Q`, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(77));
    const mask = drawn(width, height, `0 0 1 rg q ${matrix} cm /Im1 Do Q`, '/Width 1/Height 1/ImageMask true/BitsPerComponent 1', Uint8Array.of(0));
    expect([[...image.rgba], [...mask.rgba]]).toStrictEqual([
      paintedAt(width, height, painted, () => grey(77)),
      paintedAt(width, height, painted, () => [0, 0, 255, 255]),
    ]);
  });

  it("draws a line along the page's right or bottom edge in the last column or row the page holds", () => {
    // 0.3 0 0 10 9.85 5 cm on a page 10 by 20 puts the image from x 9.85 to 10.15 and device y 5 to 15: its centre line runs down the page's right edge, x 10, and covers column 9 in rows 5 to 14, the column after the edge lying off the page.
    // 10 0 0 0.3 5 −0.15 cm on a page 20 by 10 puts it from x 5 to 15 and device y 9.85 to 10.15: its centre line runs along the page's bottom edge, y 10, and covers row 9 in columns 5 to 14.
    expect([grey77(10, 20, '0.3 0 0 10 9.85 5'), grey77(20, 10, '10 0 0 0.3 5 -0.15')]).toStrictEqual([
      paintedAt(10, 20, stepped(9, 5, 10, 0, 1), () => grey(77)),
      paintedAt(20, 10, stepped(5, 9, 10, 1, 0), () => grey(77)),
    ]);
  });

  it('samples a line along its length, each pixel taking the mean of the samples across it', () => {
    // A 20 by 2 grey image whose sample at column i is 10 + 10i in the top row and 5 + 10i in the bottom: the two rows are reduced onto the line's one cell, 7.5 + 10i, rounded half up to 8 + 10i, and column k takes sample column k − 2, or 21 − k mirrored.
    // A 2 by 15 image whose samples in row r are 10 + 10r and 5 + 10r, drawn 0.3 wide from x 5: row y takes sample row y − 3, 8 + 10 (y − 3).
    // The 20 by 2 image turned a quarter turn, its columns running up the page from device y 28: row y takes sample column 27 − y.
    // A 19 by 1 image of 10 + 10i whose ends lie on the centres of columns 2 and 21: column k takes sample k − 2.
    const wide = '/Width 20/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8';
    const pair = Uint8Array.from([...Array.from({ length: 20 }, (_, index) => 10 + 10 * index), ...Array.from({ length: 20 }, (_, index) => 5 + 10 * index)]);
    const tall = Uint8Array.from(Array.from({ length: 15 }, (_, index) => [10 + 10 * index, 5 + 10 * index]).flat());
    expect([
      [...drawn(24, 20, '20 0 0 0.4 2 10 cm /Im1 Do', wide, pair).rgba],
      [...drawn(24, 20, '-20 0 0 0.4 22 10 cm /Im1 Do', wide, pair).rgba],
      [...drawn(10, 20, '0.3 0 0 15 5 2 cm /Im1 Do', '/Width 2/Height 15/ColorSpace/DeviceGray/BitsPerComponent 8', tall).rgba],
      [...drawn(30, 30, '0 20 -0.4 0 12 2 cm /Im1 Do', wide, pair).rgba],
      [
        ...drawn(
          24,
          20,
          '19 0 0 0.4 2.5 10 cm /Im1 Do',
          '/Width 19/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8',
          Uint8Array.from({ length: 19 }, (_, index) => 10 + 10 * index),
        ).rgba,
      ],
    ]).toStrictEqual([
      paintedAt(24, 20, stepped(2, 9, 20, 1, 0), x => grey(8 + 10 * (x - 2))),
      paintedAt(24, 20, stepped(2, 9, 20, 1, 0), x => grey(8 + 10 * (21 - x))),
      paintedAt(10, 20, stepped(5, 3, 15, 0, 1), (_, y) => grey(8 + 10 * (y - 3))),
      paintedAt(30, 30, stepped(11, 8, 20, 0, 1), (_, y) => grey(8 + 10 * (27 - y))),
      paintedAt(24, 20, stepped(2, 9, 19, 1, 0), x => grey(10 + 10 * (x - 2))),
    ]);
  });

  it('samples a stencil mask along a line, painting where its sample is 0', () => {
    // A 20 by 1 mask of the bits 01011010 11000011 0011 drawn from x 2 to 22 at device y 9.6 to 10: the samples 0, 2, 5, 7, 10 to 13, 16 and 17 are 0 and paint columns 2, 4, 7, 9, 12 to 15, 18 and 19 of row 9.
    const page = drawn(24, 20, '0 0 1 rg 20 0 0 0.4 2 10 cm /Im1 Do', '/Width 20/Height 1/ImageMask true/BitsPerComponent 1', Uint8Array.of(0x5a, 0xc3, 0x30));
    const painted = [2, 4, 7, 9, 12, 13, 14, 15, 18, 19].map(x => [x, 9] as const);
    expect([...page.rgba]).toStrictEqual(paintedAt(24, 20, painted, () => [0, 0, 255, 255]));
  });
});
