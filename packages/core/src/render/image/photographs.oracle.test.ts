import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { magick, runChecked } from '../../../../../scripts/readerOracle.ts';
import { decodeJpeg, decodeJpegRows } from '../../jpeg/decodeJpeg.ts';
import { seededBytes } from '../../testing/seededBytes.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';

// Every page here is A4 as Ghostscript sizes it, 595 by 842 points, drawn at 144 pixels per inch, two pixels to the point, so that it is 1,190 by 1,684 pixels in every renderer.
const PPI = 144;
const PAGE = { width: 595, height: 842 };

// The document's maxDecodedBytes by default, 16 MiB, which each photograph's decoded samples pass.
const DEFAULT_MAX_DECODED_BYTES = 16_777_216;

// renderPage's maxRenderBytes by default, 32 MiB.
const DEFAULT_MAX_RENDER_BYTES = 33_554_432;

type Engine = 'gs' | 'mutool';

/** A rendered page as packed 8-bit R, G, B samples, rows from the top. */
interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

// A binary PPM with 8-bit samples; Ghostscript writes a comment line after the magic number, and exactly one whitespace byte follows the maxval.
const parsePpm = (bytes: Uint8Array): RgbImage => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('the renderer wrote no 8-bit binary PPM');
  }
  const [width, height] = [Number(header[1]), Number(header[2])];
  const rgb = bytes.slice(header[0].length);
  if (rgb.length !== width * height * 3) {
    throw new Error(`a ${String(width)} by ${String(height)} PPM holds ${String(rgb.length)} sample bytes`);
  }
  return { width, height, rgb };
};

const BUILT_IN = defaultCmykProfile().bytes;

// Page 1 of `pdf`, as drawImage.oracle.test.ts renders it: anti-aliasing on, overprint simulation off and the CropBox as the image, Ghostscript given the built-in profile as its default DeviceCMYK profile. MuPDF, built without ICC support, is given none and compared on DeviceRGB only. Only the exit code is read: MuPDF warns on standard error on every run that it has no ICC support. `options` are added to Ghostscript's arguments.
const renderWith = async (engine: Engine, pdf: Uint8Array, options: ReadonlyArray<string> = []): Promise<RgbImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-photograph-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  const profile = path.join(directory.path, 'cmyk.icc');
  await writeFile(input, pdf);
  await writeFile(profile, BUILT_IN);
  if (engine === 'gs') {
    await runChecked('gs', [
      '-q',
      '-dSAFER',
      '-dBATCH',
      '-dNOPAUSE',
      '-sDEVICE=ppmraw',
      `-r${String(PPI)}`,
      '-dGraphicsAlphaBits=4',
      '-dTextAlphaBits=4',
      '-dOverprint=/disable',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      `-sDefaultCMYKProfile=${profile}`,
      ...options,
      `-sOutputFile=${output}`,
      input,
    ]);
  } else {
    await runChecked('mutool', ['draw', '-q', '-r', String(PPI), '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

// The page as renderPage draws it on paper at 144 pixels per inch at its default options, from a document loaded at its defaults, its alpha dropped after checking that every pixel is opaque and that nothing was warned of, an image drawn as the placeholder included.
const rendered = (pdf: Uint8Array): RgbImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: PPI } });
  expect(page.warnings).toStrictEqual([]);
  const rgb = new Uint8Array(page.width * page.height * 3);
  for (let pixel = 0; pixel < page.width * page.height; pixel++) {
    if (page.rgba[pixel * 4 + 3] !== 255) {
      throw new Error(`renderPage left pixel ${String(pixel)} not opaque on paper`);
    }
    rgb.set(page.rgba.subarray(pixel * 4, pixel * 4 + 3), pixel * 3);
  }
  return { width: page.width, height: page.height, rgb };
};

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

