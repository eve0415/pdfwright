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

import { runChecked, runText } from '../../../../../scripts/readerOracle.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';

// Every page here is 120 by 60 points drawn at 144 pixels per inch, two pixels to the point, so that an edge on a half-point grid falls on a pixel boundary in every renderer.
const PPI = 144;
const SCALE = PPI / 72;
const WIDTH = 120;
const HEIGHT = 60;

type Engine = 'gs' | 'mutool' | 'pdftoppm';
const ENGINES: ReadonlyArray<Engine> = ['gs', 'mutool', 'pdftoppm'];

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

// Page 1 of `pdf`, with each renderer's anti-aliasing on, overprint simulation off and the CropBox as the image. Ghostscript takes the built-in CMYK profile as its default DeviceCMYK profile when `cmyk` is set; Poppler is given none, since its `-defaultcmykprofile` refuses that profile as not an input profile, and MuPDF, built without ICC support, has none. A missing tool or a failed run throws.
const renderWith = async (engine: Engine, pdf: Uint8Array, cmyk: boolean): Promise<RgbImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-render-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
  if (engine === 'gs') {
    const profile = path.join(directory.path, 'cmyk.icc');
    if (cmyk) {
      await writeFile(profile, BUILT_IN);
    }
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
      ...(cmyk ? [`-sDefaultCMYKProfile=${profile}`] : []),
      '-dPrinted=false',
      `-sOutputFile=${output}`,
      input,
    ]);
  } else if (engine === 'mutool') {
    await runChecked('mutool', ['draw', '-q', '-r', String(PPI), '-b', 'CropBox', '-c', 'rgb', '-O', '0', '-A', '8', '-F', 'pnm', '-o', output, input, '1']);
  } else {
    // pdftoppm appends .ppm to the prefix it is given.
    await runChecked('pdftoppm', ['-r', String(PPI), '-f', '1', '-l', '1', '-singlefile', '-cropbox', input, path.join(directory.path, 'page')]);
  }
  return parsePpm(new Uint8Array(await readFile(output)));
};

interface Ours {
  readonly image: RgbImage;
  readonly warnings: ReadonlyArray<unknown>;
}

// The page as renderPage draws it on paper at 144 pixels per inch, its alpha dropped after checking that every pixel is opaque.
const rendered = (pdf: Uint8Array): Ours => {
  const drawn = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: PPI } });
  const rgb = new Uint8Array(drawn.width * drawn.height * 3);
  for (let pixel = 0; pixel < drawn.width * drawn.height; pixel++) {
    if (drawn.rgba[pixel * 4 + 3] !== 255) {
      throw new Error(`renderPage left pixel ${String(pixel)} not opaque on paper`);
    }
    rgb.set(drawn.rgba.subarray(pixel * 4, pixel * 4 + 3), pixel * 3);
  }
  return { image: { width: drawn.width, height: drawn.height, rgb }, warnings: drawn.warnings };
};

interface PageParts {
  readonly content: string;
  readonly resources: string;
  /** The page's Group entry, none by default. */
  readonly group?: string;
}

type Add = (body: string) => string;

// A one-page PDF 120 by 60 points. `draw` adds its objects, numbered from 100, through `add`, which returns a reference to each.
const page = (draw: (add: Add) => PageParts): Uint8Array => {
  const objects: Array<TestObject> = [];
  const add = (body: string): string => {
    const number = 100 + objects.length;
    objects.push({ number, body });
    return `${String(number)} 0 R`;
  };
  const { content, resources, group = '' } = draw(add);
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Contents 4 0 R${group}/Resources<<${resources}>>>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;
};

// A transparency group attribute dictionary (ISO 32000-1:2008, Table 147).
const transparencyGroup = (colourSpace: string | undefined, entries = ''): string =>
  `/Group<</S/Transparency${colourSpace === undefined ? '' : `/CS/${colourSpace}`}${entries}>>`;

const FULL_PAGE = `[0 0 ${String(WIDTH)} ${String(HEIGHT)}]`;

interface FormSpec {
  readonly bbox?: string;
  readonly group: string;
  readonly resources?: string;
  readonly content: string;
}

const form = (add: Add, { bbox = FULL_PAGE, group, resources = '', content }: FormSpec): string =>
  add(streamBody(`/Type/XObject/Subtype/Form/BBox${bbox}${group}/Resources<<${resources}>>`, content));

// A Flate image of 8-bit samples.
const image = (add: Add, width: number, height: number, entries: string, samples: ReadonlyArray<number>): string =>
  add(
    streamBody(
      `/Type/XObject/Subtype/Image/Width ${String(width)}/Height ${String(height)}/BitsPerComponent 8${entries}/Filter/FlateDecode`,
      latin1Text(deflateZlib(Uint8Array.from(samples))),
    ),
  );

// A 1 by 1 image mask whose one sample paints (ISO 32000-1:2008, 8.9.6.2).
const stencil = (add: Add): string =>
  add(
    streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 1/Filter/FlateDecode', latin1Text(deflateZlib(Uint8Array.of(0)))),
  );

interface MaskSpec {
  readonly subtype?: 'Alpha' | 'Luminosity';
  readonly backdrop?: string;
  readonly transfer?: string;
}

// A soft-mask dictionary (ISO 32000-1:2008, Table 144) whose group is the form `group`.
const softMask = (group: string, { subtype = 'Luminosity', backdrop, transfer }: MaskSpec = {}): string =>
  `<</Type/Mask/S/${subtype}/G ${group}${backdrop === undefined ? '' : `/BC ${backdrop}`}${transfer === undefined ? '' : `/TR ${transfer}`}>>`;

type Rgb = ReadonlyArray<number>;

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const RED: Rgb = [255, 0, 0];

// A colour at `alpha` composited source-over onto white paper (ISO 32000-1:2008, 11.3.6).
const onPaper = (colour: Rgb, alpha: number): Array<number> => colour.map(channel => 255 - alpha * (255 - channel));

// A colour at `alpha` composited source-over onto an opaque backdrop.
const lerp = (backdrop: Rgb, colour: Rgb, alpha: number): Array<number> =>
  backdrop.map((channel, index) => channel * (1 - alpha) + (colour[index] ?? Number.NaN) * alpha);

