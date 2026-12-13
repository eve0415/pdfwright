import type { TestObject } from '@pdfwright/core/testing';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { runChecked, runText } from '../../../../scripts/readerOracle.ts';

import { defaultCmykProfile } from './colour/defaultCmykProfile.ts';

// Every page here is drawn at 144 pixels per inch, two pixels to the point, so that a box or patch edge on a half-point grid falls on a pixel boundary in every renderer.
const PPI = 144;

type Engine = 'gs' | 'mutool' | 'pdftoppm';

/** A rendered page as packed 8-bit R, G, B samples, rows from the top. */
interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

interface EngineOptions {
  /** ICC profile bytes Ghostscript and Poppler take as the default DeviceCMYK profile; MuPDF, built without ICC support, has none. */
  readonly cmykProfile?: Uint8Array;
  /** Ghostscript converts device colours through the first output intent; Poppler and MuPDF read none. */
  readonly outputIntent?: boolean;
  /** Ghostscript renders as for printing, applying optional content's print usage; otherwise as for viewing. */
  readonly printed?: boolean;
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
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-render-'));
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
      `-r${String(PPI)}`,
      '-dGraphicsAlphaBits=4',
      '-dTextAlphaBits=4',
      '-dOverprint=/disable',
      '-dFirstPage=1',
      '-dLastPage=1',
      '-dUseCropBox',
      ...(options.cmykProfile === undefined ? [] : [`-sDefaultCMYKProfile=${profile}`]),
      // This Ghostscript has no UseOutputIntent switch; UsePDFX3Profile names the output intent by its index.
      ...(options.outputIntent === true ? ['-dUsePDFX3Profile=0'] : []),
      options.printed === true ? '-dPrinted' : '-dPrinted=false',
      `-sOutputFile=${output}`,
      input,
    ]);
  } else if (engine === 'mutool') {
    await runChecked('mutool', ['draw', '-q', '-r', String(PPI), '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  } else {
    await runChecked('pdftoppm', [
      '-r',
      String(PPI),
      '-f',
      '1',
      '-l',
      '1',
      '-singlefile',
      '-cropbox',
      ...(options.cmykProfile === undefined ? [] : ['-defaultcmykprofile', profile]),
      input,
      // pdftoppm appends .ppm to this prefix.
      path.join(directory.path, 'page'),
    ]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

// The page as renderPage draws it on paper at 144 pixels per inch, its alpha dropped after checking that every pixel is opaque.
const rendered = (pdf: Uint8Array, options: Parameters<typeof renderPage>[2] = {}): RgbImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: PPI }, ...options });
  const rgb = new Uint8Array(page.width * page.height * 3);
  for (let pixel = 0; pixel < page.width * page.height; pixel++) {
    if (page.rgba[pixel * 4 + 3] !== 255) {
      throw new Error(`renderPage left pixel ${String(pixel)} not opaque on paper`);
    }
    rgb.set(page.rgba.subarray(pixel * 4, pixel * 4 + 3), pixel * 3);
  }
  return { width: page.width, height: page.height, rgb };
};

interface PageSpec {
  /** The MediaBox, `[0 0 width height]` by default. */
  readonly width: number;
  readonly height: number;
  readonly content: string;
  /** Further page dictionary entries, such as a CropBox or Rotate. */
  readonly entries?: string | undefined;
  /** The entries of the page's Resources dictionary. */
  readonly resources?: string | undefined;
  /** Further catalog entries, such as OutputIntents. */
  readonly catalog?: string | undefined;
  /** Objects numbered from 100. */
  readonly objects?: ReadonlyArray<TestObject> | undefined;
  readonly mediaBox?: string | undefined;
}