// The largest channel difference between two images over the pixels of `rects`.
const largestDifference = (left: RgbImage, right: RgbImage, rects: ReadonlyArray<PixelRect>): number => {
  expect([right.width, right.height]).toStrictEqual([left.width, left.height]);
  let largest = 0;
  for (const rect of rects) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        for (let channel = 0; channel < 3; channel++) {
          const at = (y * left.width + x) * 3 + channel;
          largest = Math.max(largest, Math.abs((left.rgb[at] ?? Number.NaN) - (right.rgb[at] ?? Number.NaN)));
        }
      }
    }
  }
  return largest;
};

// A copy of `image` with the rows inside `rect` reversed, the image a renderer that drew row 0 at the bottom of the unit square would give there.
const flippedWithin = (image: RgbImage, rect: PixelRect): RgbImage => {
  const rgb = image.rgb.slice();
  for (let y = rect.top; y < rect.bottom; y++) {
    const from = (rect.top + rect.bottom - 1 - y) * image.width;
    rgb.set(image.rgb.subarray((from + rect.left) * 3, (from + rect.right) * 3), (y * image.width + rect.left) * 3);
  }
  return { ...image, rgb };
};

// The measured differences past `tolerance`, so that a failing assertion that none are names every comparison that missed and by how much.
const beyond = (measured: Readonly<Record<string, number>>, tolerance: number): Array<[string, number]> =>
  Object.entries(measured).filter(([, value]) => !(value <= tolerance));

// The figures a test measured, written to standard output so that a run shows how far inside its bounds each one lies.
const report = (what: string, measured: Readonly<Record<string, number>>): void => {
  process.stdout.write(`${what}: ${JSON.stringify(measured)}\n`);
};

/** One photograph: its samples, a grid of flat blocks, and where the page draws it. */
interface Photograph {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly components: 3 | 4;
  /** Samples along each side of a block. */
  readonly block: number;
  /** The colour of the block at (bx, by), as stored samples. */
  readonly colour: (bx: number, by: number) => ReadonlyArray<number>;
  /** ImageMagick's arguments from the raw samples on standard input to a JPEG on standard output. */
  readonly encode: ReadonlyArray<string>;
  /** The sampling factor byte of each frame component the JPEG must have. */
  readonly sampling: ReadonlyArray<number>;
  /** The image dictionary's entries beside Type, Subtype, Width, Height, BitsPerComponent, Filter and Length. */
  readonly dictionary: string;
  /** The operands of the `cm` that maps the unit square onto the page. */
  readonly matrix: string;
  /** The device pixel of the image's top left corner, and the device pixels a block covers along each side. */
  readonly origin: { readonly left: number; readonly top: number };
  readonly blockPixels: number;
}

// Samples of `width` by `height` pixels of `components` interleaved components, in blocks of `block` samples each of one colour, rows from the top; each block row's first row is built and copied down.
const blockSamples = (photograph: Photograph): Uint8Array => {
  const { width, height, components, block, colour } = photograph;
  const row = width * components;
  const samples = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    if (y % block !== 0) {
      samples.copyWithin(y * row, (y - 1) * row, y * row);
      continue;
    }
    for (let x = 0; x < width; x++) {
      samples.set(colour(Math.floor(x / block), y / block), y * row + x * components);
    }
  }
  return samples;
};

// The interiors of the blocks that lie whole inside both the image and the page, `margin` device pixels in from each block's edges.
const blockInteriors = (photograph: Photograph, margin: number, pageWidth: number, pageHeight: number): Array<PixelRect> => {
  const { origin, blockPixels, block } = photograph;
  const rects: Array<PixelRect> = [];
  for (let by = 0; (by + 1) * block <= photograph.height && origin.top + (by + 1) * blockPixels <= pageHeight; by++) {
    for (let bx = 0; (bx + 1) * block <= photograph.width && origin.left + (bx + 1) * blockPixels <= pageWidth; bx++) {
      const left = origin.left + bx * blockPixels;
      const top = origin.top + by * blockPixels;
      rects.push({ left: left + margin, top: top + margin, right: left + blockPixels - margin, bottom: top + blockPixels - margin });
    }
  }
  return rects;
};