interface Layer {
  readonly colour: Rgb;
  readonly alpha: number;
}

// Source-over of one straight-alpha colour over another (ISO 32000-1:2008, 11.3.6 and 11.3.7.1), as a group's buffer accumulates its objects.
const over = (top: Layer, bottom: Layer): Layer => {
  const alpha = top.alpha + bottom.alpha * (1 - top.alpha);
  return {
    colour: top.colour.map((channel, index) => (top.alpha * channel + bottom.alpha * (1 - top.alpha) * (bottom.colour[index] ?? Number.NaN)) / alpha),
    alpha,
  };
};

const EMPTY: Layer = { colour: BLACK, alpha: 0 };

// The page's red fill under a soft mask of value `mask`.
const redUnder = (mask: number): Array<number> => onPaper(RED, mask);

interface Sample {
  readonly label: string;
  /** A point in user space, y up, at least 2 points from every edge drawn near it; the 4 by 4 pixels around it are compared. */
  readonly at: readonly [number, number];
  /** The colour ISO 32000-1:2008 gives there, computed by hand. */
  readonly hand: Rgb;
  /** The renderers that draw the rule there, compared with renderPage. */
  readonly engines: ReadonlyArray<Engine>;
  /** The nearest wrong reading of the rule there, computed by hand. */
  readonly wrong?: Rgb;
  /** What a renderer that departs from the rule draws there, as observed. */
  readonly observed?: Partial<Record<Engine, Rgb>>;
}

interface Fixture {
  readonly name: string;
  readonly pdf: Uint8Array;
  readonly samples: ReadonlyArray<Sample>;
  /** Ghostscript converts DeviceCMYK through the built-in profile. */
  readonly cmyk?: boolean;
}

interface Tolerances {
  /** Between renderPage and the hand computation. */
  readonly hand: number;
  /** Between renderPage and each renderer the sample names. */
  readonly engine: number;
}

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

// The 4 by 4 pixels around a point; each sample lies at least 2 points, 4 pixels, from every edge near it, so no anti-aliased edge pixel is compared.
const around = ([x, y]: readonly [number, number]): PixelRect => {
  const column = Math.round(x * SCALE);
  const row = Math.round((HEIGHT - y) * SCALE);
  return { left: column - 2, top: row - 2, right: column + 2, bottom: row + 2 };
};

// The largest channel difference between the pixels of `rect` in `image` and a colour.
const largestFrom = (image: RgbImage, rect: PixelRect, expected: Rgb): number => {
  let largest = 0;
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) {
      for (let channel = 0; channel < 3; channel++) {
        largest = Math.max(largest, Math.abs((image.rgb[(y * image.width + x) * 3 + channel] ?? Number.NaN) - (expected[channel] ?? Number.NaN)));
      }
    }
  }
  return largest;
};

// The largest channel difference between two images of the same size over the pixels of `rect`; images of different sizes differ by infinity.
const largestDifference = (left: RgbImage, right: RgbImage, rect: PixelRect): number => {
  if (left.width !== right.width || left.height !== right.height) {
    return Number.POSITIVE_INFINITY;
  }
  let largest = 0;
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) {
      for (let channel = 0; channel < 3; channel++) {
        const at = (y * left.width + x) * 3 + channel;
        largest = Math.max(largest, Math.abs((left.rgb[at] ?? Number.NaN) - (right.rgb[at] ?? Number.NaN)));
      }
    }
  }
  return largest;
};

// The measured differences past `tolerance`, so that a failing assertion that none are names every comparison that missed and by how much.
const beyond = (measured: Readonly<Record<string, number>>, tolerance: number): Array<[string, number]> =>
  Object.entries(measured).filter(([, value]) => !(value <= tolerance));

// A renderer that departs from the rule is held to what it was observed to draw, within 2 levels for its own rounding, so that a change in it shows here.
const OBSERVED = 2;

interface Misses {
  /** renderPage's warnings: every page here is drawn without approximation, so a warning means a group or mask fell back. */
  readonly warnings: ReadonlyArray<unknown>;
  readonly hand: Array<[string, number]>;
  readonly engines: Array<[string, number]>;
  readonly observed: Array<[string, number]>;
  /** Samples whose nearest wrong reading lies within both tolerances of the rule, where a renderer that drew it could pass. */
  readonly inseparable: Array<[string, number]>;
}

const NO_MISSES: Misses = { warnings: [], hand: [], engines: [], observed: [], inseparable: [] };

// renderPage against the hand computation and against each renderer a sample names, every comparison past its tolerance; each renderer runs only when a sample names it.
const misses = async (fixture: Fixture, tolerance: Tolerances): Promise<Misses> => {
  const ours = rendered(fixture.pdf);
  const used = ENGINES.filter(engine => fixture.samples.some(sample => sample.engines.includes(engine) || sample.observed?.[engine] !== undefined));
  const images = new Map(await Promise.all(used.map(async engine => [engine, await renderWith(engine, fixture.pdf, fixture.cmyk === true)] as const)));
  const fromHand: Record<string, number> = {};
  const fromEngines: Record<string, number> = {};
  const fromObserved: Record<string, number> = {};
  const separation: Record<string, number> = {};
  for (const sample of fixture.samples) {
    const rect = around(sample.at);
    fromHand[sample.label] = largestFrom(ours.image, rect, sample.hand);
    for (const [engine, theirs] of images) {
      if (sample.engines.includes(engine)) {
        fromEngines[`${sample.label}, ${engine}`] = largestDifference(ours.image, theirs, rect);
      }
      const observed = sample.observed?.[engine];
      if (observed !== undefined) {
        fromObserved[`${sample.label}, ${engine}`] = largestFrom(theirs, rect, observed);
      }
    }
    if (sample.wrong !== undefined) {
      const { wrong } = sample;
      separation[sample.label] = Math.max(...sample.hand.map((channel, index) => Math.abs(channel - (wrong[index] ?? Number.NaN))));
    }
  }
  return {
    warnings: ours.warnings,
    hand: beyond(fromHand, tolerance.hand),
    engines: beyond(fromEngines, tolerance.engine),
    observed: beyond(fromObserved, OBSERVED),
    inseparable: Object.entries(separation).filter(([, value]) => !(value > tolerance.hand + tolerance.engine)),
  };
};

