import type { TestObject } from '@pdfwright/core/testing';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDocument } from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { magick, runChecked, runText } from '../../../../../scripts/readerOracle.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';

// Every page here is drawn at 144 pixels per inch, two pixels to the point, so that an image placed on a half-point grid starts on a pixel boundary in every renderer, unless its test names another resolution.
const PPI = 144;

type Engine = 'gs' | 'mutool' | 'pdftoppm';
const ENGINES: ReadonlyArray<Engine> = ['gs', 'mutool', 'pdftoppm'];

/** A rendered page as packed 8-bit R, G, B samples, rows from the top. */
interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

interface EngineOptions {
  /** ICC profile bytes Ghostscript takes as the default DeviceCMYK profile. MuPDF, built without ICC support, has none, and Poppler 25.03 refuses the built-in profile as not an input profile, so neither is given one and neither is compared on CMYK. */
  readonly cmykProfile?: Uint8Array;
  /** Ghostscript converts device colours through the first output intent; Poppler and MuPDF read none. */
  readonly outputIntent?: boolean;
  /** The resolution in pixels per inch, PPI unless given. */
  readonly ppi?: number;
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

// Page 1 of `pdf`, with each renderer's anti-aliasing on, overprint simulation off and the CropBox as the image. Ghostscript's ppmraw device writes the same samples as png16m without a PNG to decode. Only the exit code is read: MuPDF warns on standard error on every run that it has no ICC support.
const renderWith = async (engine: Engine, pdf: Uint8Array, options: EngineOptions = {}): Promise<RgbImage> => {
  const ppi = String(options.ppi ?? PPI);
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-image-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
  const profile = path.join(directory.path, 'cmyk.icc');
  if (options.cmykProfile !== undefined) {
    await writeFile(profile, options.cmykProfile);
  }
  if (engine === 'gs') {
    await runChecked('gs', [
      '-q',
      '-dSAFER',
      '-dBATCH',
      '-dNOPAUSE',
      '-sDEVICE=ppmraw',
      `-r${ppi}`,
      '-dGraphicsAlphaBits=4',
      '-dTextAlphaBits=4',
      '-dOverprint=/disable',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      ...(options.cmykProfile === undefined ? [] : [`-sDefaultCMYKProfile=${profile}`]),
      // This Ghostscript has no UseOutputIntent switch; UsePDFX3Profile names the output intent by its index.
      ...(options.outputIntent === true ? ['-dUsePDFX3Profile=0'] : []),
      `-sOutputFile=${output}`,
      input,
    ]);
  } else if (engine === 'mutool') {
    await runChecked('mutool', ['draw', '-q', '-r', ppi, '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  } else {
    await runChecked('pdftoppm', [
      '-r',
      ppi,
      '-f',
      '1',
      '-l',
      '1',
      '-singlefile',
      '-cropbox',
      input,
      // pdftoppm appends .ppm to this prefix.
      path.join(directory.path, 'page'),
    ]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

// The page as renderPage draws it on paper at `ppi` pixels per inch, its alpha dropped after checking that every pixel is opaque and that no image was left undrawn.
const rendered = (pdf: Uint8Array, ppi = PPI): RgbImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: ppi } });
  if (page.warnings.length > 0) {
    throw new Error(`renderPage warned: ${JSON.stringify(page.warnings)}`);
  }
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

// The largest channel difference between the pixels of each rect and the colour expected for it.
const largestFrom = (image: RgbImage, rects: ReadonlyArray<PixelRect>, expected: ReadonlyArray<ReadonlyArray<number>>): number => {
  let largest = 0;
  for (const [index, rect] of rects.entries()) {
    for (let y = rect.top; y < rect.bottom; y++) {
      for (let x = rect.left; x < rect.right; x++) {
        for (let channel = 0; channel < 3; channel++) {
          const value = image.rgb[(y * image.width + x) * 3 + channel] ?? Number.NaN;
          largest = Math.max(largest, Math.abs(value - (expected[index]?.[channel] ?? Number.NaN)));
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

// The figures each comparison measured, written to standard output so that a run shows how far inside its tolerance each one lies.
const report = (what: string, measured: Readonly<Record<string, number>>): void => {
  process.stdout.write(`${what}: ${JSON.stringify(measured)}\n`);
};

/** Image samples packed as an image XObject stores them: rows from the top, each padded to a whole byte, components interleaved, most significant bit first and 16-bit samples high byte first (ISO 32000-1:2008, 8.9.3). */
const pack = (width: number, height: number, components: number, bits: number, sample: (x: number, y: number, component: number) => number): Uint8Array => {
  const rowBytes = Math.ceil((width * components * bits) / 8);
  const bytes = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    let bit = 0;
    for (let x = 0; x < width; x++) {
      for (let component = 0; component < components; component++) {
        const value = sample(x, y, component);
        for (let shift = bits - 1; shift >= 0; shift--) {
          if (((value >> shift) & 1) === 1) {
            const at = y * rowBytes + (bit >> 3);
            bytes[at] = (bytes[at] ?? 0) | (0x80 >> (bit & 7));
          }
          bit++;
        }
      }
    }
  }
  return bytes;
};

/** One image on a test page: its samples, how each sample maps to device pixels, and what is painted under and before it. */
interface ImageFixture {
  readonly name: string;
  /** Samples across and down. */
  readonly width: number;
  readonly height: number;
  /** The image dictionary's entries other than Type, Subtype, Width, Height, Filter, Length and SMask. */
  readonly dictionary: string;
  /** The samples as stored, before any filter. */
  readonly data: Uint8Array;
  /** DCTDecode for data that is already a JPEG file, FlateDecode through this repository's encoder otherwise. */
  readonly filter?: 'dct' | 'flate';
  /** Device pixels a sample covers across and down; 1 by default. */
  readonly scale?: { readonly x: number; readonly y: number };
  /** A soft mask of the image's own size: its dictionary entries other than the ones above, and its samples. */
  readonly smask?: { readonly dictionary: string; readonly data: Uint8Array };
  /** A DeviceRGB colour painted over the image's whole area before it, so that what the image leaves unpainted or partly painted shows over a colour that is not paper. */
  readonly backdrop?: ReadonlyArray<number>;
  /** Operators run before the image is drawn, such as the fill colour a stencil mask paints. */
  readonly before?: string;
}

/** A page of fixtures side by side, and the device pixels each covers. */
interface FixturePage {
  readonly pdf: Uint8Array;
  readonly areas: ReadonlyArray<PixelRect>;
}

// The fixtures placed left to right 5 points apart with their bottoms 5 points up; every size and position is a whole number of pixels, so each sample's edges fall on pixel boundaries wherever the scale is whole.
const fixturePage = (
  fixtures: ReadonlyArray<ImageFixture>,
  extra: { readonly catalog?: string; readonly objects?: ReadonlyArray<TestObject> } = {},
): FixturePage => {
  const sizes = fixtures.map(({ width, height, scale = { x: 1, y: 1 } }) => ({ x: width * scale.x, y: height * scale.y }));
  const pageWidth = 5 + sizes.reduce((sum, size) => sum + size.x / 2 + 5, 0);
  const pageHeight = 10 + Math.max(...sizes.map(size => size.y / 2));
  const objects: Array<TestObject> = [];
  const content: Array<string> = [];
  const areas: Array<PixelRect> = [];
  let left = 5;
  for (const [index, fixture] of fixtures.entries()) {
    const size = sizes[index] ?? { x: 0, y: 0 };
    const [w, h] = [size.x / 2, size.y / 2];
    const number = 10 + index * 2;
    const encoded = fixture.filter === 'dct' ? fixture.data : deflateZlib(fixture.data);
    const smask = fixture.smask === undefined ? '' : `/SMask ${String(number + 1)} 0 R`;
    objects.push({
      number,
      body: streamBody(
        `/Type/XObject/Subtype/Image/Width ${String(fixture.width)}/Height ${String(fixture.height)}${fixture.dictionary}${smask}/Filter/${fixture.filter === 'dct' ? 'DCTDecode' : 'FlateDecode'}`,
        latin1Text(encoded),
      ),
    });
    if (fixture.smask !== undefined) {
      objects.push({
        number: number + 1,
        body: streamBody(
          `/Type/XObject/Subtype/Image/Width ${String(fixture.width)}/Height ${String(fixture.height)}${fixture.smask.dictionary}/Filter/FlateDecode`,
          latin1Text(deflateZlib(fixture.smask.data)),
        ),
      });
    }
    const backdrop = fixture.backdrop === undefined ? '' : `${fixture.backdrop.join(' ')} rg ${String(left)} 5 ${String(w)} ${String(h)} re f `;
    content.push(`q ${backdrop}${fixture.before ?? ''} ${String(w)} 0 0 ${String(h)} ${String(left)} 5 cm /I${String(index)} Do Q`);
    areas.push({ left: left * 2, top: (pageHeight - 5 - h) * 2, right: (left + w) * 2, bottom: (pageHeight - 5) * 2 });
    left += w + 5;
  }
  const xobjects = fixtures.map((_, index) => `/I${String(index)} ${String(10 + index * 2)} 0 R`).join('');
  const pdf = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${extra.catalog ?? ''}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(pageWidth)} ${String(pageHeight)}]/Contents 4 0 R/Resources<</XObject<<${xobjects}>>>>>>`,
        },
        { number: 4, body: streamBody('', content.join('\n')) },
        ...objects,
        ...(extra.objects ?? []),
      ],
    },
  ]).bytes;
  return { pdf, areas };
};

// A rect one pixel in from each edge of `rect`, leaving out the pixels a renderer may anti-alias or snap at the image's edge.
const interior = ({ left, top, right, bottom }: PixelRect): PixelRect => ({ left: left + 1, top: top + 1, right: right - 1, bottom: bottom - 1 });

const fixturePath = (name: string): string => fileURLToPath(new URL(`../../../../../tests/fixtures/icc/${name}`, import.meta.url));

const BUILT_IN = defaultCmykProfile().bytes;

// Ramps in which each sample depends on both coordinates in a way no reflection preserves, so that a vertical or horizontal flip, a transposition or a row read with the wrong stride lands other values on most pixels.
const GRAY_8: ImageFixture = {
  name: '8-bit DeviceGray',
  width: 24,
  height: 14,
  dictionary: '/ColorSpace/DeviceGray/BitsPerComponent 8',
  data: pack(24, 14, 1, 8, (x, y) => (31 + 9 * x + 17 * y + ((x * y) % 7)) % 256),
};

const RGB_8: ImageFixture = {
  name: '8-bit DeviceRGB',
  width: 20,
  height: 12,
  dictionary: '/ColorSpace/DeviceRGB/BitsPerComponent 8',
  data: pack(20, 12, 3, 8, (x, y, c) => [(20 + 11 * x + 3 * y) % 256, (200 - 7 * x + 19 * y + 256) % 256, (60 + 5 * x * y) % 256][c] ?? 0),
};

// The low byte of each 16-bit sample is far from its high byte, so a renderer that read the bytes the wrong way round, or took the low byte, would draw other levels.
const high16 = (x: number, y: number, c: number): number => (40 + 13 * x + 23 * y + 71 * c) % 256;
const RGB_16: ImageFixture = {
  name: '16-bit DeviceRGB',
  width: 18,
  height: 10,
  dictionary: '/ColorSpace/DeviceRGB/BitsPerComponent 16',
  data: pack(18, 10, 3, 16, (x, y, c) => {
    const high = high16(x, y, c);
    return high * 256 + ((high * 37 + 101) % 256);
  }),
};

// 18 two-bit samples fill 4.5 bytes, so each row is padded and a renderer that ignored the padding would shift every row after the first.
const GRAY_2: ImageFixture = {
  name: '2-bit DeviceGray',
  width: 18,
  height: 9,
  dictionary: '/ColorSpace/DeviceGray/BitsPerComponent 2',
  data: pack(18, 9, 1, 2, (x, y) => (x + 3 * y + ((x * y) >> 2)) % 4),
};

// Six palette entries of distinct, unequal channels, read as 4-bit indices from rows of 6.5 bytes.
const PALETTE = [
  [230, 40, 10],
  [20, 180, 60],
  [50, 70, 220],
  [250, 210, 30],
  [120, 30, 160],
  [10, 10, 10],
];
const INDEXED_4: ImageFixture = {
  name: '4-bit Indexed over DeviceRGB',
  width: 13,
  height: 11,
  dictionary: `/ColorSpace[/Indexed/DeviceRGB 5<${PALETTE.flat()
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')}>]/BitsPerComponent 4`,
  data: pack(13, 11, 1, 4, (x, y) => (x + 3 * y + (y >> 2)) % 6),
};

const CMYK_8: ImageFixture = {
  name: '8-bit DeviceCMYK',
  width: 16,
  height: 12,
  dictionary: '/ColorSpace/DeviceCMYK/BitsPerComponent 8',
  data: pack(16, 12, 4, 8, (x, y, c) => [(77 + 9 * x) % 256, (153 + 7 * y) % 256, (26 + 5 * x + 3 * y) % 256, (13 + 4 * y) % 120][c] ?? 0),
};

// An RGB image whose soft mask rises across and down at different rates, drawn over a blue backdrop, so that the mask's rows read upside down or its alpha applied to the backdrop instead of the image would draw other colours.
const SMASKED: ImageFixture = {
  name: '8-bit DeviceRGB with a soft mask',
  width: 22,
  height: 10,
  dictionary: '/ColorSpace/DeviceRGB/BitsPerComponent 8',
  data: pack(22, 10, 3, 8, (x, y, c) => [(240 - 5 * x) % 256, (30 + 9 * y) % 256, (90 + 4 * x + 6 * y) % 256][c] ?? 0),
  smask: { dictionary: '/ColorSpace/DeviceGray/BitsPerComponent 8', data: pack(22, 10, 1, 8, (x, y) => (25 + 10 * x + 17 * y) % 256) },
  backdrop: [0.1, 0.3, 0.8],
};

// A stencil of 21 samples a row, padded to 3 bytes, painting an orange over green; sample 0 paints under the default Decode (ISO 32000-1:2008, 8.9.6.2).
const STENCIL: ImageFixture = {
  name: 'a 1-bit stencil mask',
  width: 21,
  height: 11,
  dictionary: '/ImageMask true/BitsPerComponent 1',
  data: pack(21, 11, 1, 1, (x, y) => ((x * 3 + y * 5 + ((x * y) % 3)) % 7 < 3 ? 0 : 1)),
  backdrop: [0.2, 0.6, 0.4],
  before: '0.85 0.35 0.1 rg',
};

const ONE_TO_ONE = [GRAY_8, RGB_8, RGB_16, GRAY_2, INDEXED_4, CMYK_8, SMASKED, STENCIL];
const DEVICE_RGB_AND_GRAY = new Set([GRAY_8, RGB_8, RGB_16, GRAY_2]);

const NO_RECT: PixelRect = { left: 0, top: 0, right: 0, bottom: 0 };

// The page drawn by each of the three renderers with the same options.
const renderEach = async (pdf: Uint8Array, options: EngineOptions = {}): Promise<Record<Engine, RgbImage>> => {
  const [gs, mutool, pdftoppm] = await Promise.all([renderWith('gs', pdf, options), renderWith('mutool', pdf, options), renderWith('pdftoppm', pdf, options)]);
  return { gs, mutool, pdftoppm };
};

// Poppler 25.03 draws an image whose edges fall on pixel boundaries over one more device pixel across and down than the image covers, resampling it to fit (a 24 by 14 sample image drawn one to one covers 25 by 15 pixels), so it agrees with no renderer pixel for pixel on an image drawn one to one, and moves the edges of blocks in a reduced or enlarged image by up to one pixel. It is compared only inside blocks of one colour, 2 pixels in from their edges.
const POPPLER_MARGIN = 2;

describe('images drawn one sample to a device pixel', () => {
  const { pdf, areas } = fixturePage(ONE_TO_ONE);
  const rects = areas.map(interior);

  it('draws each image within 3 levels of Ghostscript on every pixel inside its edge, which a vertical flip of it would miss', async () => {
    const ours = rendered(pdf);
    const gs = await renderWith('gs', pdf, { cmykProfile: BUILT_IN });
    const measured = Object.fromEntries(ONE_TO_ONE.map((fixture, index) => [fixture.name, largestDifference(ours, gs, rects.slice(index, index + 1))]));
    const flipped = Object.fromEntries(
      ONE_TO_ONE.map((fixture, index) => {
        const rect = rects[index] ?? NO_RECT;
        return [fixture.name, largestDifference(flippedWithin(ours, rect), gs, [rect])];
      }),
    );
    report('one to one against Ghostscript', measured);
    report('one to one, flipped, against Ghostscript', flipped);
    // 3 levels: each sample lands on one device pixel in both renderers, so what remains is colour conversion (Ghostscript converts CMYK through its own LittleCMS transforms, measured 1 level from renderPage here) and the rounding of soft-mask and stencil compositing (1 level).
    expect(beyond(measured, 3)).toStrictEqual([]);
    // Every fixture differs from its own vertical flip by more than the tolerance, so a renderer that drew row 0 at the bottom of the unit square could not pass.
    expect(Object.entries(flipped).filter(([, value]) => value <= 3)).toStrictEqual([]);
  });

  it('draws each DeviceRGB and DeviceGray image within 1 level of Ghostscript and MuPDF on every pixel inside its edge', async () => {
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    const measured: Record<string, number> = {};
    for (const [index, fixture] of ONE_TO_ONE.entries()) {
      if (DEVICE_RGB_AND_GRAY.has(fixture)) {
        for (const engine of ['gs', 'mutool'] as const) {
          measured[`${fixture.name}, ${engine}`] = largestDifference(ours, engines[engine], rects.slice(index, index + 1));
        }
      }
    }
    report('device RGB and grey against Ghostscript and MuPDF', measured);
    // 1 level: no colour conversion applies to device RGB and grey samples drawn to an sRGB page, and MuPDF rounds a 16-bit sample to 8 bits in another direction (measured 1 level, every other figure 0).
    expect(beyond(measured, 1)).toStrictEqual([]);
  });
});

// The rects of `area` covering each block of `blockX` by `blockY` device pixels, `margin` pixels in from each block's edges.
const blockRects = (area: PixelRect, blockX: number, blockY: number, margin: number): Array<PixelRect> => {
  const rects: Array<PixelRect> = [];
  for (let top = area.top; top + blockY <= area.bottom; top += blockY) {
    for (let left = area.left; left + blockX <= area.right; left += blockX) {
      rects.push({ left: left + margin, top: top + margin, right: left + blockX - margin, bottom: top + blockY - margin });
    }
  }
  return rects;
};

// A DeviceRGB colour for the block at (bx, by), with three unequal channels that no reflection of the block grid preserves and that jump between neighbouring blocks.
const blockColour = (bx: number, by: number, c: number): number =>
  [(30 + 19 * bx + 7 * by) % 256, (220 - 13 * bx + 23 * by + 512) % 256, (5 + 11 * bx * by + 3 * by) % 256][c] ?? 0;

// An 8-bit DeviceRGB image of `columns` by `rows` blocks, each `block` samples square and of one colour.
const blockImage = (name: string, columns: number, rows: number, block: number, scale: { readonly x: number; readonly y: number }): ImageFixture => ({
  name,
  width: columns * block,
  height: rows * block,
  dictionary: '/ColorSpace/DeviceRGB/BitsPerComponent 8',
  data: pack(columns * block, rows * block, 3, 8, (x, y, c) => blockColour(Math.floor(x / block), Math.floor(y / block), c)),
  scale,
});

describe('reduced images', () => {
  const FACTORS = [2, 4, 8];

  it('draws each block of factor by factor samples of an image reduced by 2, 4 and 8 as its colour, within 1 level of Ghostscript', async () => {
    // Every block of factor by factor samples has a colour of its own and reduces to one pixel, so both a box filter over the block, as renderPage reduces, and one sample from it, as Ghostscript does, give the block's colour there, and a box placed across two blocks does not.
    const fixtures = FACTORS.map(factor => blockImage(`reduced by ${String(factor)}`, 12, 7, factor, { x: 1 / factor, y: 1 / factor }));
    const { pdf, areas } = fixturePage(fixtures);
    const rects = areas.map(interior);
    const ours = rendered(pdf);
    const gs = await renderWith('gs', pdf);
    const measured = Object.fromEntries(fixtures.map((fixture, index) => [fixture.name, largestDifference(ours, gs, rects.slice(index, index + 1))]));
    const flipped = Object.fromEntries(
      fixtures.map((fixture, index) => {
        const rect = rects[index] ?? NO_RECT;
        return [fixture.name, largestDifference(flippedWithin(ours, rect), gs, [rect])];
      }),
    );
    report('reduced against Ghostscript', measured);
    report('reduced, flipped, against Ghostscript', flipped);
    // 1 level, as for device RGB drawn one to one: both renderers draw the block's stored colour, measured 0.
    expect(beyond(measured, 1)).toStrictEqual([]);
    expect(Object.entries(flipped).filter(([, value]) => value <= 1)).toStrictEqual([]);
  });

  it('draws the middle of each region of 6 by 6 blocks of an image reduced by 2, 4 and 8 within 1 level of every renderer', async () => {
    // MuPDF reduces through a filter that reaches one output pixel into the neighbouring block, so it is compared over regions of one colour 6 blocks square, 2 pixels in from each region's edges, where that filter and Poppler's moved edges read the region's colour only.
    const fixtures = FACTORS.map(factor => blockImage(`reduced by ${String(factor)}`, 4, 3, 6 * factor, { x: 1 / factor, y: 1 / factor }));
    const { pdf, areas } = fixturePage(fixtures);
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    const measured: Record<string, number> = {};
    for (const [index, fixture] of fixtures.entries()) {
      const rects = blockRects(areas[index] ?? NO_RECT, 6, 6, POPPLER_MARGIN);
      for (const engine of ENGINES) {
        measured[`${fixture.name}, ${engine}`] = largestDifference(ours, engines[engine], rects);
      }
    }
    report('reduced regions against every renderer', measured);
    // 1 level: every renderer draws the region's stored colour there, measured 0 in each.
    expect(beyond(measured, 1)).toStrictEqual([]);
  });
});

describe('enlarged images', () => {
  // Blocks of 4 by 4 equal samples drawn 3 pixels to a sample across and 2.5 down, so each block covers 12 by 10 pixels. Bilinear sampling between sample centres blends a block with its neighbour only within half a sample, 1.5 and 1.25 pixels, of its edge, and the centre of the second pixel in from an edge lies 1.5 pixels in, so every pixel but the outermost of a block is the block's colour in a renderer that interpolates, as MuPDF does at some scales, and in one that takes the nearest sample, as renderPage and Ghostscript do.
  const fixture = blockImage('enlarged 3 by 2.5', 6, 4, 4, { x: 3, y: 2.5 });

  it('draws each block of 4 by 4 equal samples as its colour inside its outermost pixels, within 1 level of every renderer', async () => {
    const { pdf, areas } = fixturePage([fixture]);
    const area = areas[0] ?? NO_RECT;
    const inside = blockRects(area, 12, 10, 1);
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    const measured = {
      gs: largestDifference(ours, engines.gs, inside),
      mutool: largestDifference(ours, engines.mutool, inside),
      pdftoppm: largestDifference(ours, engines.pdftoppm, blockRects(area, 12, 10, POPPLER_MARGIN)),
    };
    const flipped = largestDifference(flippedWithin(ours, area), engines.gs, inside);
    report('enlarged against every renderer', { ...measured, flippedAgainstGs: flipped });
    // 1 level: every renderer draws the block's stored colour there, measured 0 in each.
    expect(beyond(measured, 1)).toStrictEqual([]);
    expect(flipped).toBeGreaterThan(1);
  });
});

/** An image XObject drawn on a free page: its dictionary entries other than Type, Subtype, Filter and Length, and its samples, which are stored behind FlateDecode. */
interface FreeImage {
  readonly dictionary: string;
  readonly data: Uint8Array;
}

// A page `width` by `height` points whose content `content` draws `images` as /I0, /I1 and so on.
const freePage = (width: number, height: number, content: string, images: ReadonlyArray<FreeImage>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(width)} ${String(height)}]/Contents 4 0 R/Resources<</XObject<<${images.map((_, index) => `/I${String(index)} ${String(10 + index)} 0 R`).join('')}>>>>>>`,
        },
        { number: 4, body: streamBody('', content) },
        ...images.map((image, index) => ({
          number: 10 + index,
          body: streamBody(`/Type/XObject/Subtype/Image${image.dictionary}/Filter/FlateDecode`, latin1Text(deflateZlib(image.data))),
        })),
      ],
    },
  ]).bytes;

// A DeviceRGB image of one sample.
const flat = (red: number, green: number, blue: number): FreeImage => ({
  dictionary: '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8',
  data: Uint8Array.of(red, green, blue),
});

// Nine colours of unequal channels, each far from the others.
const COLOURS: ReadonlyArray<FreeImage> = [
  flat(20, 40, 160),
  flat(200, 120, 40),
  flat(60, 190, 90),
  flat(230, 220, 30),
  flat(130, 20, 170),
  flat(10, 150, 210),
  flat(240, 90, 120),
  flat(90, 60, 20),
  flat(170, 230, 200),
];

// The whole page as one rect.
const wholePage = (image: RgbImage): PixelRect => ({ left: 0, top: 0, right: image.width, bottom: image.height });

// The pixels wholly inside the device rectangle from `left` to `right` and `top` to `bottom`, `margin` more pixels in from each side.
const insideRect = (left: number, top: number, right: number, bottom: number, margin: number): PixelRect => ({
  left: Math.ceil(left) + margin,
  top: Math.ceil(top) + margin,
  right: Math.floor(right) - margin,
  bottom: Math.floor(bottom) - margin,
});

// The unit square coordinates of the device point (x, y) of a page 11 points tall at 144 pixels per inch, the page point (x / 2, 11 − y / 2), under the image matrix `m`.
const unitOf = ([a, b, c, d, e, f]: readonly [number, number, number, number, number, number], x: number, y: number): readonly [number, number] => {
  const [px, py] = [x / 2 - e, 11 - y / 2 - f];
  const det = a * d - b * c;
  return [(d * px - c * py) / det, (a * py - b * px) / det];
};

// Whether module (x, y) of the 21 by 21 pattern lies in one of its three 7 by 7 finder squares, and if so whether it is white there: the ring one module in from the square's edge.
const finder = (x: number, y: number): boolean | undefined => {
  for (const [fx, fy] of [
    [0, 0],
    [14, 0],
    [0, 14],
  ] as const) {
    const [dx, dy] = [x - fx, y - fy];
    if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) {
      const ring = Math.min(dx, dy, 6 - dx, 6 - dy);
      return ring === 1;
    }
  }
  return undefined;
};

// Module (x, y) of the 21 by 21 pattern: its finder squares, and a fixed sequence of 1-bit samples elsewhere, 1 for white.
const patternModule = (x: number, y: number): number => {
  const white = finder(x, y) ?? (x * 7 + y * 13 + ((x * y) % 5)) % 3 === 0;
  return white ? 1 : 0;
};

// A 1-bit DeviceGray image of `width` by `height` samples.
const oneBit = (width: number, height: number, data: Uint8Array): FreeImage => ({
  dictionary: `/Width ${String(width)}/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 1`,
  data,
});

describe('images that abut at fractional device positions', () => {
  // ISO 32000-1:2008, 10.6.4 paints only the pixels whose centres lie inside an image's region, with no averaging over the pixel's area, so where images meet, every pixel is painted by exactly one of them, with no seam. Ghostscript follows that rule, and its pixels are compared everywhere, edges included. MuPDF and Poppler also paint a pixel that an image's edge crosses short of its centre (at an edge 10.4 pixels across, pixel 10), so which image paints such a pixel differs, and they are compared over the pixels 1 pixel or more inside each image, where every renderer paints the image's own colour.
  // Every page is drawn at 144 pixels per inch, two pixels to the point. The images are of one DeviceRGB sample each, so no resampling enters.
  const cases: ReadonlyArray<{ readonly name: string; readonly pdf: Uint8Array; readonly inside: ReadonlyArray<PixelRect> }> = [
    // Two images meeting 10.5 pixels across, on column 10's centre, which the second takes.
    {
      name: 'two images meeting on a pixel centre',
      pdf: freePage(10, 2, 'q 5.25 0 0 2 0 0 cm /I0 Do Q q 4.75 0 0 2 5.25 0 cm /I1 Do Q', COLOURS.slice(0, 2)),
      inside: [insideRect(0, 0, 10.5, 4, 1), insideRect(10.5, 0, 20, 4, 1)],
    },
    // Two images meeting 10.4 pixels across, the second drawn first, so that a renderer painting column 10 with the first, whose edge crosses it short of its centre, shows it.
    {
      name: 'two images meeting short of a pixel centre',
      pdf: freePage(10, 2, 'q 4.8 0 0 2 5.2 0 cm /I1 Do Q q 5.2 0 0 2 0 0 cm /I0 Do Q', COLOURS.slice(0, 2)),
      inside: [insideRect(0, 0, 10.4, 4, 1), insideRect(10.4, 0, 20, 4, 1)],
    },
    // Four strips 5.15 points tall of one colour stacked from y 0, on a page 4 by 21 points: their boundaries lie 10.3, 20.6 and 30.9 pixels up and the top 41.2, so device row 0, centre 0.5 pixels down, is not painted.
    {
      name: 'four strips 5.15 points tall stacked',
      pdf: freePage(4, 21, [0, 5.15, 10.3, 15.45].map(y => `q 4 0 0 5.15 0 ${String(y)} cm /I0 Do Q`).join(' '), COLOURS.slice(0, 1)),
      inside: [insideRect(0, 0.8, 8, 42, 1)],
    },
    // A grid of three by three images of 3.3 by 2.7 points from (0.4, 0.6), each its own colour, on a page 11 by 9 points.
    {
      name: 'a grid of three by three images',
      pdf: freePage(
        11,
        9,
        [0, 1, 2].flatMap(i => [0, 1, 2].map(j => `q 3.3 0 0 2.7 ${String(0.4 + 3.3 * i)} ${String(0.6 + 2.7 * j)} cm /I${String(i * 3 + j)} Do Q`)).join(' '),
        COLOURS,
      ),
      inside: [0, 1, 2].flatMap(i =>
        [0, 1, 2].map(j => insideRect(2 * (0.4 + 3.3 * i), 18 - 2 * (0.6 + 2.7 * (j + 1)), 2 * (0.4 + 3.3 * (i + 1)), 18 - 2 * (0.6 + 2.7 * j), 1)),
      ),
    },
  ];

  it.each(cases)('paints $name as Ghostscript does on every pixel, and as MuPDF and Poppler do inside each image', async ({ name, pdf, inside }) => {
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    const measured = {
      gs: largestDifference(ours, engines.gs, [wholePage(ours)]),
      gsInside: largestDifference(ours, engines.gs, inside),
      mutool: largestDifference(ours, engines.mutool, inside),
      pdftoppm: largestDifference(ours, engines.pdftoppm, inside),
    };
    report(`abutting: ${name}`, measured);
    // 0 levels: DeviceRGB samples reach an sRGB page unconverted in every renderer, and each paints a pixel wholly or not at all.
    expect(beyond(measured, 0)).toStrictEqual([]);
  });

  it('paints two images turned by a rotation that is not a quarter turn as Ghostscript does on every pixel, and as MuPDF and Poppler do 1 pixel or more inside each', async () => {
    // 4 2 -2 4 sends the unit square's sides along (4, 2) and (-2, 4) points, (8, 4) and (-4, 8) pixels; the second image is the first moved by (4, 2) points, so they share a side.
    const matrices = [
      [4, 2, -2, 4, 3.1, 1.3],
      [4, 2, -2, 4, 7.1, 3.3],
    ] as const;
    const pdf = freePage(13, 11, matrices.map((m, index) => `q ${m.join(' ')} cm /I${String(index)} Do Q`).join(' '), COLOURS.slice(0, 2));
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    // The pixels the 3 by 3 block around which lies inside one image: each corner of the block maps into that image's unit square. A device point (x, y) is the page point (x / 2, 11 − y / 2).
    const inside: Array<PixelRect> = [];
    for (let y = 0; y < ours.height; y++) {
      for (let x = 0; x < ours.width; x++) {
        const corners = [
          [x - 1, y - 1],
          [x + 2, y - 1],
          [x - 1, y + 2],
          [x + 2, y + 2],
        ] as const;
        if (matrices.some(m => corners.every(([cx, cy]) => unitOf(m, cx, cy).every(value => value >= 0 && value <= 1)))) {
          inside.push({ left: x, top: y, right: x + 1, bottom: y + 1 });
        }
      }
    }
    const measured = {
      pixelsInside: inside.length,
      gs: largestDifference(ours, engines.gs, inside),
      mutool: largestDifference(ours, engines.mutool, inside),
      pdftoppm: largestDifference(ours, engines.pdftoppm, inside),
      gsWholePage: largestDifference(ours, engines.gs, [wholePage(ours)]),
    };
    report('abutting, rotated', measured);
    expect(measured.pixelsInside).toBeGreaterThan(40);
    // 0 levels: Ghostscript applies the centre rule to a rotated image as well, and inside each image every renderer paints its own colour.
    expect(beyond({ gs: measured.gs, mutool: measured.mutool, pdftoppm: measured.pdftoppm, gsWholePage: measured.gsWholePage }, 0)).toStrictEqual([]);
  });
});

describe('images enlarged by the nearest sample', () => {
  // ISO 32000-1:2008, 8.9.5.3 and Table 89: Interpolate is false by default, so each pixel takes the sample its centre falls in. Every renderer does so at ten times, where Poppler, which draws an image over one more pixel across and down than it covers, still moves module edges by up to 1 pixel; Ghostscript and MuPDF are compared on every pixel, Poppler POPPLER_MARGIN pixels in from each module's edges.
  // A row of three 1-bit samples, black, white and black, and a 21 by 21 pattern of 1-bit modules laid out like a QR code: three 7 by 7 finder squares and modules from a fixed sequence elsewhere.
  const cases = [
    { name: 'three 1-bit samples at ten times', size: [3, 1], image: oneBit(3, 1, Uint8Array.of(0x40)) },
    { name: 'a 21 by 21 1-bit pattern at ten times', size: [21, 21], image: oneBit(21, 21, pack(21, 21, 1, 1, patternModule)) },
  ] as const;

  it.each(cases)(
    'draws $name in its two colours as Ghostscript and MuPDF do on every pixel, and as Poppler does inside each module',
    async ({ name, size, image }) => {
      // The image covers 10 pixels a sample, 5 points, from (2, 2) points, so its edges lie on pixel boundaries.
      const [w, h] = [size[0] * 5, size[1] * 5];
      const pdf = freePage(w + 4, h + 4, `q ${String(w)} 0 0 ${String(h)} 2 2 cm /I0 Do Q`, [image]);
      const ours = rendered(pdf);
      const engines = await renderEach(pdf);
      const area = { left: 4, top: 4, right: 4 + size[0] * 10, bottom: 4 + size[1] * 10 };
      const grey = new Set<number>();
      for (let y = area.top; y < area.bottom; y++) {
        for (let x = area.left; x < area.right; x++) {
          const value = ours.rgb[(y * ours.width + x) * 3] ?? 0;
          if (value !== 0 && value !== 255) {
            grey.add(value);
          }
        }
      }
      const measured = {
        greyLevels: grey.size,
        gs: largestDifference(ours, engines.gs, [wholePage(ours)]),
        mutool: largestDifference(ours, engines.mutool, [wholePage(ours)]),
        pdftoppm: largestDifference(ours, engines.pdftoppm, blockRects(area, 10, 10, POPPLER_MARGIN)),
      };
      report(`nearest: ${name}`, measured);
      // 0 levels: a 1-bit sample is black or white, and every renderer paints each pixel from one sample.
      expect(beyond(measured, 0)).toStrictEqual([]);
    },
  );

  it('draws an 8-bit image enlarged 4.6 by 3.3 times as Ghostscript and MuPDF do 1 pixel or more inside each sample, where interpolation would blend neighbours', async () => {
    // 6 by 4 samples of unequal channels, each 4.6 pixels across and 3.3 down: bilinear sampling would blend each sample with its neighbour within half a sample, 2.3 and 1.65 pixels, of its edges, so the pixels 1 pixel inside a sample show whether a renderer takes the nearest sample.
    const image: FreeImage = {
      dictionary: '/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8',
      data: pack(6, 4, 3, 8, (x, y, c) => blockColour(x, y, c)),
    };
    const pdf = freePage(18, 11, 'q 13.8 0 0 6.6 2 2 cm /I0 Do Q', [image]);
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    // Sample (sx, sy) covers device x from 4 + 4.6 sx and y from 4.8 + 3.3 sy, the page being 22 pixels tall and the image's top 8.6 points up, 4.8 pixels down.
    const inside = Array.from({ length: 24 }, (_, index) => {
      const [sx, sy] = [index % 6, Math.floor(index / 6)];
      return insideRect(4 + 4.6 * sx, 4.8 + 3.3 * sy, 4 + 4.6 * (sx + 1), 4.8 + 3.3 * (sy + 1), 1);
    });
    const measured = { gs: largestDifference(ours, engines.gs, inside), mutool: largestDifference(ours, engines.mutool, inside) };
    report('nearest: 8-bit at 4.6 by 3.3', measured);
    // 0 levels: device RGB samples reach the page unconverted and each of these pixels takes its sample's colour.
    expect(beyond(measured, 0)).toStrictEqual([]);
  });
});

// The pixels of `image` that differ from white paper, as indices in row order.
const paintedPixels = (image: RgbImage): Array<number> =>
  Array.from({ length: image.width * image.height }, (_, pixel) => pixel).filter(pixel => [0, 1, 2].some(channel => image.rgb[pixel * 3 + channel] !== 255));

// How many pixels one of two images paints and the other does not.
const paintedApart = (left: RgbImage, right: RgbImage): number => {
  const [ours, theirs] = [new Set(paintedPixels(left)), new Set(paintedPixels(right))];
  return [...ours].filter(pixel => !theirs.has(pixel)).length + [...theirs].filter(pixel => !ours.has(pixel)).length;
};

describe('images less than a pixel across', () => {
  // ISO 32000-1:2008, 10.6.4 paints only the pixels whose centres lie inside an image's square, which leaves a square less than one device pixel across broken or undrawn; renderPage draws it instead as its centre line, one pixel wide. Each square here lies inside one device row or column, touching no pixel edge and holding no pixel centre across, so the centre rule paints nothing of it, and its ends lie where the renderers' rules for the ends of a line pick the same pixels, so every renderer paints the same pixels at 72 pixels per inch: the columns or rows whose centres the line spans, in the row or column it lies in, or for the dot the one pixel holding it.
  // Elsewhere the renderers differ, and these tests do not compare there: along a line Ghostscript paints the pixels whose centres it spans, MuPDF every pixel it overlaps and Poppler those from the one holding its start to the one holding its end; a line centred on a pixel edge is painted two pixels wide by all three; and a slanted line is painted broken by the centre rule in Ghostscript and MuPDF, a line at 45 degrees not at all in Ghostscript, and as a thicker set of pixels in Poppler. MuPDF and Poppler interpolate the samples along a line, so the samples are compared with Ghostscript alone, which takes the nearest.
  // A grey image of 20 samples 0, 10, … 190 along the line, or of 1 sample of 100 for the dot, and a stencil mask of as many samples, each 0, painting the fill 0 0 1, on a page 30 by 30 points.
  const ramp = Uint8Array.from({ length: 20 }, (_, index) => 10 * index);
  const cases = [
    // Device y 19.55 to 19.95 and x 2.3 to 21.7: row 19, columns 2 to 21.
    { name: 'a horizontal line', matrix: '19.4 0 0 0.4 2.3 10.05', size: [20, 1], painted: 20 },
    // Device x 5.55 to 5.95 and y 8.3 to 27.7: column 5, rows 8 to 27.
    { name: 'a vertical line', matrix: '0.4 0 0 19.4 5.55 2.3', size: [1, 20], painted: 20 },
    // Device x 11.55 to 11.95 and y 8.3 to 27.7: column 11, rows 8 to 27.
    { name: 'a line turned a quarter turn', matrix: '0 19.4 -0.4 0 11.95 2.3', size: [20, 1], painted: 20 },
    // Device x 5.6 to 5.9 and y 24.1 to 24.4: the pixel in column 5, row 24.
    { name: 'a dot 0.3 by 0.3', matrix: '0.3 0 0 0.3 5.6 5.6', size: [1, 1], painted: 1 },
  ] as const;

  it.each(cases)(
    'paints $name, as an image and as a stencil mask, at the pixels every renderer paints and with the samples Ghostscript paints',
    async ({ name, matrix, size: [width, height], painted }) => {
      const dimensions = `/Width ${String(width)}/Height ${String(height)}`;
      const image: FreeImage = { dictionary: `${dimensions}/ColorSpace/DeviceGray/BitsPerComponent 8`, data: width * height === 1 ? Uint8Array.of(100) : ramp };
      const mask: FreeImage = { dictionary: `${dimensions}/ImageMask true/BitsPerComponent 1`, data: new Uint8Array(Math.ceil(width / 8) * height) };
      const measured: Record<string, number> = {};
      for (const [kind, drawn, fill] of [
        ['image', image, ''],
        ['mask', mask, '0 0 1 rg '],
      ] as const) {
        const pdf = freePage(30, 30, `${fill}q ${matrix} cm /I0 Do Q`, [drawn]);
        const ours = rendered(pdf, 72);
        const engines = await renderEach(pdf, { ppi: 72 });
        measured[`${kind}, painted`] = paintedPixels(ours).length;
        for (const engine of ENGINES) {
          measured[`${kind}, ${engine} apart`] = paintedApart(ours, engines[engine]);
        }
        measured[`${kind}, gs levels`] = largestDifference(ours, engines.gs, [wholePage(ours)]);
      }
      report(`hairline: ${name}`, measured);
      expect({ image: measured['image, painted'], mask: measured['mask, painted'] }).toStrictEqual({ image: painted, mask: painted });
      // 0: every renderer paints these pixels and leaves the rest of the page white, and Ghostscript paints each from one sample, as renderPage does.
      expect(beyond(Object.fromEntries(Object.entries(measured).filter(([key]) => !key.endsWith('painted'))), 0)).toStrictEqual([]);
    },
  );
});

// A PPM or PGM header and samples for ImageMagick to read from standard input.
const netpbm = (magic: 'P5' | 'P6', width: number, height: number, samples: Uint8Array): Uint8Array =>
  Uint8Array.of(...new TextEncoder().encode(`${magic}\n${String(width)} ${String(height)}\n255\n`), ...samples);

describe('JPEG images', () => {
  // Smooth ramps of unequal channels, which a baseline JPEG at quality 90 keeps close to the samples, so that the comparison is of the decoders and not of ringing at sharp edges. Chroma is not subsampled: renderPage upsamples subsampled chroma by replication, as libjpeg does with fancy upsampling off (decodeJpeg.oracle.test.ts compares it with djpeg -nosmooth), and Ghostscript and MuPDF each drew this ramp subsampled 2 by 2 up to 5 levels from it.
  const rgbRamp = pack(32, 24, 3, 8, (x, y, c) => [40 + 5 * x + 2 * y, 200 - 4 * x + 2 * y, 90 + 3 * y + ((x * y) >> 4)][c] ?? 0);
  const grayRamp = pack(30, 20, 1, 8, (x, y) => 20 + 6 * x + 3 * y);

  it('draws baseline DeviceRGB and DeviceGray JPEG images within 3 levels of Ghostscript and MuPDF on every pixel inside their edges', async () => {
    const [rgb, gray] = await Promise.all([
      magick(['ppm:-', '-sampling-factor', '1x1,1x1,1x1', '-quality', '90', 'jpeg:-'], netpbm('P6', 32, 24, rgbRamp)),
      magick(['pgm:-', '-quality', '90', 'jpeg:-'], netpbm('P5', 30, 20, grayRamp)),
    ]);
    const fixtures: ReadonlyArray<ImageFixture> = [
      { name: 'DeviceRGB', width: 32, height: 24, dictionary: '/ColorSpace/DeviceRGB/BitsPerComponent 8', data: rgb, filter: 'dct' },
      { name: 'DeviceGray', width: 30, height: 20, dictionary: '/ColorSpace/DeviceGray/BitsPerComponent 8', data: gray, filter: 'dct' },
    ];
    const { pdf, areas } = fixturePage(fixtures);
    const rects = areas.map(interior);
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    const measured: Record<string, number> = {};
    const flipped: Record<string, number> = {};
    for (const [index, fixture] of fixtures.entries()) {
      for (const engine of ['gs', 'mutool'] as const) {
        measured[`${fixture.name}, ${engine}`] = largestDifference(ours, engines[engine], rects.slice(index, index + 1));
      }
      flipped[fixture.name] = largestDifference(flippedWithin(ours, rects[index] ?? NO_RECT), engines.gs, rects.slice(index, index + 1));
    }
    report('JPEG against Ghostscript and MuPDF', measured);
    report('JPEG, flipped, against Ghostscript', flipped);
    // 3 levels: both decoders compute the inverse DCT and the YCbCr conversion in their own arithmetic, libjpeg's in fixed point, which moves a sample by a level or two (measured 2 for DeviceRGB, 0 for DeviceGray).
    expect(beyond(measured, 3)).toStrictEqual([]);
    expect(Object.entries(flipped).filter(([, value]) => value <= 3)).toStrictEqual([]);
  });
});

// LittleCMS 2.16 from CMYK through `profile` into sRGB2014.icc, relative colorimetric with black point compensation as the renderer and Ghostscript convert, exact per colour (-c0), rounded and clipped to 8 bits (-e); input components in percent.
const littleCms = async (profile: string, colours: ReadonlyArray<ReadonlyArray<number>>): Promise<Array<Array<number>>> => {
  const input = colours.map(colour => colour.map(component => String(component * 100)).join(' ')).join('\n');
  const output = await runText('transicc', ['-n', `-i${profile}`, `-o${fixturePath('sRGB2014.icc')}`, '-t1', '-b', '-c0', '-e'], `${input}\n`);
  const rows = output
    .trim()
    .split(/\r?\n/u)
    .map(line => line.trim().split(/\s+/u).map(Number));
  if (rows.length !== colours.length || !rows.every(row => row.length === 3 && row.every(value => Number.isInteger(value)))) {
    throw new Error(`transicc gave ${JSON.stringify(rows)} for ${String(colours.length)} colours`);
  }
  return rows;
};

type ProfileName = 'built-in' | 'fogra28l.icc' | 'synthetic-cmyk.icc';

const PROFILES = new Map<ProfileName, Uint8Array>([
  ['built-in', BUILT_IN],
  ['fogra28l.icc', new Uint8Array(await readFile(fixturePath('fogra28l.icc')))],
  ['synthetic-cmyk.icc', new Uint8Array(await readFile(fixturePath('synthetic-cmyk.icc')))],
]);
const profileBytes = (name: ProfileName): Uint8Array => PROFILES.get(name) ?? new Uint8Array();

// LittleCMS through the named profile, written to a file of its own.
const throughProfile = async (name: ProfileName, colours: ReadonlyArray<ReadonlyArray<number>>): Promise<Array<Array<number>>> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-profile-'));
  const file = path.join(directory.path, name);
  await writeFile(file, profileBytes(name));
  // Awaited here, before the directory is removed.
  return await littleCms(file, colours);
};

describe('CMYK images', () => {
  // Eight blocks of 6 by 6 samples, four across and two down: a mixture with every component distinct, each process colour alone, a dark mixture, rich black and paper. The stored bytes, not the nominal fractions, are what both sides convert.
  const NOMINAL = [
    [0.3, 0.6, 0.1, 0.05],
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0.15, 0.05, 0.6, 0.4],
    [0, 0, 0, 1],
    [0.8, 0.6, 0.2, 0.1],
    [0, 0, 0, 0],
  ];
  const BYTES = NOMINAL.map(colour => colour.map(component => Math.round(component * 255)));
  const STORED = BYTES.map(colour => colour.map(byte => byte / 255));
  const image: ImageFixture = {
    name: 'CMYK blocks',
    width: 24,
    height: 12,
    dictionary: '/ColorSpace/DeviceCMYK/BitsPerComponent 8',
    data: pack(24, 12, 4, 8, (x, y, c) => BYTES[Math.floor(y / 6) * 4 + Math.floor(x / 6)]?.[c] ?? 0),
  };
  const intent = '/OutputIntents[<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(Test)/DestOutputProfile 100 0 R>>]';
  const families: ReadonlyArray<{ readonly name: string; readonly profile: ProfileName; readonly instead: ProfileName; readonly intent: boolean }> = [
    { name: 'the built-in profile', profile: 'built-in', instead: 'fogra28l.icc', intent: false },
    { name: 'fogra28l.icc as the output intent', profile: 'fogra28l.icc', instead: 'built-in', intent: true },
    { name: 'synthetic-cmyk.icc as the output intent', profile: 'synthetic-cmyk.icc', instead: 'built-in', intent: true },
  ];

  it.each(families)('converts each block through $name within 2 levels of LittleCMS and 3 of Ghostscript', async family => {
    const { pdf, areas } = fixturePage(
      [image],
      family.intent
        ? { catalog: intent, objects: [{ number: 100, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflateZlib(profileBytes(family.profile)))) }] }
        : {},
    );
    const rects = blockRects(areas[0] ?? { left: 0, top: 0, right: 0, bottom: 0 }, 6, 6, 1);
    const expected = await throughProfile(family.profile, STORED);
    const wrong = await throughProfile(family.instead, STORED);
    const ours = rendered(pdf);
    const gs = await renderWith('gs', pdf, { cmykProfile: BUILT_IN, outputIntent: family.intent });
    const separation = Math.max(...expected.flatMap((row, index) => row.map((value, channel) => Math.abs(value - (wrong[index]?.[channel] ?? Number.NaN)))));
    const measured = { littleCms: largestFrom(ours, rects, expected), gs: largestDifference(ours, gs, rects), separation };
    report(`cmyk ${family.name}`, measured);
    // The fixture separates the rule from its nearest wrong reading, the other profile, by more than both tolerances together (measured 15, 15 and 36 levels), so a renderer that converts through the wrong profile cannot pass.
    expect(separation).toBeGreaterThan(5);
    // 2 levels: LittleCMS converts each stored colour exactly in floating point and rounds once, where the renderer evaluates the profile's tables in its own arithmetic before rounding, as for flat CMYK fills in renderPage.oracle.test.ts; measured 0 here.
    expect(beyond({ littleCms: measured.littleCms }, 2)).toStrictEqual([]);
    // 3 levels: Ghostscript converts through its own LittleCMS transforms rather than one exact conversion per colour; measured 1, 1 and 0.
    expect(beyond({ gs: measured.gs }, 3)).toStrictEqual([]);
  });
});