// One page that draws `jpeg` as image /I through the photograph's matrix, with `decode` in its dictionary.
const photographPdf = (photograph: Photograph, jpeg: Uint8Array, decode: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(PAGE.width)} ${String(PAGE.height)}]/Contents 4 0 R/Resources<</XObject<</I 5 0 R>>>>>>`,
        },
        { number: 4, body: streamBody('', `q ${photograph.matrix} cm /I Do Q`) },
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(photograph.width)}/Height ${String(photograph.height)}${photograph.dictionary}${decode}/BitsPerComponent 8/Filter/DCTDecode`,
            latin1Text(jpeg),
          ),
        },
      ],
    },
  ]).bytes;

// A DeviceRGB colour for the block at (bx, by), with three unequal channels that no reflection of the block grid preserves and that jump between neighbouring blocks.
const rgbBlock = (bx: number, by: number): Array<number> => [
  (30 + 19 * bx + 7 * by) % 256,
  (220 - 13 * bx + 23 * by + 512) % 256,
  (5 + 11 * bx * by + 3 * by) % 256,
];

// 3,000 by 2,000 RGB samples, 18,000,000 bytes decoded, drawn 375 by 250 points with its bottom left corner at (50, 100), four samples to a device pixel: decoded at full scale, eight being the least reduction along both axes that decodes a JPEG with no subsampled component at an eighth, and sixteen one with 2 by 2 subsampled chroma. Blocks of 128 samples are 32 pixels and a whole number of 16 by 16 MCUs, so that no 8 by 8 data unit of luma or of 2 by 2 subsampled chroma straddles two colours, every decoder decodes each block's interior flat, and a box filter and a nearest sample agree there.
const rgbPhotograph = (name: string, factors: string, sampling: ReadonlyArray<number>): Photograph => ({
  name,
  width: 3000,
  height: 2000,
  components: 3,
  block: 128,
  colour: rgbBlock,
  encode: ['-size', '3000x2000', '-depth', '8', 'rgb:-', '-sampling-factor', factors, '-quality', '95', 'jpeg:-'],
  sampling,
  dictionary: '/ColorSpace/DeviceRGB',
  matrix: '375 0 0 250 50 100',
  origin: { left: 100, top: (PAGE.height - 350) * 2 },
  blockPixels: 32,
});

const RGB_PHOTOGRAPHS: ReadonlyArray<Photograph> = [
  rgbPhotograph('4:2:0', '2x2,1x1,1x1', [0x22, 0x11, 0x11]),
  rgbPhotograph('4:4:4', '1x1,1x1,1x1', [0x11, 0x11, 0x11]),
];

// Sixteen inks of unequal, non-symmetric components, each of which the built-in profile takes to sRGB with no channel clipped. Where a channel clips Ghostscript's precomputed transform departs from an exact conversion: C 200 M 30 Y 100 K 10 gives red 12 in Ghostscript and 0 in LittleCMS's transicc and in renderPage, the same for an uncompressed image as for a JPEG.
const INKS: ReadonlyArray<ReadonlyArray<number>> = [
  [51, 153, 26, 13],
  [13, 77, 140, 26],
  [115, 38, 89, 51],
  [166, 102, 26, 0],
  [26, 26, 128, 64],
  [90, 140, 64, 38],
  [38, 115, 166, 13],
  [140, 64, 115, 90],
  [64, 13, 51, 115],
  [102, 179, 90, 26],
  [20, 60, 200, 10],
  [150, 90, 40, 70],
  [77, 38, 13, 153],
  [180, 40, 90, 0],
  [30, 120, 60, 100],
  [110, 150, 150, 20],
];
const inkOf = (bx: number, by: number): ReadonlyArray<number> => INKS[(3 * bx + 7 * by + ((bx * by) % 5)) % INKS.length] ?? [];