const fixturePath = (name: string): string => fileURLToPath(new URL(`../../../../../tests/fixtures/icc/${name}`, import.meta.url));

// LittleCMS 2.16 from CMYK through the built-in profile into sRGB2014.icc, relative colorimetric with black point compensation as Ghostscript converts, exact per colour (-c0), rounded and clipped to 8 bits (-e); input components in percent.
const throughBuiltIn = async (colours: ReadonlyArray<ReadonlyArray<number>>): Promise<Array<Array<number>>> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-profile-'));
  const profile = path.join(directory.path, 'built-in.icc');
  await writeFile(profile, BUILT_IN);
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

// Renderers at 8 bits round a composited level differently: a red fill at 0.3 over white, exactly 178.5, is 179 in Ghostscript, 180 in MuPDF and 178 in Poppler, and red at 0.5 is 127, 129 and 127. So each is held to 2 levels of renderPage, which MuPDF reaches exactly on the group pages; renderPage rounds the exact level once at each composite and is held to 1 of the hand computation.
const DEVICE = { hand: 1, engine: 2 } as const satisfies Tolerances;

interface Paint {
  readonly paint: string;
  readonly colour: Rgb;
}

// A group at alpha 0.3 holding two opaque fills that overlap (ISO 32000-1:2008, 11.4 and 11.6.6): where they overlap the group holds the top fill alone, composited once at 0.3, where an alpha applied to each object would composite the top fill over the bottom one.
const groupedPair = (name: string, colourSpace: string, entries: string, first: Paint, second: Paint): Fixture => ({
  name,
  pdf: page(add => ({
    content: 'q /A gs /F Do Q',
    resources: `/ExtGState<</A<</ca 0.3>>>>/XObject<</F ${form(add, { group: transparencyGroup(colourSpace, entries), content: `${first.paint} 10 10 40 40 re f ${second.paint} 30 20 40 30 re f` })}>>`,
  })),
  samples: [
    { label: 'first fill alone', at: [20, 30], hand: onPaper(first.colour, 0.3), engines: ENGINES },
    { label: 'overlap', at: [40, 35], hand: onPaper(second.colour, 0.3), engines: ENGINES, wrong: lerp(onPaper(first.colour, 0.3), second.colour, 0.3) },
    { label: 'second fill alone', at: [60, 35], hand: onPaper(second.colour, 0.3), engines: ENGINES },
    { label: 'outside the group', at: [100, 30], hand: WHITE, engines: ENGINES },
  ],
});

// The outer group's result at a point composited at 0.4 onto paper.
const outerResult = ({ colour, alpha }: Layer): Array<number> => onPaper(colour, 0.4 * alpha);
const opaque = (colour: Rgb): Layer => ({ colour, alpha: 1 });
// The inner group's opaque content composited at 0.5 into the outer group's buffer.
const inner = (colour: Rgb): Layer => ({ colour, alpha: 0.5 });

// A grey level as a fill and as its RGB triple.
const grey = (level: number): Paint => ({ paint: `${String(level)} g`, colour: [level * 255, level * 255, level * 255] });

// Nested groups at 0.4 and 0.5 with overlaps at both levels: the outer group holds a red and a green fill and the inner group, which holds a blue and a yellow fill; the names are the RGB variant's colours.
const nestedGroups = (name: string, colourSpace: string, [red, green, blue, yellow]: readonly [Paint, Paint, Paint, Paint]): Fixture => {
  return {
    name,
    pdf: page(add => {
      const innerForm = form(add, {
        group: transparencyGroup(colourSpace, '/I true'),
        content: `${blue.paint} 30 20 40 20 re f ${yellow.paint} 55 15 30 20 re f`,
      });
      const outerForm = form(add, {
        group: transparencyGroup(colourSpace, '/I true'),
        resources: `/ExtGState<</B<</ca 0.5>>>>/XObject<</I ${innerForm}>>`,
        content: `${red.paint} 10 10 50 40 re f ${green.paint} 50 30 30 20 re f q /B gs /I Do Q`,
      });
      return { content: 'q /A gs /O Do Q', resources: `/ExtGState<</A<</ca 0.4>>>>/XObject<</O ${outerForm}>>` };
    }),
    samples: [
      { label: 'red alone', at: [20, 30], hand: outerResult(opaque(red.colour)), engines: ENGINES },
      {
        label: 'inner blue over red',
        at: [35, 30],
        hand: outerResult(over(inner(blue.colour), opaque(red.colour))),
        engines: ENGINES,
        wrong: lerp(onPaper(red.colour, 0.4), blue.colour, 0.2),
      },
      {
        label: 'inner yellow over inner blue',
        at: [66, 25],
        hand: outerResult(over(inner(yellow.colour), EMPTY)),
        engines: ENGINES,
        wrong: lerp(onPaper(blue.colour, 0.2), yellow.colour, 0.2),
      },
      { label: 'inner blue over green', at: [66, 38], hand: outerResult(over(inner(blue.colour), opaque(green.colour))), engines: ENGINES },
    ],
  };
};

describe('transparency groups', () => {
  it.each([
    groupedPair('a DeviceRGB isolated group', 'DeviceRGB', '/I true', { paint: '1 0 0 rg', colour: RED }, { paint: '0 0 1 rg', colour: [0, 0, 255] }),
    groupedPair('a DeviceRGB non-isolated group', 'DeviceRGB', '/I false', { paint: '1 0 0 rg', colour: RED }, { paint: '0 0 1 rg', colour: [0, 0, 255] }),
    groupedPair('a DeviceGray isolated group', 'DeviceGray', '/I true', grey(0.2), grey(0.8)),
    nestedGroups('nested DeviceRGB groups', 'DeviceRGB', [
      { paint: '1 0 0 rg', colour: RED },
      { paint: '0 1 0 rg', colour: [0, 255, 0] },
      { paint: '0 0 1 rg', colour: [0, 0, 255] },
      { paint: '1 1 0 rg', colour: [255, 255, 0] },
    ]),
    nestedGroups('nested DeviceGray groups', 'DeviceGray', [grey(0.2), grey(0.9), grey(0.5), grey(0.7)]),
  ])('composites $name as a unit within 2 levels of every renderer', async fixture => {
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });
});