const pagePdf = ({ width, height, content, entries = '', resources = '', catalog = '', objects = [], mediaBox }: PageSpec): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox${mediaBox ?? `[0 0 ${String(width)} ${String(height)}]`}/Contents 4 0 R/Resources<<${resources}>>${entries}>>`,
        },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const sameSize = (images: ReadonlyArray<RgbImage>): void => {
  expect(images.map(({ width, height }) => [width, height])).toStrictEqual(images.map(() => [images[0]?.width, images[0]?.height]));
};

// The largest channel difference between two images over the pixels of `rects`.
const largestDifference = (left: RgbImage, right: RgbImage, rects: ReadonlyArray<PixelRect>): number => {
  sameSize([left, right]);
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

// Patches 20 points square, 25 points apart, from 5 points in from the top left of a page `columns` patches wide; read from 2 pixels inside each edge, so that no edge pixel, which a renderer may anti-alias or snap, is compared.
const PATCH = 20;
const PITCH = 25;
const INSET = 2;

const patchLayout = (count: number, columns: number) => {
  const rows = Math.ceil(count / columns);
  const width = 5 + columns * PITCH;
  const height = 5 + rows * PITCH;
  const corners = Array.from({ length: count }, (_, index) => ({
    x: 5 + (index % columns) * PITCH,
    y: height - 5 - Math.floor(index / columns) * PITCH - PATCH,
  }));
  const scale = PPI / 72;
  const rects = corners.map(({ x, y }) => ({
    left: x * scale + INSET,
    top: (height - y - PATCH) * scale + INSET,
    right: (x + PATCH) * scale - INSET,
    bottom: (height - y) * scale - INSET,
  }));
  const fill = (index: number, colour: string): string => {
    const corner = corners[index];
    return corner === undefined ? '' : `${colour} ${String(corner.x)} ${String(corner.y)} ${String(PATCH)} ${String(PATCH)} re f\n`;
  };
  return { width, height, rects, fill };
};

const fixturePath = (name: string): string => fileURLToPath(new URL(`../../../../tests/fixtures/icc/${name}`, import.meta.url));

const hexStream = (number: number, dictionary: string, bytes: Uint8Array): TestObject => ({
  number,
  body: streamBody(`${dictionary}/Filter/ASCIIHexDecode`, `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`),
});

// LittleCMS 2.16 from CMYK through `profile` into sRGB2014.icc, relative colorimetric with black point compensation as Ghostscript converts, exact per colour (-c0), rounded and clipped to 8 bits (-e); input components in percent.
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

const ENGINES: ReadonlyArray<Engine> = ['gs', 'mutool', 'pdftoppm'];

// The page drawn by each of the three renderers with the same options.
const renderEach = async (pdf: Uint8Array, options: EngineOptions = {}): Promise<Record<Engine, RgbImage>> => {
  const [gs, mutool, pdftoppm] = await Promise.all([renderWith('gs', pdf, options), renderWith('mutool', pdf, options), renderWith('pdftoppm', pdf, options)]);
  return { gs, mutool, pdftoppm };
};

// The measured differences past `tolerance`, so that a failing assertion that none are names every comparison that missed and by how much.
const beyond = (measured: Readonly<Record<string, number>>, tolerance: number): Array<[string, number]> =>
  Object.entries(measured).filter(([, value]) => !(value <= tolerance));

type ProfileName = 'built-in' | 'fogra28l.icc' | 'synthetic-cmyk.icc';

interface Family {
  readonly name: string;
  /** The profile that converts the patches' CMYK, and the CMYK each patch converts. */
  readonly profile: ProfileName;
  readonly colours: ReadonlyArray<ReadonlyArray<number>>;
  /** The nearest wrong reading: the profile and CMYK a renderer that got the rule wrong would convert. */
  readonly instead: { readonly profile: ProfileName; readonly colours: ReadonlyArray<ReadonlyArray<number>> };
  /** The operators that set each patch's colour. */
  readonly paints: ReadonlyArray<string>;
  readonly resources?: string | undefined;
  readonly catalog?: string | undefined;
  readonly objects?: ReadonlyArray<TestObject> | undefined;
  /** How Ghostscript is told which profile applies. */
  readonly gs: EngineOptions;
}

const BUILT_IN = defaultCmykProfile().bytes;
const PROFILES = new Map<ProfileName, Uint8Array>([
  ['built-in', BUILT_IN],
  ['fogra28l.icc', new Uint8Array(await readFile(fixturePath('fogra28l.icc')))],
  ['synthetic-cmyk.icc', new Uint8Array(await readFile(fixturePath('synthetic-cmyk.icc')))],
]);
const profileBytes = (name: ProfileName): Uint8Array => PROFILES.get(name) ?? new Uint8Array();

/** A page of one patch for each of a family's paints, and where the patches lie. */
interface FamilyPage {
  readonly layout: ReturnType<typeof patchLayout>;
  readonly pdf: Uint8Array;
}

const familyPage = (family: Family): FamilyPage => {
  const layout = patchLayout(family.paints.length, 5);
  const content = family.paints.map((paint, index) => layout.fill(index, paint)).join('');
  return {
    layout,
    pdf: pagePdf({ width: layout.width, height: layout.height, content, resources: family.resources, catalog: family.catalog, objects: family.objects }),
  };
};

// LittleCMS through the named profile, written to a file of its own.
const throughProfile = async (name: ProfileName, colours: ReadonlyArray<ReadonlyArray<number>>): Promise<Array<Array<number>>> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-profile-'));
  const file = path.join(directory.path, name);
  await writeFile(file, profileBytes(name));
  // Awaited here, before the directory is removed.
  return await littleCms(file, colours);
};

const intent = (number: number): string =>
  `/OutputIntents[<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(Test)/DestOutputProfile ${String(number)} 0 R>>]`;

describe('page size', () => {
  // Each box's sides are whole multiples of half a point, so its size is a whole number of pixels and no renderer's rounding of the size comes into play. The four quadrants of the 100 by 60 point MediaBox have different colours, so that the part of the page each box shows, and where rotation puts it, can be seen.
  const QUADRANTS = '1 0 0 rg 0 0 50 30 re f 0 0.6 0 rg 0 30 50 30 re f 0 0 1 rg 50 30 50 30 re f 0.9 0.8 0.1 rg 50 0 50 30 re f';
  const cases = [
    { name: 'a MediaBox', entries: '', size: [200, 120] },
    { name: 'a MediaBox off the origin', entries: '', mediaBox: '[0.5 1.5 100.5 61.5]', size: [200, 120] },
    { name: 'a CropBox inside the MediaBox', entries: '/CropBox[10.5 5 90 52.5]', size: [159, 95] },
    { name: 'Rotate 90 with a CropBox', entries: '/CropBox[10.5 5 90 52.5]/Rotate 90', size: [95, 159] },
    { name: 'Rotate 180 with a CropBox', entries: '/CropBox[10.5 5 90 52.5]/Rotate 180', size: [159, 95] },
    { name: 'Rotate 270 with a CropBox', entries: '/CropBox[10.5 5 90 52.5]/Rotate 270', size: [95, 159] },
  ];
  it.each(cases)(
    'draws $name at the size Ghostscript and Poppler give it, with the colours of every renderer away from each edge',
    async ({ entries, mediaBox, size }) => {
      const pdf = pagePdf({ width: 100, height: 60, content: QUADRANTS, entries, mediaBox });
      const ours = rendered(pdf);
      const { gs, mutool, pdftoppm: poppler } = await renderEach(pdf);
      expect([ours, gs, poppler].map(image => [image.width, image.height])).toStrictEqual([size, size, size]);
      // Every pixel whose neighbours all have its colour lies inside one flat device RGB quadrant, which every renderer gives within 1 level, as for the patches below; a box drawn at the wrong place or rotated the wrong way puts another quadrant's colour there.
      const interior: Array<PixelRect> = [];
      for (let y = 1; y < ours.height - 1; y++) {
        for (let x = 1; x < ours.width - 1; x++) {
          const at = (y * ours.width + x) * 3;
          const flat = [-1, 0, 1].every(dy => [-1, 0, 1].every(dx => [0, 1, 2].every(c => ours.rgb[at + (dy * ours.width + dx) * 3 + c] === ours.rgb[at + c])));
          if (flat) {
            interior.push({ left: x, top: y, right: x + 1, bottom: y + 1 });
          }
        }
      }
      expect(interior.length).toBeGreaterThan(ours.width * ours.height * 0.9);
      expect(
        beyond(
          {
            gs: largestDifference(ours, gs, interior),
            mutool: largestDifference(ours, mutool, interior),
            pdftoppm: largestDifference(ours, poppler, interior),
          },
          1,
        ),
      ).toStrictEqual([]);
    },
  );
});

describe('flat patches', () => {
  it('fills device grey and RGB patches within 1 level of every renderer', async () => {
    // Every sixteenth of grey, and RGB triples whose three channels differ, so that a swapped channel or a grey read as another level shows.
    const greys = Array.from({ length: 17 }, (_, index) => index / 16);
    const triples = greys.map((red, index) => [red, ((index * 5) % 17) / 16, ((index * 11) % 17) / 16]);
    const layout = patchLayout(greys.length + triples.length, 9);
    const content = [
      ...greys.map((grey, index) => layout.fill(index, `${String(grey)} g`)),
      ...triples.map((triple, index) => layout.fill(greys.length + index, `${triple.join(' ')} rg`)),
    ].join('');
    const pdf = pagePdf({ width: layout.width, height: layout.height, content });
    const ours = rendered(pdf);
    const engines = await renderEach(pdf);
    // The renderers round the exact level differently (MuPDF truncates, Ghostscript and Poppler round half levels in no fixed direction), and those levels differ by at most 1 between any two of them.
    expect(beyond(Object.fromEntries(ENGINES.map(engine => [engine, largestDifference(ours, engines[engine], layout.rects)])), 1)).toStrictEqual([]);
  });

  // Each process colour alone, mixtures with every component distinct, rich black and paper.
  const CMYK = [
    [0.5, 0.25, 0, 0.25],
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
    [0.3, 0.7, 0.1, 0],
    [0.15, 0.05, 0.6, 0.4],
    [0.8, 0.6, 0.2, 0.1],
    [0.45, 0.2, 0.7, 0.7],
    [0, 0, 0, 0],
  ];
  const processPaints = CMYK.map(colour => `${colour.join(' ')} k`);

  // A Separation whose tint transform is a Type 2 function with a non-zero C0 and exponent 2 (ISO 32000-1:2008, 7.10.3), so that the alternate at tint 0.3 is C0 + 0.09 × (C1 − C0), where a linear reading gives C0 + 0.3 × (C1 − C0).
  const C0 = [0.05, 0, 0.2, 0];
  const C1 = [0, 0.6, 0.9, 0.1];
  const TINTS = [0.3, 0.55, 0.8, 1, 0.1];
  const alternate = (tint: number, exponent: number): Array<number> => C0.map((low, index) => low + tint ** exponent * ((C1[index] ?? 0) - low));

  const FAMILIES: ReadonlyArray<Family> = [
    {
      name: 'DeviceCMYK through the built-in profile',
      profile: 'built-in',
      colours: CMYK,
      instead: { profile: 'fogra28l.icc', colours: CMYK },
      paints: processPaints,
      gs: { cmykProfile: BUILT_IN },
    },
    ...(['fogra28l.icc', 'synthetic-cmyk.icc'] as const).map((profile): Family => ({
      name: `DeviceCMYK through ${profile} as the output intent`,
      profile,
      colours: CMYK,
      instead: { profile: 'built-in', colours: CMYK },
      paints: processPaints,
      catalog: intent(100),
      objects: [hexStream(100, '/N 4', profileBytes(profile))],
      gs: { cmykProfile: BUILT_IN, outputIntent: true },
    })),
    {
      name: 'an ICCBased space through its own profile',
      profile: 'synthetic-cmyk.icc',
      colours: CMYK,
      instead: { profile: 'built-in', colours: CMYK },
      paints: CMYK.map(colour => `/P cs ${colour.join(' ')} sc`),
      resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>',
      objects: [hexStream(100, '/N 4', profileBytes('synthetic-cmyk.icc'))],
      gs: { cmykProfile: BUILT_IN },
    },
    {
      name: "a Separation's evaluated alternate through the built-in profile",
      profile: 'built-in',
      colours: TINTS.map(tint => alternate(tint, 2)),
      instead: { profile: 'built-in', colours: TINTS.map(tint => alternate(tint, 1)) },
      paints: TINTS.map(tint => `/S cs ${String(tint)} scn`),
      resources: '/ColorSpace<</S[/Separation/Orange/DeviceCMYK 100 0 R]>>',
      objects: [{ number: 100, body: `<</FunctionType 2/Domain[0 1]/C0[${C0.join(' ')}]/C1[${C1.join(' ')}]/N 2>>` }],
      gs: { cmykProfile: BUILT_IN },
    },
  ];

  it.each(FAMILIES)('converts $name within 2 levels of LittleCMS and 3 of Ghostscript', async family => {
    const { layout, pdf } = familyPage(family);
    const expected = await throughProfile(family.profile, family.colours);
    const wrong = await throughProfile(family.instead.profile, family.instead.colours);
    const ours = rendered(pdf);
    const gs = await renderWith('gs', pdf, family.gs);
    // The fixture separates the rule from its nearest wrong reading by more than both tolerances together, so a renderer that converts the wrong colour or through the wrong profile cannot pass.
    const separation = Math.max(...expected.flatMap((row, index) => row.map((value, channel) => Math.abs(value - (wrong[index]?.[channel] ?? Number.NaN)))));
    expect(separation).toBeGreaterThan(5);
    // 2 levels: LittleCMS converts each colour exactly in floating point and rounds once, where the renderer evaluates the profile's tables in its own arithmetic before rounding; renderColour.oracle.test.ts holds the conversion to the same bound over 625 colours.
    // 3 levels: Ghostscript converts through its own LittleCMS transforms rather than one exact conversion per colour, and measured 1 level from renderPage here, 2 for the Separation.
    expect(beyond({ littleCms: largestFrom(ours, layout.rects, expected) }, 2)).toStrictEqual([]);
    expect(beyond({ gs: largestDifference(ours, gs, layout.rects) }, 3)).toStrictEqual([]);
  });

  // Ghostscript's own default CMYK profile lands within 2 levels of the built-in one on these patches, so only the output intent families can show that Ghostscript follows the switch it is given.
  it.each(FAMILIES.filter(family => family.gs.outputIntent === true))(
    'takes $name from Ghostscript only when it is told to honour the output intent',
    async family => {
      const { layout, pdf } = familyPage(family);
      const expected = await throughProfile(family.profile, family.colours);
      expect(largestFrom(await renderWith('gs', pdf), layout.rects, expected)).toBeGreaterThan(3);
    },
  );
});

interface Coverage {
  readonly sum: number;
  readonly x: number;
  readonly y: number;
}

// The coverage of a black shape on white, read from the red channel, summed over a cell, and its coverage-weighted centroid in pixels.
const coverage = (image: RgbImage, rect: PixelRect): Coverage => {
  let sum = 0;
  let x = 0;
  let y = 0;
  for (let row = rect.top; row < rect.bottom; row++) {
    for (let column = rect.left; column < rect.right; column++) {
      const value = (255 - (image.rgb[(row * image.width + column) * 3] ?? Number.NaN)) / 255;
      sum += value;
      x += value * (column + 0.5);
      y += value * (row + 0.5);
    }
  }
  return { sum, x: x / sum, y: y / sum };
};

describe('coverage of filled and stroked shapes', () => {
  // A rotation by about 36.87 degrees, so that no edge of a shape drawn under it lies along a pixel row or column: Poppler snaps axis-aligned edges to whole pixels, which would move its sums for a reason of its own.
  const TURN = '0.8 0.6 -0.6 0.8 0 0 cm';
  const CIRCLE = '25 0 m 25 13.807 13.807 25 0 25 c -13.807 25 -25 13.807 -25 0 c -25 -13.807 -13.807 -25 0 -25 c 13.807 -25 25 -13.807 25 0 c';
  const STAR = '0 28 m -16.46 -22.65 l 26.63 8.65 l -26.63 8.65 l 16.46 -22.65 l h';
  const OVERLAPPING = '-28 -18 36 30 re -8 -12 36 30 re';
  // Each shape is drawn in black about the centre of its own cell, scaled by 3; the figures below are before that scale. The joins turn by about 127 degrees on short arms, so that a miter, a round and a bevel join differ by 4 to 6 percent of the stroke's area.
  const SHAPES = [
    { name: 'a triangle', content: '-24.3 -20.7 m 26.1 -15.2 l -3.7 25.9 l f' },
    { name: 'a circle of Bézier curves', content: `${CIRCLE} f` },
    { name: 'a star under the nonzero rule', content: `${TURN} ${STAR} f` },
    { name: 'two overlapping rectangles under the nonzero rule', content: `${TURN} ${OVERLAPPING} f` },
    { name: 'two overlapping rectangles under the even-odd rule', content: `${TURN} ${OVERLAPPING} f*` },
    { name: 'a square under a skewing matrix', content: '0.9 0.3 -0.4 0.6 0 0 cm -20 -20 40 40 re f' },
    { name: 'a butt cap', content: `${TURN} 12 w 0 J -18 0 m 18 0 l S` },
    { name: 'a round cap', content: `${TURN} 12 w 1 J -18 0 m 18 0 l S` },
    { name: 'a projecting square cap', content: `${TURN} 12 w 2 J -18 0 m 18 0 l S` },
    { name: 'a miter join', content: `${TURN} 14 w 0 j -12 -14 m 0 10 l 12 -14 l S` },
    { name: 'a round join', content: `${TURN} 14 w 1 j -12 -14 m 0 10 l 12 -14 l S` },
    { name: 'a bevel join', content: `${TURN} 14 w 2 j -12 -14 m 0 10 l 12 -14 l S` },
    { name: 'a dash with a phase and butt caps', content: `${TURN} 14 w [16 8] 3 d -28 0 m 28 0 l S` },
    { name: 'a dash with round caps', content: `${TURN} 14 w 1 J [10 14] 0 d -28 0 m 28 0 l S` },
    { name: 'a stroked circle', content: `0.7 0 0 0.7 0 0 cm 20 w ${CIRCLE} S` },
    { name: 'a closed stroke under a skewing matrix', content: '0.9 0.3 -0.4 0.6 0 0 cm 14 w -18 -14 m 18 -9 l 0 20 l h S' },
  ];
  const CELL = 200;
  const COLUMNS = 6;
  const rows = Math.ceil(SHAPES.length / COLUMNS);
  const width = COLUMNS * CELL;
  const height = rows * CELL;
  const scale = PPI / 72;
  const cells = SHAPES.map((shape, index) => {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    const centre = { x: column * CELL + CELL / 2, y: height - row * CELL - CELL / 2 };
    return {
      ...shape,
      content: `q 1 0 0 1 ${String(centre.x)} ${String(centre.y)} cm 3 0 0 3 0 0 cm 0 g 0 G ${shape.content} Q\n`,
      rect: { left: column * CELL * scale, top: row * CELL * scale, right: (column + 1) * CELL * scale, bottom: (row + 1) * CELL * scale },
    };
  });

  it('covers each shape within 1 percent of every renderer, centred within 0.25 pixel', async () => {
    const pdf = pagePdf({ width, height, content: cells.map(cell => cell.content).join('') });
    const ours = rendered(pdf, { maxPixels: 4_000_000 });
    const engines = await renderEach(pdf);
    for (const engine of ENGINES) {
      sameSize([ours, engines[engine]]);
    }
    const area: Record<string, number> = {};
    const centroid: Record<string, number> = {};
    for (const cell of cells) {
      const mine = coverage(ours, cell.rect);
      for (const engine of ENGINES) {
        const theirs = coverage(engines[engine], cell.rect);
        area[`${cell.name}, ${engine}`] = Math.abs(mine.sum - theirs.sum) / theirs.sum;
        const dx = mine.x - theirs.x;
        const dy = mine.y - theirs.y;
        centroid[`${cell.name}, ${engine}`] = Math.sqrt(dx * dx + dy * dy);
      }
    }
    // 1 percent: against the exact areas, which renderPage meets to within 0.05 percent, Ghostscript's 16-level coverage inks about 0.16 pixel beyond each edge and Poppler's about 0.06, and MuPDF flattens round caps and joins slightly inside them. The shapes and strokes are drawn large enough, every one at least 24 pixels wide, that these come to under 0.8 percent of each area; a wrong cap, join, dash, fill rule or stroke width moves an area by more.
    expect(beyond(area, 0.01)).toStrictEqual([]);
    // 0.25 pixel: the bias at the edges is spread around each outline, so it moves a centroid by at most about a tenth of a pixel; a shape drawn half a pixel off moves it by 0.5.
    expect(beyond(centroid, 0.25)).toStrictEqual([]);
  });
});

// The pixels of a rectangle given in points on a page `height` points high, read from 2 pixels inside each edge.
const insetRect = (height: number, left: number, bottom: number, right: number, top: number): PixelRect => {
  const scale = PPI / 72;
  return { left: left * scale + INSET, top: (height - top) * scale + INSET, right: right * scale - INSET, bottom: (height - bottom) * scale - INSET };
};

const overprintPage = (state: string): Uint8Array =>
  pagePdf({
    width: 100,
    height: 60,
    content: `0.8 0 0 0 k 10 10 80 40 re f ${state} 0 0.7 0 0 k 40 20 40 20 re f`,
    resources: '/ExtGState<</OP<</OP true/op true/OPM 1>>>>',
  });

// The pixels of the points x `left` to `right`, y 25 to 35, on a page 60 points high, 2 pixels inside each edge.
const knockoutRegion = (left: number, right: number): PixelRect => ({
  left: left * 2 + INSET,
  top: 25 * 2 + INSET,
  right: right * 2 - INSET,
  bottom: 35 * 2 - INSET,
});

// ISO 32000-1:2008, 11.7.4.4: the fill and stroke of B are one object, a knockout of the two, so where the stroke covers the fill it is the stroke over the page, not over the fill. Ghostscript and MuPDF draw it so; Poppler 25.03 composites the stroke over the fill and is left out.
it('draws the stroke of B over the page where it covers the fill, as Ghostscript and MuPDF do, within 1 level', async () => {
  // A red square x 15 to 45 points filled at ca 0.6 and stroked 10 wide in blue at CA 0.3: the stroke covers 10 to 20 and 40 to 50, so x 10 to 15 is the stroke alone, 15 to 20 the stroke over the fill and 22 to 38 the fill alone, each read 2 pixels inside its edges between y 25 and 35.
  const pdf = pagePdf({ width: 60, height: 60, content: '/A gs 1 0 0 rg 0 0 1 RG 10 w 15 15 30 30 re B', resources: '/ExtGState<</A<</ca 0.6/CA 0.3>>>>' });
  const regions = [knockoutRegion(10, 15), knockoutRegion(15, 20), knockoutRegion(22, 38)];
  const ours = rendered(pdf);
  const [gs, mutool] = await Promise.all([renderWith('gs', pdf), renderWith('mutool', pdf)]);
  // MuPDF truncates and Ghostscript rounds the exact levels, which differ by at most 1 between them.
  expect(beyond({ gs: largestDifference(ours, gs, regions), mutool: largestDifference(ours, mutool, regions) }, 1)).toStrictEqual([]);
  // Where the stroke covers the fill it equals the stroke alone, which a stroke composited over the fill, (178, 71, 148), does not.
  expect(
    largestFrom(ours, regions.slice(0, 2), [
      [178, 178, 255],
      [178, 178, 255],
    ]),
  ).toBe(0);
});

it('draws a CMYK patch with overprint set as the same patch without it, within 2 levels', async () => {
  // Magenta painted with overprint over a cyan backdrop: simulated overprint would keep the cyan under the magenta (ISO 32000-1:2008, 8.6.7), which this renderer and every renderer here with overprint simulation off do not.
  const rects = [insetRect(60, 40, 20, 80, 40), insetRect(60, 10, 10, 40, 50)];
  const withOverprint = overprintPage('/OP gs');
  const ours = rendered(withOverprint);
  const without = rendered(overprintPage(''));
  const gs = await renderWith('gs', withOverprint, { cmykProfile: BUILT_IN });
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-profile-'));
  const profile = path.join(directory.path, 'built-in.icc');
  await writeFile(profile, BUILT_IN);
  const [magenta = [], mixed = []] = await littleCms(profile, [
    [0, 0.7, 0, 0],
    [0.8, 0.7, 0, 0],
  ]);
  // The overprinted mixture lies far from magenta alone, so a renderer that simulated overprint would miss by more than the tolerance.
  expect(Math.max(...magenta.map((value, channel) => Math.abs(value - (mixed[channel] ?? Number.NaN))))).toBeGreaterThan(20);
  expect(largestFrom(ours, rects.slice(0, 1), [magenta])).toBeLessThanOrEqual(2);
  // 2 levels for the same renderer, which converts the same colour in both pages; 3 for Ghostscript, as for the CMYK patches.
  expect(beyond({ renderPage: largestDifference(ours, without, rects) }, 2)).toStrictEqual([]);
  expect(beyond({ gs: largestDifference(ours, gs, rects) }, 3)).toStrictEqual([]);
});

// ISO 32000-1:2008, 8.7.3.1: a coloured tiling pattern's cell is repeated at XStep and YStep through its Matrix, and the gaps between cells are left unpainted.
it('repeats a coloured tiling cell as Ghostscript and MuPDF do, within 1 level, leaving the gaps between cells unpainted', async () => {
  // The cell, BBox [0 0 15 10] placed by Matrix [1 0 0 1 5 0], is red over u 0 to 10 and blue over u 10 to 15, repeated every 20 along x and 15 along y; each region lies inside one square, or one gap beside or above a cell, 2 pixels inside its edges.
  const pdf = pagePdf({
    width: 60,
    height: 45,
    content: '/Pattern cs /P scn 0 0 60 45 re f',
    resources: '/Pattern<</P 100 0 R>>',
    objects: [
      {
        number: 100,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 15 10]/XStep 20/YStep 15/Matrix[1 0 0 1 5 0]/Resources<<>>',
          '1 0 0 rg 0 0 10 10 re f 0 0 1 rg 10 0 5 10 re f',
        ),
      },
    ],
  });
  const cells = [0, 1].flatMap(column => [0, 1, 2].map(row => [5 + 20 * column, 15 * row] as const));
  const regions = cells.flatMap(([x, y]) => [
    insetRect(45, x, y, x + 10, y + 10),
    insetRect(45, x + 10, y, x + 15, y + 10),
    insetRect(45, x + 15, y, x + 20, y + 10),
    insetRect(45, x, y + 10, x + 15, y + 15),
  ]);
  const colours = cells.flatMap(() => [
    [255, 0, 0],
    [0, 0, 255],
    [255, 255, 255],
    [255, 255, 255],
  ]);
  const ours = rendered(pdf);
  const [gs, mutool] = await Promise.all([renderWith('gs', pdf), renderWith('mutool', pdf)]);
  expect(largestFrom(ours, regions, colours)).toBe(0);
  expect(beyond({ gs: largestDifference(ours, gs, regions), mutool: largestDifference(ours, mutool, regions) }, 1)).toStrictEqual([]);
});

describe('optional content', () => {
  // Group Off (object 100) is off in the default configuration; group Print (101) is on there and only its print usage turns it off, through the configuration's AS entry for the Print event (ISO 32000-1:2008, 8.11.4.4).
  const pdf = pagePdf({
    width: 100,
    height: 60,
    content: '/OC /Off BDC 1 0 0 rg 10 10 35 40 re f EMC /OC /Print BDC 0 0 1 rg 55 10 35 40 re f EMC',
    resources: '/Properties<</Off 100 0 R/Print 101 0 R>>',
    catalog: '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</OFF[100 0 R]/AS[<</Event/Print/OCGs[101 0 R]/Category[/Print]>>]>>>>',
    objects: [
      { number: 100, body: '<</Type/OCG/Name(Off)>>' },
      { number: 101, body: '<</Type/OCG/Name(Print)/Usage<</Print<</PrintState/OFF>>>>>>' },
    ],
  });
  const rects = [insetRect(60, 10, 10, 45, 50), insetRect(60, 55, 10, 90, 50)];

  it('draws paper for a group that is off and draws a group only a print usage dictionary turns off, as MuPDF and Poppler do', async () => {
    const ours = rendered(pdf);
    expect(
      largestFrom(ours, rects, [
        [255, 255, 255],
        [0, 0, 255],
      ]),
    ).toBe(0);
    const [mutool, poppler, printed] = await Promise.all([renderWith('mutool', pdf), renderWith('pdftoppm', pdf), renderWith('gs', pdf, { printed: true })]);
    // Ghostscript rendering for print applies the print usage and hides both groups, so the second group's drawing above follows from renderPage rendering for viewing, not from a usage dictionary no consumer reads.
    expect(
      largestFrom(printed, rects, [
        [255, 255, 255],
        [255, 255, 255],
      ]),
    ).toBe(0);
    // Within 1 level, as for every device RGB patch; here both colours are exact in every renderer.
    expect(beyond({ mutool: largestDifference(ours, mutool, rects), pdftoppm: largestDifference(ours, poppler, rects) }, 1)).toStrictEqual([]);
  });
});