// A 600 ppi photograph of A4: 4,960 by 7,016 CMYK samples, 139,202,560 bytes decoded, drawn 595.2 by 841.92 points from the page's top left corner, 600 samples to the inch and so 25 samples to 6 device pixels, which passes the page's right edge by 0.2 point. Blocks of 200 samples are 48 pixels and a whole number of 8 by 8 data units.
// ImageMagick writes CMYK as Adobe applications do: an Adobe APP14 marker with transform 2, YCCK, and each component inverted, a sample of 0 meaning full ink, which decodeJpeg reports as invertedCmyk. ISO 32000-1:2008, 8.9.5.2 and 7.4.8 leave DCTDecode DeviceCMYK samples as decoded, so the dictionary inverts them with Decode [1 0 1 0 1 0 1 0]; Ghostscript does not invert them on the marker's account either, and draws the JPEG with that Decode as it draws the same inks stored uncompressed with none.
const CMYK_PHOTOGRAPH: Photograph = {
  name: 'CMYK',
  width: 4960,
  height: 7016,
  components: 4,
  block: 200,
  colour: inkOf,
  encode: ['-size', '4960x7016', '-depth', '8', 'cmyk:-', '-sampling-factor', '1x1', '-quality', '95', 'jpeg:-'],
  sampling: [0x11, 0x11, 0x11, 0x11],
  dictionary: '/ColorSpace/DeviceCMYK',
  matrix: '595.2 0 0 841.92 0 0.08',
  origin: { left: 0, top: 0 },
  blockPixels: 48,
};
const INVERTING_DECODE = '/Decode[1 0 1 0 1 0 1 0]';

/** A photograph encoded once and the page that draws it. */
interface Encoded {
  readonly jpeg: Uint8Array;
  readonly pdf: Uint8Array;
}

// Each photograph is encoded once for every test that draws it; the raw samples are dropped once ImageMagick has read them.
const encodings = new Map<Photograph, Promise<Encoded>>();
const encoded = async (photograph: Photograph): Promise<Encoded> => {
  const pending =
    encodings.get(photograph) ??
    magick(photograph.encode, blockSamples(photograph)).then(jpeg => ({
      jpeg,
      pdf: photographPdf(photograph, jpeg, photograph.components === 4 ? INVERTING_DECODE : ''),
    }));
  encodings.set(photograph, pending);
  return await pending;
};

// What the JPEG is, as decodeJpeg reads its headers: a baseline frame in one scan, its components sampled as the photograph asks.
const frameOf = (jpeg: Uint8Array) => {
  const { jpeg: decoded } = decodeJpegRows(jpeg);
  return {
    size: [decoded.width, decoded.height],
    progressive: decoded.progressive,
    scans: decoded.scans,
    sampling: decoded.frameComponents.map(component => component.horizontal * 16 + component.vertical),
    adobeColorTransform: decoded.adobeColorTransform,
    invertedCmyk: decoded.invertedCmyk,
  };
};

const BLOCK_MARGIN = 3;

describe('RGB photographs larger than maxDecodedBytes', () => {
  it.each(RGB_PHOTOGRAPHS)(
    'draws a 3,000 by 2,000 baseline JPEG with $name chroma within 3 levels of Ghostscript and MuPDF inside each block, which a vertical flip of it would miss',
    async photograph => {
      expect(photograph.width * photograph.height * photograph.components).toBeGreaterThan(DEFAULT_MAX_DECODED_BYTES);
      const { jpeg, pdf } = await encoded(photograph);
      expect(frameOf(jpeg)).toStrictEqual({
        size: [3000, 2000],
        progressive: false,
        scans: 1,
        sampling: photograph.sampling,
        adobeColorTransform: undefined,
        invertedCmyk: false,
      });
      const ours = rendered(pdf);
      const [gs, mutool] = await Promise.all([renderWith('gs', pdf), renderWith('mutool', pdf)]);
      const rects = blockInteriors(photograph, BLOCK_MARGIN, ours.width, ours.height);
      // 23 by 15 whole blocks.
      expect(rects).toHaveLength(345);
      const area: PixelRect = { left: 100, top: photograph.origin.top, right: 850, bottom: photograph.origin.top + 500 };
      const measured = { gs: largestDifference(ours, gs, rects), mutool: largestDifference(ours, mutool, rects) };
      const flipped = largestDifference(flippedWithin(ours, area), gs, rects);
      report(`${photograph.name} photograph`, { ...measured, flippedAgainstGs: flipped });
      // 3 levels: the blocks' interiors decode flat in every decoder, so what remains is each decoder's inverse DCT and YCbCr conversion in its own arithmetic, libjpeg's in fixed point, as for the JPEG images of drawImage.oracle.test.ts; a margin of 3 pixels leaves out the pixel at each block's edge that MuPDF's reduction filter blends with the next block.
      expect(beyond(measured, 3)).toStrictEqual([]);
      expect(flipped).toBeGreaterThan(3);
    },
    120_000,
  );
});