// The standard blend modes (ISO 32000-1:2008, 11.3.5, Tables 136 and 137), each with B(cb, cs) for the backdrop cb = (0.8, 0.4, 0.2) and the source cs = (0.4, 0.2, 0.6), as sRGB levels computed by hand from the tables' formulas and rounded.
const BLENDS: ReadonlyArray<readonly [mode: string, blended: Rgb]> = [
  ['Normal', [102, 51, 153]],
  ['Multiply', [81.6, 20.4, 30.6]],
  ['Screen', [224.4, 132.6, 173.4]],
  ['Overlay', [193.8, 40.8, 61.2]],
  ['Darken', [102, 51, 51]],
  ['Lighten', [204, 102, 153]],
  ['ColorDodge', [255, 127.5, 127.5]],
  ['ColorBurn', [127.5, 0, 0]],
  ['HardLight', [163.2, 40.8, 91.8]],
  ['SoftLight', [195.84, 65.28, 63.65]],
  ['Difference', [102, 51, 102]],
  ['Exclusion', [142.8, 112.2, 142.8]],
  ['Hue', [163.71, 87.21, 240.21]],
  ['Saturation', [178.33, 110.33, 76.33]],
  ['Color', [151.47, 100.47, 202.47]],
  ['Luminosity', [154.53, 52.53, 1.53]],
];

// What blending cs with the white paper itself would give, the nearest wrong reading of the page group over the paper, for the modes where it differs from cs; Normal, Multiply and Darken give cs either way.
const blendedWithWhite = new Map<string, Rgb>([
  ['Screen', [255, 255, 255]],
  ['Overlay', [255, 255, 255]],
  ['Lighten', [255, 255, 255]],
  ['ColorDodge', [255, 255, 255]],
  ['ColorBurn', [255, 255, 255]],
  ['HardLight', [204, 102, 255]],
  ['SoftLight', [255, 255, 255]],
  ['Difference', [153, 204, 102]],
  ['Exclusion', [153, 204, 102]],
  ['Hue', [255, 255, 255]],
  ['Saturation', [255, 255, 255]],
  ['Color', [255, 255, 255]],
  ['Luminosity', [77.52, 77.52, 77.52]],
]);

// Each mode fills a block 7 points wide from x = 4 + 7i, from y 10 to 50, over a band of cb from y 30 to 50 and over nothing below it: over cb the block is B(cb, cs), and below it, where the isolated page group holds nothing, cs, which the page group then composites onto the paper (11.3.6, 11.4.7).
const blendPage = (): Fixture => ({
  name: 'the standard blend modes',
  pdf: page(() => ({
    content: [
      '0.8 0.4 0.2 rg 0 30 120 20 re f 0.4 0.2 0.6 rg',
      ...BLENDS.map((_, index) => `/B${String(index)} gs ${String(4 + 7 * index)} 10 7 40 re f`),
    ].join(' '),
    resources: `/ExtGState<<${BLENDS.map(([mode], index) => `/B${String(index)}<</BM/${mode}>>`).join('')}>>`,
  })),
  samples: BLENDS.flatMap(([mode, blended], index): Array<Sample> => {
    const paper: Sample = { label: `${mode} over the paper`, at: [7.5 + 7 * index, 20], hand: [102, 51, 153], engines: ENGINES };
    const wrong = blendedWithWhite.get(mode);
    return [
      { label: `${mode} over the backdrop`, at: [7.5 + 7 * index, 40], hand: blended, engines: ENGINES },
      wrong === undefined ? paper : { ...paper, wrong },
    ];
  }),
});

// ColorDodge of white over a black backdrop and ColorBurn of black over a white one: ISO 32000-2:2020, 11.3.5.2 gives 0 and 1, which Ghostscript and MuPDF draw, where ISO 32000-1:2008's formulas give 1 and 0, which Poppler draws.
const blendEdges = (): Fixture => ({
  name: 'ColorDodge and ColorBurn at their edges',
  pdf: page(() => ({
    content: '0 g 0 0 60 60 re f 1 g 60 0 60 60 re f /D gs 1 g 0 0 60 60 re f /B gs 0 g 60 0 60 60 re f',
    resources: '/ExtGState<</D<</BM/ColorDodge>>/B<</BM/ColorBurn>>>>',
  })),
  samples: [
    { label: 'ColorDodge of 1 over 0', at: [30, 30], hand: BLACK, engines: ['gs', 'mutool'], wrong: WHITE, observed: { pdftoppm: WHITE } },
    { label: 'ColorBurn of 0 over 1', at: [90, 30], hand: WHITE, engines: ['gs', 'mutool'], wrong: BLACK, observed: { pdftoppm: BLACK } },
  ],
});

// A non-isolated group at ca 0.5 over the backdrop cb holding cs under Multiply (11.4.8): the group's buffer takes in cb, so the fill gives cb × cs, and the group composited at 0.5 gives 0.5 cb + 0.5 cb × cs, where an isolated group's Multiply over its transparent backdrop leaves cs and gives 0.5 cb + 0.5 cs.
const nonIsolatedBlend = (): Fixture => ({
  name: 'a Multiply fill in a non-isolated group',
  pdf: page(add => ({
    content: '0.8 0.4 0.2 rg 0 0 120 60 re f /H gs /F Do',
    resources: `/ExtGState<</H<</ca 0.5>>>>/XObject<</F ${form(add, { group: transparencyGroup(undefined, '/I false'), resources: '/ExtGState<</M<</BM/Multiply>>>>', content: '/M gs 0.4 0.2 0.6 rg 20 10 80 40 re f' })}>>`,
  })),
  samples: [
    { label: 'inside the group', at: [60, 30], hand: [142.8, 61.2, 40.8], engines: ENGINES, wrong: [153, 76.5, 102] },
    { label: 'outside the fill', at: [10, 30], hand: [204, 102, 51], engines: ENGINES },
  ],
});

describe('blend modes', () => {
  it.each([blendPage(), blendEdges(), nonIsolatedBlend()])(
    'blends $name within 2 levels of the renderers named and 1 of the hand computation',
    async fixture => {
      expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
    },
  );
});

interface MaskedPageSpec {
  readonly mask: string;
  readonly bbox?: string;
  readonly colourSpace?: string;
  readonly paint?: string;
  readonly spec?: MaskSpec;
}