describe('a 600 ppi CMYK photograph of A4', () => {
  it('draws 4,960 by 7,016 CMYK samples within 3 levels of Ghostscript inside each block, which drawing the samples uninverted would miss', async () => {
    const photograph = CMYK_PHOTOGRAPH;
    expect(photograph.width * photograph.height * photograph.components).toBeGreaterThan(DEFAULT_MAX_DECODED_BYTES);
    const { jpeg, pdf } = await encoded(photograph);
    expect(frameOf(jpeg)).toStrictEqual({
      size: [4960, 7016],
      progressive: false,
      scans: 1,
      sampling: photograph.sampling,
      adobeColorTransform: 2,
      invertedCmyk: true,
    });
    const ours = rendered(pdf);
    const gs = await renderWith('gs', pdf);
    const rects = blockInteriors(photograph, BLOCK_MARGIN, ours.width, ours.height);
    // 24 by 35 whole blocks inside the page.
    expect(rects).toHaveLength(840);
    const uninverted = rendered(photographPdf(photograph, jpeg, ''));
    const measured = { gs: largestDifference(ours, gs, rects), uninvertedAgainstGs: largestDifference(uninverted, gs, rects) };
    report('CMYK photograph', measured);
    // 3 levels: Ghostscript converts through its own LittleCMS transforms rather than one exact conversion per colour, as for the CMYK images of drawImage.oracle.test.ts, and both decoders invert YCCK in their own arithmetic.
    expect(beyond({ gs: measured.gs }, 3)).toStrictEqual([]);
    expect(measured.uninvertedAgainstGs).toBeGreaterThan(3);
  }, 300_000);
});

// A triangle wave of period 1 between 0 and 1.
const triangle = (t: number): number => 2 * Math.abs(t - Math.floor(t + 0.5));

// 1,920 by 1,152 RGB samples like a photograph: smooth ramps, colour that swings over periods of 46 to 52 samples, slowly enough that a filter averaging each device pixel's samples follows it but quickly enough that the mean of 16 by 16 samples, which the DC term of a 2 by 2 subsampled chroma data unit gives, departs from the mean of a device pixel's 12 by 12, and seeded noise of up to 7 levels in each channel.
const SMOOTH = { width: 1920, height: 1152 } as const;
const smoothSamples = (): Uint8Array => {
  const { width, height } = SMOOTH;
  const noise = seededBytes(width * height * 3, 2024);
  const samples = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3;
      const jitter = (channel: number): number => ((noise[at + channel] ?? 0) >> 4) - 7;
      samples[at] = Math.round(40 + (150 * x) / width + 50 * triangle(y / 52) + jitter(0));
      samples[at + 1] = Math.round(50 + (120 * y) / height + 60 * triangle(x / 48) + jitter(1));
      samples[at + 2] = Math.round(60 + 140 * triangle((x + y) / 46) + jitter(2));
    }
  }
  return samples;
};

// Drawn 80 by 48 points from (50, 100), 160 by 96 device pixels at 144 pixels per inch: twelve samples to a device pixel along each axis, past the eightfold reduction at which a JPEG with every component at full resolution is decoded at an eighth of its size, short of the sixteenfold across at which one with chroma halved across is, so that each is decoded at full scale and box-averaged.
const REDUCED = { left: 100, top: (PAGE.height - 148) * 2, width: 160, height: 96 } as const;

const smoothPdf = (jpeg: Uint8Array): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(PAGE.width)} ${String(PAGE.height)}]/Contents 4 0 R/Resources<</XObject<</I 5 0 R>>>>>>`,
        },
        { number: 4, body: streamBody('', 'q 80 0 0 48 50 100 cm /I Do Q') },
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(SMOOTH.width)}/Height ${String(SMOOTH.height)}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode`,
            latin1Text(jpeg),
          ),
        },
      ],
    },
  ]).bytes;

// The full decode of `jpeg` box-averaged onto the page: each device pixel of REDUCED the rounded mean of the 12 by 12 decoded samples it covers, every other pixel paper white.
const boxAveraged = (jpeg: Uint8Array, page: RgbImage): RgbImage => {
  const decoded = decodeJpeg(jpeg);
  const factor = SMOOTH.width / REDUCED.width;
  const sums = new Float64Array(REDUCED.width * REDUCED.height * 3);
  let y = 0;
  for (const row of decoded.rows()) {
    for (let x = 0; x < SMOOTH.width; x++) {
      for (let channel = 0; channel < 3; channel++) {
        const at = (Math.floor(y / factor) * REDUCED.width + Math.floor(x / factor)) * 3 + channel;
        sums[at] = (sums[at] ?? Number.NaN) + (row[x * 3 + channel] ?? Number.NaN);
      }
    }
    y++;
  }
  const rgb = new Uint8Array(page.width * page.height * 3).fill(255);
  for (let py = 0; py < REDUCED.height; py++) {
    for (let px = 0; px < REDUCED.width; px++) {
      for (let channel = 0; channel < 3; channel++) {
        rgb[((REDUCED.top + py) * page.width + REDUCED.left + px) * 3 + channel] = Math.round(
          (sums[(py * REDUCED.width + px) * 3 + channel] ?? Number.NaN) / (factor * factor),
        );
      }
    }
  }
  return { width: page.width, height: page.height, rgb };
};

describe('subsampled JPEGs reduced between eight and sixteen times', () => {
  it.each([
    ['4:2:0', '2x2,1x1,1x1', [0x22, 0x11, 0x11]],
    ['4:2:2', '2x1,1x1,1x1', [0x21, 0x11, 0x11]],
  ] as const)(
    'draws a photograph-like JPEG with %s chroma as its full decode box-averaged, and as Ghostscript filters it within 10 levels',
    async (name, factors, sampling) => {
      const jpeg = await magick(
        ['-size', `${String(SMOOTH.width)}x${String(SMOOTH.height)}`, '-depth', '8', 'rgb:-', '-sampling-factor', factors, '-quality', '90', 'jpeg:-'],
        smoothSamples(),
      );
      expect(frameOf(jpeg)).toMatchObject({ size: [SMOOTH.width, SMOOTH.height], progressive: false, scans: 1, sampling });
      const pdf = smoothPdf(jpeg);
      const ours = rendered(pdf);
      // Ghostscript takes one sample for each device pixel of a reduced image unless it is asked to filter every image, which InterpolateControl -1 does.
      const gs = await renderWith('gs', pdf, ['-dInterpolateControl=-1']);
      const rects = [{ left: REDUCED.left, top: REDUCED.top, right: REDUCED.left + REDUCED.width, bottom: REDUCED.top + REDUCED.height }];
      const reference = boxAveraged(jpeg, ours);
      const measured = { boxAveraged: largestDifference(ours, reference, rects), gs: largestDifference(ours, gs, rects) };
      report(`${name} JPEG reduced twelve times`, { ...measured, gsAgainstBoxAveraged: largestDifference(gs, reference, rects) });
      // 1 level, as for the reduced images of drawImage.oracle.test.ts: both are box averages of the same decoded samples, apart from where each rounds.
      expect(beyond({ boxAveraged: measured.boxAveraged }, 1)).toStrictEqual([]);
      // 10 levels: Ghostscript's filter weighs samples past each device pixel's own 12 by 12 and decodes in libjpeg's fixed point, and so differs from the box average by itself by up to 8 levels on this fixture (gsAgainstBoxAveraged), where an eighth-scale decode differed by 23 to 32; 2 more levels are for rounding.
      expect(beyond({ gs: measured.gs }, 10)).toStrictEqual([]);
    },
    120_000,
  );
});