// A page filled with red, or `paint`, under a soft mask set by `gs`, whose group draws `mask` in a BBox covering the left half unless `bbox` is given (ISO 32000-1:2008, 11.6.5.2).
const maskedPage = (add: Add, { mask, bbox = '[0 0 60 60]', colourSpace = 'DeviceGray', paint = '1 0 0 rg', spec = {} }: MaskedPageSpec): PageParts => {
  const group = form(add, { bbox, group: transparencyGroup(colourSpace, '/I true'), content: mask });
  return { content: `/M gs ${paint} 0 0 ${String(WIDTH)} ${String(HEIGHT)} re f`, resources: `/ExtGState<</M<</SMask ${softMask(group, spec)}>>>>` };
};

// A transfer function that maps x to 1 − x (ISO 32000-1:2008, 7.10.3).
const REVERSE = '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>';

// The luminosity of a DeviceCMYK colour by the device formula of ISO 32000-1:2008, 11.5.3 NOTE 3, with no calibration.
const deviceLuminosity = ([c = 0, m = 0, y = 0, k = 0]: ReadonlyArray<number>): number =>
  0.3 * (1 - c) * (1 - k) + 0.59 * (1 - m) * (1 - k) + 0.11 * (1 - y) * (1 - k);

describe('luminosity soft masks', () => {
  // Poppler applies a transfer function inside the mask group's BBox only, giving the backdrop's untransferred value outside it, so the samples outside the BBox under a transfer function other than the identity name Ghostscript and MuPDF only.
  const INSIDE_ONLY: ReadonlyArray<Engine> = ['gs', 'mutool'];
  it.each([
    {
      name: 'grey 0.6 with no BC',
      pdf: page(add => maskedPage(add, { mask: '0.6 g 0 0 60 60 re f' })),
      samples: [
        // Read as alpha, the opaque fill would give a mask of 1.
        { label: 'inside the BBox', at: [30, 30], hand: redUnder(0.6), engines: ENGINES, wrong: redUnder(1) },
        // BC absent is black, luminosity 0.
        { label: 'outside the BBox', at: [90, 30], hand: WHITE, engines: ENGINES },
      ],
    },
    {
      name: 'BC [0.7] with no TR',
      pdf: page(add => maskedPage(add, { mask: '0.6 g 10 10 40 40 re f', spec: { backdrop: '[0.7]' } })),
      samples: [
        { label: 'inside the shape', at: [30, 30], hand: redUnder(0.6), engines: ENGINES },
        // With BC ignored the backdrop would be black, a mask of 0.
        { label: 'inside the BBox outside the shape', at: [5, 30], hand: redUnder(0.7), engines: ENGINES, wrong: WHITE },
        { label: 'outside the BBox', at: [90, 30], hand: redUnder(0.7), engines: ENGINES, wrong: WHITE },
      ],
    },
    {
      name: 'BC [0.7] under a TR mapping x to 1 − x',
      pdf: page(add => maskedPage(add, { mask: '0.6 g 10 10 40 40 re f', spec: { backdrop: '[0.7]', transfer: add(REVERSE) } })),
      samples: [
        // With TR ignored the mask would be 0.6 and 0.7.
        { label: 'inside the shape, TR(0.6)', at: [30, 30], hand: redUnder(0.4), engines: ENGINES, wrong: redUnder(0.6) },
        { label: 'inside the BBox outside the shape, TR(0.7)', at: [5, 30], hand: redUnder(0.3), engines: ENGINES, wrong: redUnder(0.7) },
        { label: 'outside the BBox, TR(0.7)', at: [90, 30], hand: redUnder(0.3), engines: INSIDE_ONLY, wrong: redUnder(0.7) },
      ],
    },
    {
      // A BC longer than the group's one component is read for its first item only.
      name: 'BC [0.7 0.2 0.2]',
      pdf: page(add => maskedPage(add, { mask: '0.6 g 10 10 40 40 re f', spec: { backdrop: '[0.7 0.2 0.2]' } })),
      samples: [{ label: 'inside the BBox outside the shape', at: [5, 30], hand: redUnder(0.7), engines: ENGINES, wrong: WHITE }],
    },
    {
      name: 'a TR of FunctionType 2 with exponent 2',
      pdf: page(add => maskedPage(add, { mask: '0.6 g 0 0 60 60 re f', spec: { transfer: add('<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 2>>') } })),
      samples: [
        { label: 'inside the BBox, TR(0.6) = 0.36', at: [30, 30], hand: redUnder(0.36), engines: ENGINES, wrong: redUnder(0.6) },
        { label: 'outside the BBox, TR(0) = 0', at: [90, 30], hand: WHITE, engines: ENGINES },
      ],
    },
    {
      name: 'a TR of FunctionType 4 mapping x to 1 − x',
      pdf: page(add =>
        maskedPage(add, { mask: '0.6 g 0 0 60 60 re f', spec: { transfer: add(streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{1 exch sub}')) } }),
      ),
      samples: [
        { label: 'inside the BBox, TR(0.6)', at: [30, 30], hand: redUnder(0.4), engines: ENGINES, wrong: redUnder(0.6) },
        { label: 'outside the BBox, TR(0) = 1', at: [90, 30], hand: RED, engines: INSIDE_ONLY, wrong: WHITE },
      ],
    },
    {
      name: 'a TR of FunctionType 0 mapping x to 1 − x',
      pdf: page(add =>
        maskedPage(add, {
          mask: '0.6 g 0 0 60 60 re f',
          spec: { transfer: add(streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8', 'ÿ\u0000')) },
        }),
      ),
      samples: [
        { label: 'inside the BBox, TR(0.6)', at: [30, 30], hand: redUnder(0.4), engines: ENGINES, wrong: redUnder(0.6) },
        { label: 'outside the BBox, TR(0) = 1', at: [90, 30], hand: RED, engines: INSIDE_ONLY, wrong: WHITE },
      ],
    },
  ] satisfies Array<Fixture>)('masks by a DeviceGray group with $name within 2 levels of the renderers', async fixture => {
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });

  // Green, red and blue strips across a full-page BBox, whose luminosities by the weights of ISO 32000-1:2008, 11.5.3 NOTE 3 are 0.59, 0.30 and 0.11. Ghostscript weights them about 0.31, 0.63 and 0.06 instead (green 95 where the weights give 105), so these compare with MuPDF and Poppler only.
  const RGB_ENGINES: ReadonlyArray<Engine> = ['mutool', 'pdftoppm'];
  it.each([
    {
      name: 'colour strips',
      pdf: page(add =>
        maskedPage(add, { mask: '0 1 0 rg 0 0 40 60 re f 1 0 0 rg 40 0 40 60 re f 0 0 1 rg 80 0 40 60 re f', bbox: FULL_PAGE, colourSpace: 'DeviceRGB' }),
      ),
      samples: [
        // Read as alpha, each opaque strip would give a mask of 1.
        { label: 'green strip', at: [20, 30], hand: redUnder(0.59), engines: RGB_ENGINES, wrong: redUnder(1) },
        { label: 'red strip', at: [60, 30], hand: redUnder(0.3), engines: RGB_ENGINES, wrong: redUnder(1) },
        { label: 'blue strip', at: [100, 30], hand: redUnder(0.11), engines: RGB_ENGINES, wrong: redUnder(1) },
      ],
    },
    {
      name: 'a green strip on BC [0.5 0.5 0.5]',
      pdf: page(add => maskedPage(add, { mask: '0 1 0 rg 0 0 40 60 re f', bbox: FULL_PAGE, colourSpace: 'DeviceRGB', spec: { backdrop: '[0.5 0.5 0.5]' } })),
      samples: [
        { label: 'green strip', at: [20, 30], hand: redUnder(0.59), engines: RGB_ENGINES },
        { label: 'backdrop', at: [80, 30], hand: redUnder(0.5), engines: RGB_ENGINES, wrong: WHITE },
      ],
    },
  ] satisfies Array<Fixture>)('masks by a DeviceRGB group with $name within 2 levels of MuPDF and Poppler', async fixture => {
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });

  // A DeviceCMYK group's colours give their luminosity by the device formula with no calibration (ISO 32000-1:2008, 11.5.3), and BC absent is the initial colour 0 0 0 1, luminosity 0. Ghostscript and MuPDF give that backdrop 0; Poppler gives it about 0.13 in a group with no I entry, so the backdrop samples leave it out. MuPDF does not read the group's colours by the device formula (C 0.5 gives it 126 where the formula gives 38), so the samples of those colours leave MuPDF out.
  const BACKDROP: ReadonlyArray<Engine> = ['gs', 'mutool'];
  const COLOURS: ReadonlyArray<Engine> = ['gs', 'pdftoppm'];
  it.each([
    {
      name: 'white, C 0.5 and K 0.5 patches',
      pdf: page(add =>
        maskedPage(add, {
          mask: '0 0 0 0 k 0 0 40 40 re f 0.5 0 0 0 k 40 0 40 40 re f 0 0 0 0.5 k 80 0 40 40 re f',
          bbox: FULL_PAGE,
          colourSpace: 'DeviceCMYK',
          paint: '0 g',
        }),
      ),
      samples: [
        { label: 'white patch', at: [20, 20], hand: BLACK, engines: ENGINES },
        { label: 'C 0.5 patch', at: [60, 20], hand: onPaper(BLACK, deviceLuminosity([0.5, 0, 0, 0])), engines: COLOURS },
        { label: 'K 0.5 patch', at: [100, 20], hand: onPaper(BLACK, deviceLuminosity([0, 0, 0, 0.5])), engines: COLOURS },
        { label: 'backdrop', at: [60, 50], hand: WHITE, engines: BACKDROP },
      ],
    },
    {
      name: 'a white patch in a BBox covering the left half',
      pdf: page(add => maskedPage(add, { mask: '0 0 0 0 k 10 10 20 20 re f', colourSpace: 'DeviceCMYK', paint: '0 g' })),
      samples: [
        { label: 'white patch', at: [20, 20], hand: BLACK, engines: ENGINES },
        { label: 'inside the BBox outside the patch', at: [45, 45], hand: WHITE, engines: BACKDROP },
        { label: 'outside the BBox', at: [90, 30], hand: WHITE, engines: BACKDROP },
      ],
    },
  ] satisfies Array<Fixture>)('masks by a DeviceCMYK group with no BC with $name within 2 levels of the renderers', async fixture => {
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });
});

describe('alpha soft masks', () => {
  // The mask group draws an opaque black square in a BBox covering the left half.
  const square = '0 g 10 10 20 20 re f';

  it('masks by the group alpha within 2 levels of every renderer', async () => {
    const fixture: Fixture = {
      name: 'alpha',
      pdf: page(add => maskedPage(add, { mask: square, spec: { subtype: 'Alpha' } })),
      samples: [
        // Read as luminosity, the black square would give a mask of 0.
        { label: 'inside the square', at: [20, 20], hand: RED, engines: ENGINES, wrong: WHITE },
        { label: 'inside the BBox outside the square', at: [45, 45], hand: WHITE, engines: ENGINES },
        { label: 'outside the BBox', at: [90, 30], hand: WHITE, engines: ENGINES },
      ],
    };
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });

  // ISO 32000-1:2008, 11.6.5.2: "Outside the bounding box of the transparency group, the mask value shall be the result of applying the transfer function to the input value 0.0". Ghostscript draws that value; MuPDF and Poppler draw 0 there, so the sample outside the BBox names Ghostscript only.
  it('masks outside the BBox by TR(0) under a TR mapping 0 to 1, as Ghostscript does, within 2 levels', async () => {
    const fixture: Fixture = {
      name: 'alpha under TR',
      pdf: page(add => maskedPage(add, { mask: square, spec: { subtype: 'Alpha', transfer: add(REVERSE) } })),
      samples: [
        { label: 'inside the square, TR(1)', at: [20, 20], hand: WHITE, engines: ENGINES, wrong: RED },
        { label: 'inside the BBox outside the square, TR(0)', at: [45, 45], hand: RED, engines: ENGINES, wrong: WHITE },
        { label: 'outside the BBox, TR(0)', at: [90, 30], hand: RED, engines: ['gs'], wrong: WHITE },
      ],
    };
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });
});

// A luminosity mask whose group fills white over the left half, so that the graphics state's mask is 1 there and 0 on the right half, and a 1 by 1 image drawn over the whole page.
const imagePage = (drawn: (add: Add) => string, paint = ''): Uint8Array =>
  page(add => {
    const group = form(add, { group: transparencyGroup('DeviceGray', '/I true'), content: '1 g 0 0 60 60 re f' });
    return {
      content: `/M gs ${paint} q ${String(WIDTH)} 0 0 ${String(HEIGHT)} 0 0 cm /Im Do Q`,
      resources: `/ExtGState<</M<</SMask ${softMask(group)}>>>>/XObject<</Im ${drawn(add)}>>`,
    };
  });

const redImage = (add: Add, entries = ''): string => image(add, 1, 1, `/ColorSpace/DeviceRGB${entries}`, [255, 0, 0]);

describe('images under a soft mask', () => {
  // ISO 32000-1:2008, 8.9.5, Table 89, SMask: "If present, this entry shall override the current soft mask in the graphics state", and "If SMask is absent, the image shall have no associated soft mask (although the current soft mask in the graphics state may still apply)". A Mask stream or a colour key Mask array is part of the image's shape instead (11.6.4.2: "the shape shall be 1.0 inside the image rectangle and 0.0 outside it. This may be further modified by an explicit or colour key mask"), which the graphics state's mask multiplies. So an image with an SMask is drawn on both halves, and any other image, a stencil mask included, on the left half only.
  const LEFT: readonly [number, number] = [30, 30];
  const RIGHT: readonly [number, number] = [90, 30];

  it.each([
    {
      name: 'an image with no mask of its own',
      pdf: imagePage(add => redImage(add)),
      samples: [
        { label: 'left half', at: LEFT, hand: RED, engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: WHITE, engines: ENGINES, wrong: RED },
      ],
    },
    {
      name: 'a stencil mask',
      pdf: imagePage(stencil, '1 0 0 rg'),
      samples: [
        { label: 'left half', at: LEFT, hand: RED, engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: WHITE, engines: ENGINES, wrong: RED },
      ],
    },
    {
      // With the graphics state's mask multiplied in, the right half would be paper.
      name: 'an image with an opaque SMask',
      pdf: imagePage(add => redImage(add, `/SMask ${image(add, 1, 1, '/ColorSpace/DeviceGray', [255])}`)),
      samples: [
        { label: 'left half', at: LEFT, hand: RED, engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: RED, engines: ENGINES, wrong: WHITE },
      ],
    },
    {
      name: 'an image with an SMask of 128',
      pdf: imagePage(add => redImage(add, `/SMask ${image(add, 1, 1, '/ColorSpace/DeviceGray', [128])}`)),
      samples: [
        { label: 'left half', at: LEFT, hand: onPaper(RED, 128 / 255), engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: onPaper(RED, 128 / 255), engines: ENGINES, wrong: WHITE },
      ],
    },
    {
      // MuPDF lets a Mask stream override the graphics state's mask and draws the right half red, so it is held to what it was observed to draw there.
      name: 'an image with a Mask stream',
      pdf: imagePage(add => redImage(add, `/Mask ${stencil(add)}`)),
      samples: [
        { label: 'left half', at: LEFT, hand: RED, engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: WHITE, engines: ['gs', 'pdftoppm'], wrong: RED, observed: { mutool: RED } },
      ],
    },
    {
      // The key range [0 0 0 0 255 255] masks no sample of the red image.
      name: 'an image with a colour key Mask',
      pdf: imagePage(add => redImage(add, '/Mask[0 0 0 0 255 255]')),
      samples: [
        { label: 'left half', at: LEFT, hand: RED, engines: ENGINES },
        { label: 'right half', at: RIGHT, hand: WHITE, engines: ENGINES, wrong: RED },
      ],
    },
  ] satisfies Array<Fixture>)('draws $name within 2 levels of the renderers', async fixture => {
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });
});

// Ghostscript blends a group whose colour space is DeviceCMYK in CMYK, and with the built-in profile as its default CMYK profile draws such a page blank, so the CMYK pages here have no page group colour space or /CS /DeviceRGB. renderPage composites in sRGB, converting CMYK through the built-in profile, as Ghostscript does on these pages.
const [cmykRed = [], cmykCyan = [], cmykImage = []] = await throughBuiltIn([
  [0, 1, 1, 0],
  [1, 0.2, 0, 0],
  [0, 179 / 255, 179 / 255, 0],
]);

// 2 levels from the LittleCMS colours mixed by hand: LittleCMS converts each colour exactly and rounds once, where renderPage evaluates the profile's tables in its own arithmetic, as renderColour.oracle.test.ts bounds it. 3 levels from Ghostscript, which converts through its own LittleCMS transforms, as the flat CMYK patches of renderPage.oracle.test.ts measure it.
const CMYK = { hand: 2, engine: 3 } as const satisfies Tolerances;

describe('CMYK content in groups', () => {
  const fills = '0 1 1 0 k 10 10 50 40 re f 1 0.2 0 0 k 40 20 50 30 re f';
  const cases = [
    { name: 'no page group', group: '' },
    { name: 'a page group with /CS /DeviceRGB', group: transparencyGroup('DeviceRGB') },
  ].flatMap(({ name, group }) => [
    {
      // Drawn with no group, each fill is composited at 0.6 on its own (ISO 32000-1:2008, 11.3.7.2).
      name: `fills at ca 0.6 on ${name}`,
      pdf: page(() => ({ content: `/A gs ${fills}`, resources: '/ExtGState<</A<</ca 0.6>>>>', group })),
      overlap: lerp(onPaper(cmykRed, 0.6), cmykCyan, 0.6),
      wrong: onPaper(cmykCyan, 0.6),
    },
    ...[
      { label: 'with no colour space', colourSpace: undefined },
      { label: 'with /CS /DeviceRGB', colourSpace: 'DeviceRGB' },
    ].map(({ label, colourSpace }) => ({
      name: `a group ${label} at ca 0.6 on ${name}`,
      pdf: page(add => ({
        content: 'q /A gs /F Do Q',
        resources: `/ExtGState<</A<</ca 0.6>>>>/XObject<</F ${form(add, { group: transparencyGroup(colourSpace, '/I true'), content: fills })}>>`,
        group,
      })),
      overlap: onPaper(cmykCyan, 0.6),
      wrong: lerp(onPaper(cmykRed, 0.6), cmykCyan, 0.6),
    })),
  ]);

  it.each(cases)('draws $name within 3 levels of Ghostscript given the built-in profile', async ({ name, pdf, overlap, wrong }) => {
    const fixture: Fixture = {
      name,
      pdf,
      cmyk: true,
      samples: [
        { label: 'first fill alone', at: [25, 30], hand: onPaper(cmykRed, 0.6), engines: ['gs'] },
        { label: 'overlap', at: [50, 35], hand: overlap, engines: ['gs'], wrong },
        { label: 'second fill alone', at: [75, 35], hand: onPaper(cmykCyan, 0.6), engines: ['gs'] },
        { label: 'outside the fills', at: [105, 30], hand: WHITE, engines: ['gs'] },
      ],
    };
    expect(await misses(fixture, CMYK)).toStrictEqual(NO_MISSES);
  });
});

// A layer group, /I false /K false, drawn under ca 0.6 and a luminosity mask whose DeviceGray group draws a grey image of 153, a mask of 0.6, over x 10 to 100. The layer holds an RGB image (200, 50, 50) with an SMask of 200 over x 10 to 70 and a second image with an SMask of 128 over x 40 to 100, each a Flate image of 2 by 2 samples.
const layerPage = (second: 'cmyk' | 'grey', pageGroup: string): Uint8Array =>
  page(add => {
    const first = image(
      add,
      2,
      2,
      `/ColorSpace/DeviceRGB/SMask ${image(add, 2, 2, '/ColorSpace/DeviceGray', [200, 200, 200, 200])}`,
      [200, 50, 50, 200, 50, 50, 200, 50, 50, 200, 50, 50],
    );
    const secondMask = image(add, 2, 2, '/ColorSpace/DeviceGray', [128, 128, 128, 128]);
    const secondImage =
      second === 'cmyk'
        ? image(add, 2, 2, `/ColorSpace/DeviceCMYK/SMask ${secondMask}`, [0, 179, 179, 0, 0, 179, 179, 0, 0, 179, 179, 0, 0, 179, 179, 0])
        : image(add, 2, 2, `/ColorSpace/DeviceGray/SMask ${secondMask}`, [51, 51, 51, 51]);
    const maskImage = image(add, 2, 2, '/ColorSpace/DeviceGray', [153, 153, 153, 153]);
    const maskGroup = form(add, {
      group: transparencyGroup('DeviceGray', '/I true'),
      resources: `/XObject<</G ${maskImage}>>`,
      content: 'q 90 0 0 50 10 5 cm /G Do Q',
    });
    const layer = form(add, {
      group: transparencyGroup(second === 'cmyk' ? 'DeviceCMYK' : 'DeviceRGB', '/I false/K false'),
      resources: `/XObject<</A ${first}/B ${secondImage}>>`,
      content: 'q 60 0 0 40 10 10 cm /A Do Q q 60 0 0 40 40 10 cm /B Do Q',
    });
    return { content: 'q /L gs /Y Do Q', resources: `/ExtGState<</L<</ca 0.6/SMask ${softMask(maskGroup)}>>>>/XObject<</Y ${layer}>>`, group: pageGroup };
  });

const FIRST_LAYER: Layer = { colour: [200, 50, 50], alpha: 200 / 255 };

// The group starts with alpha 1 and no soft mask (ISO 32000-1:2008, 11.6.6), so the layer's result is composited once at 0.6 × 0.6.
const layered = ({ colour, alpha }: Layer): Array<number> => onPaper(colour, 0.36 * alpha);

// The four samples of a layer page whose second image is `second`; with the layer's alpha applied to each image, the second image would be composited over the first already at 0.36.
const layerSamples = (
  second: Layer,
  engines: ReadonlyArray<Engine>,
  observed: readonly [Partial<Record<Engine, Rgb>>, Partial<Record<Engine, Rgb>>, Partial<Record<Engine, Rgb>>] = [{}, {}, {}],
): Array<Sample> => [
  { label: 'first image alone', at: [20, 30], hand: layered(FIRST_LAYER), engines, observed: observed[0] },
  {
    label: 'overlap',
    at: [55, 30],
    hand: layered(over(second, FIRST_LAYER)),
    engines,
    wrong: lerp(layered(FIRST_LAYER), second.colour, 0.36 * second.alpha),
    observed: observed[1],
  },
  { label: 'second image alone', at: [85, 30], hand: layered(second), engines, observed: observed[2] },
  { label: 'beyond the mask image', at: [110, 30], hand: WHITE, engines },
];

describe('a masked layer of images', () => {
  // The page group of such a file is /CS /DeviceCMYK, in which Ghostscript blends in CMYK and with the built-in profile draws nothing, so its CS is left out here.
  it('draws a CMYK and an RGB image in a masked layer within 3 levels of Ghostscript given the built-in profile', async () => {
    const fixture: Fixture = {
      name: 'CMYK layer',
      pdf: layerPage('cmyk', transparencyGroup(undefined, '/I false/K false')),
      cmyk: true,
      samples: layerSamples({ colour: cmykImage, alpha: 128 / 255 }, ['gs']),
    };
    expect(await misses(fixture, CMYK)).toStrictEqual(NO_MISSES);
  });

  // MuPDF applies ca a second time when one graphics state sets both ca and a soft mask before a group is drawn, against 11.6.6, so it is held to what it was observed to draw.
  it.each([
    { name: 'no page group', group: '' },
    { name: 'a page group with /CS /DeviceRGB', group: transparencyGroup('DeviceRGB', '/I false/K false') },
  ])('draws an RGB and a grey image in a masked layer on $name within 2 levels of Ghostscript and Poppler', async ({ name, group }) => {
    const fixture: Fixture = {
      name,
      pdf: layerPage('grey', group),
      samples: layerSamples(
        { colour: [51, 51, 51], alpha: 128 / 255 },
        ['gs', 'pdftoppm'],
        [{ mutool: [245, 220, 220] }, { mutool: [228, 215, 215] }, { mutool: [233, 233, 233] }],
      ),
    };
    expect(await misses(fixture, DEVICE)).toStrictEqual(NO_MISSES);
  });
});