/** What one render in a Node process of its own measured. */
interface ProcessMeasure {
  /** The process's peak resident set in bytes, reset to its resident set once the document is loaded, and read again after rendering. */
  readonly before: number;
  readonly after: number;
  /** process.resourceUsage().maxRSS in bytes at the same two points. */
  readonly maxRssBefore: number;
  readonly maxRssAfter: number;
  /** The resident set in bytes when the render returned, read just before the peak, which reads the same unit. */
  readonly resident: number;
  readonly pixels: number;
  readonly warnings: number;
  /** The render gauge's peak, in bytes reserved. */
  readonly peak: number;
  /** The processed bytes the render charged, read from a budget that ran it. */
  readonly processed: number;
  readonly milliseconds: number;
}

const processMeasure = (value: unknown): ProcessMeasure => {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('before' in value && 'after' in value && 'maxRssBefore' in value && 'maxRssAfter' in value && 'resident' in value && 'pixels' in value) ||
    !('warnings' in value && 'peak' in value && 'processed' in value && 'milliseconds' in value)
  ) {
    throw new Error(`the child process wrote ${JSON.stringify(value)}`);
  }
  const { before, after, maxRssBefore, maxRssAfter, resident, pixels, warnings, peak, processed, milliseconds } = value;
  if (
    typeof before !== 'number' ||
    typeof after !== 'number' ||
    typeof maxRssBefore !== 'number' ||
    typeof maxRssAfter !== 'number' ||
    typeof resident !== 'number' ||
    typeof pixels !== 'number' ||
    typeof warnings !== 'number' ||
    typeof peak !== 'number' ||
    typeof processed !== 'number' ||
    typeof milliseconds !== 'number'
  ) {
    throw new TypeError(`the child process wrote ${JSON.stringify(value)}`);
  }
  return { before, after, maxRssBefore, maxRssAfter, resident, pixels, warnings, peak, processed, milliseconds };
};

const CORE = new URL('../../index.ts', import.meta.url).href;
const RENDER_PAGE = new URL('../renderPage.ts', import.meta.url).href;

// Renders page 1 of `pdf` once in a Node process of its own, which strips the source's types as it imports it, so that its peak resident set holds this one render beside the document and nothing the test made. Importing the source peaks above what rendering an RGB photograph adds, so once the document is loaded the garbage is collected and the peak reset to the resident set by writing 5 to /proc/self/clear_refs (Linux 4.0 and later, proc(5)) before it is read; it is read again after the render, which renderPageObserved runs inside a budget so that the same render gives the gauge's peak and the processed bytes.
// The peak is VmHWM from /proc/self/status, which the reset lowers. process.resourceUsage().maxRSS, also in kibibytes, is reported beside it but cannot be reset: Linux keeps in it the peak of the process that spawned this one as of the exec, a test worker whose peak measured up to 183 MiB, above what rendering an RGB photograph reaches.
const measureInProcess = async (pdf: Uint8Array): Promise<ProcessMeasure> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-photograph-memory-'));
  const file = path.join(directory.path, 'page.pdf');
  await writeFile(file, pdf);
  const script = `
    import { readFile, writeFile } from 'node:fs/promises';
    const { createBudget, loadDocument } = await import(${JSON.stringify(CORE)});
    const { renderPageObserved } = await import(${JSON.stringify(RENDER_PAGE)});
    const document = loadDocument(new Uint8Array(await readFile(${JSON.stringify(file)})));
    const budget = createBudget([document]);
    const peakResident = async () => Number(/^VmHWM:\\s+(\\d+) kB$/mu.exec(await readFile('/proc/self/status', 'latin1'))?.[1]) * 1024;
    globalThis.gc();
    await writeFile('/proc/self/clear_refs', '5');
    const before = await peakResident();
    const maxRssBefore = process.resourceUsage().maxRSS * 1024;
    const memories = [];
    const start = performance.now();
    const page = budget.run(() => renderPageObserved(document, 0, { size: { kind: 'resolution', pixelsPerInch: ${String(PPI)} } }, memory => { memories.push(memory); }));
    const milliseconds = performance.now() - start;
    const resident = process.memoryUsage().rss;
    const after = await peakResident();
    const maxRssAfter = process.resourceUsage().maxRSS * 1024;
    process.stdout.write(JSON.stringify({
      before,
      after,
      maxRssBefore,
      maxRssAfter,
      resident,
      pixels: page.width * page.height,
      warnings: page.warnings.length,
      peak: memories[0].peakBytes,
      processed: budget.processedBytes.spent,
      milliseconds,
    }));
  `;
  const child = spawn(process.execPath, ['--expose-gc', '--input-type=module', '--eval', script]);
  const [output, errors, closed] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  if (closed[0] !== 0) {
    throw new Error(`the child process exited ${String(closed[0])}: ${errors}`);
  }
  const value: unknown = JSON.parse(output);
  return processMeasure(value);
};

// The total docs/rendering.md states, in its Memory section, for what rendering holds beside the page's RGBA at the default options.
const guideTotal = async (): Promise<number> => {
  const guide = await readFile(fileURLToPath(new URL('../../../../../docs/rendering.md', import.meta.url)), 'utf8');
  const section = guide.slice(guide.indexOf('\n## Memory\n'));
  const found = /the figures in the table add up to about (\d+(?:\.\d+)?) MiB/u.exec(section);
  if (found === null) {
    throw new Error("docs/rendering.md's Memory section states no total");
  }
  return Number(found[1]) * 2 ** 20;
};

const MIB = 2 ** 20;
const mib = (bytes: number): number => Math.round((bytes / MIB) * 10) / 10;

describe('the memory a photograph is drawn in', () => {
  it.each([...RGB_PHOTOGRAPHS, CMYK_PHOTOGRAPH])(
    'draws the $name photograph in one Node process under the total the guide states beside the page RGBA, its gauge peaking within maxRenderBytes',
    async photograph => {
      const { pdf } = await encoded(photograph);
      const total = await guideTotal();
      const measured = await measureInProcess(pdf);
      const grown = measured.after - measured.before;
      const rgba = measured.pixels * 4;
      report(`${photograph.name} photograph in its own process`, {
        peakResidentMiB: mib(measured.after),
        residentAtReturnMiB: mib(measured.resident),
        grownMiB: mib(grown),
        maxRssBeforeMiB: mib(measured.maxRssBefore),
        maxRssAfterMiB: mib(measured.maxRssAfter),
        boundMiB: mib(total + rgba),
        gaugePeakBytes: measured.peak,
        processedBytes: measured.processed,
        milliseconds: Math.round(measured.milliseconds),
      });
      expect([measured.warnings, measured.pixels]).toStrictEqual([0, 1190 * 1684]);
      // The peak resident set never falls below the resident set read before it, so a peak in kibibytes read as bytes, or none read at all, would fail here.
      expect(measured.after).toBeGreaterThanOrEqual(measured.resident);
      expect(grown).toBeLessThanOrEqual(total + rgba);
      expect(measured.peak).toBeLessThanOrEqual(DEFAULT_MAX_RENDER_BYTES);
    },
    300_000,
  );
});
