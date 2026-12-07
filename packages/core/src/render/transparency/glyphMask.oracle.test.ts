import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../../scripts/readerOracle.ts';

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

// Page 1 of `pdf`, with each renderer's anti-aliasing on, overprint simulation off and the CropBox as the image. A missing tool or a failed run throws.
const renderWith = async (engine: Engine, pdf: Uint8Array): Promise<RgbImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-render-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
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

// Every page here is 120 by 60 points; the glyph's procedure draws two overlapping rectangles in a 1000-unit square that the font matrix and the 50-point size scale to 50 points.
const pdfWith = (content: string, procedure: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Contents 4 0 R/Resources<</ExtGState<</M<</SMask<</Type/Mask/S/Luminosity/G 100 0 R>>>>>>/Font<</F 102 0 R>>>>>>`,
        },
        { number: 4, body: streamBody('', content) },
        // The mask's group is a uniform luminosity of 0.6 over the page (ISO 32000-1:2008, 11.6.5.2).
        {
          number: 100,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 120 60]/Group<</S/Transparency/CS/DeviceGray>>/Resources<<>>', '0.6 g 0 0 120 60 re f'),
        },
        { number: 101, body: streamBody('', procedure) },
        {
          number: 102,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</sq 101 0 R>>/Encoding<</Type/Encoding/Differences[65/sq]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
        },
      ],
    },
  ]).bytes;

// The colour is set in its own graphics state apart from the mask's, so that no renderer applies a constant alpha twice. "AA" draws two glyphs 50 points apart from (5, 5).
const CONTENT = '/M gs 0.1 0.6 0.2 rg BT /F 50 Tf 5 5 Td (AA) Tj ET';

// A d1 description fixes the glyph's shape (ISO 32000-1:2008, Table 113); its two rectangles, in points, are 5 to 40 by 5 to 40 and 20 to 52.5 by 20 to 52.5 for the first glyph, and 50 points further right for the second.
const FILLED = '1000 0 0 0 1000 1000 d1 0 0 700 700 re f 300 300 650 650 re f';
// The first rectangle filled, the second stroked 2 points wide, so that the stroke crosses the first rectangle's interior at x = 20 and y = 20.
const FILLED_AND_STROKED = '1000 0 0 0 1000 1000 d1 40 w 0 0 700 700 re f 300 300 650 650 re S';

type Rgb = ReadonlyArray<number>;

// The glyph's colour at the mask's 0.6 composited source-over onto white paper (ISO 32000-1:2008, 11.3.6 and 11.6.5.2), computed by hand.
const COLOUR: Rgb = [0.1 * 255, 0.6 * 255, 0.2 * 255];
const onPaper = (colour: Rgb, alpha: number): Array<number> => colour.map(channel => 255 - alpha * (255 - channel));
const MASKED_ONCE = onPaper(COLOUR, 0.6);
// The glyph's paints each masked on their own: where two overlap, the second composites at 0.6 over the first, so the pixel carries 1 - 0.4 * 0.4 of the colour.
const MASKED_TWICE = onPaper(COLOUR, 1 - 0.4 * 0.4);
const WHITE: Rgb = [255, 255, 255];

interface Sample {
  readonly label: string;
  /** A point in user space, y up, whose 4 by 4 pixels lie wholly inside what the sample names. */
  readonly at: readonly [number, number];
  /** What the sample names is painted by the glyph, so it composites at the mask once. */
  readonly painted: boolean;
}

// Inside both rectangles of the first glyph, inside the first alone, inside the second alone, inside both of the second glyph, and on paper.
const FILL_SAMPLES = [
  { label: 'first glyph, both rectangles', at: [30, 30], painted: true },
  { label: 'first glyph, first rectangle alone', at: [10, 10], painted: true },
  { label: 'first glyph, second rectangle alone', at: [46, 46], painted: true },
  { label: 'second glyph, both rectangles', at: [80, 30], painted: true },
  { label: 'paper', at: [110, 30], painted: false },
] as const satisfies Array<Sample>;

// The second rectangle is only stroked, so its interior is paper; its stroke, 19 to 21 points wide about x = 20 and y = 20, crosses the first rectangle's fill at its left edge and its bottom edge, and the stroke along x = 52.5 lies in no fill.
const STROKE_SAMPLES = [
  { label: 'first glyph, both rectangles', at: [30, 30], painted: true },
  { label: 'first glyph, first rectangle alone', at: [10, 10], painted: true },
  { label: 'first glyph, second rectangle alone', at: [52.5, 30], painted: true },
  { label: 'first glyph, inside the second rectangle', at: [46, 46], painted: false },
  { label: 'first glyph, stroke over the first rectangle at the left edge', at: [20, 30], painted: true },
  { label: 'first glyph, stroke over the first rectangle at the bottom edge', at: [30, 20], painted: true },
  { label: 'second glyph, stroke over the first rectangle at the left edge', at: [70, 30], painted: true },
  { label: 'paper', at: [110, 30], painted: false },
] as const satisfies Array<Sample>;

// Rows through both glyphs: below the second rectangle, across both, and above the first.
const ROWS = [10, 30, 46] as const;

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const around = ([x, y]: readonly [number, number]): PixelRect => {
  const column = Math.round(x * SCALE);
  const row = Math.round((HEIGHT - y) * SCALE);
  return { left: column - 2, top: row - 2, right: column + 2, bottom: row + 2 };
};

const channelAt = (image: RgbImage, x: number, y: number, channel: number): number => image.rgb[(y * image.width + x) * 3 + channel] ?? Number.NaN;

// The largest channel difference between the pixels of `rect` in `image` and a colour.
const largestFrom = (image: RgbImage, rect: PixelRect, expected: Rgb): number => {
  let largest = 0;
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) {
      for (let channel = 0; channel < 3; channel++) {
        largest = Math.max(largest, Math.abs(channelAt(image, x, y, channel) - (expected[channel] ?? Number.NaN)));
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
        largest = Math.max(largest, Math.abs(channelAt(left, x, y, channel) - channelAt(right, x, y, channel)));
      }
    }
  }
  return largest;
};

// The three channels of the top-left pixel of `rect`.
const pixelOf = (image: RgbImage, rect: PixelRect): Array<number> => [0, 1, 2].map(channel => channelAt(image, rect.left, rect.top, channel));

const samePixels = (image: RgbImage, rect: PixelRect, expected: ReadonlyArray<number>): boolean => {
  for (let y = rect.top; y < rect.bottom; y++) {
    for (let x = rect.left; x < rect.right; x++) {
      for (let channel = 0; channel < 3; channel++) {
        if (channelAt(image, x, y, channel) !== expected[channel]) {
          return false;
        }
      }
    }
  }
  return true;
};

// renderPage's pixel row for the point-height `y`, against `theirs`: the largest channel difference over the row's interior pixels, those whose neighbours on both sides are equal in renderPage's row, and over its edge pixels, the rest. Two images of different sizes differ by infinity.
interface RowDifference {
  readonly interior: number;
  readonly edge: number;
}

const rowDifference = (ours: RgbImage, theirs: RgbImage, y: number): RowDifference => {
  if (ours.width !== theirs.width || ours.height !== theirs.height) {
    return { interior: Number.POSITIVE_INFINITY, edge: Number.POSITIVE_INFINITY };
  }
  const row = Math.round((HEIGHT - y) * SCALE);
  let interior = 0;
  let edge = 0;
  for (let x = 0; x < ours.width; x++) {
    const flat = [0, 1, 2].every(
      channel =>
        x > 0 &&
        x < ours.width - 1 &&
        channelAt(ours, x - 1, row, channel) === channelAt(ours, x, row, channel) &&
        channelAt(ours, x + 1, row, channel) === channelAt(ours, x, row, channel),
    );
    for (let channel = 0; channel < 3; channel++) {
      const difference = Math.abs(channelAt(ours, x, row, channel) - channelAt(theirs, x, row, channel));
      if (flat) {
        interior = Math.max(interior, difference);
      } else {
        edge = Math.max(edge, difference);
      }
    }
  }
  return { interior, edge };
};

// Measured over the pages below: in the glyph's interior renderPage differs from Ghostscript by at most 1 level, from Poppler by 1 and from MuPDF by 2 (116, 193, 132 against renderPage's 118, 194, 133), the renderers rounding a composited 8-bit level differently, and from the hand computation by under 1. On the pixels where a row changes, Poppler's anti-aliasing of the half-point edges differs from renderPage's by up to 17 levels, Ghostscript's by 1 and MuPDF's by 2, against the 137 levels between paper and the glyph's colour.
const HAND = 1;
const ENGINE = 2;
const EDGE = 20;

interface Fixture {
  readonly name: string;
  readonly pdf: Uint8Array;
  readonly samples: ReadonlyArray<Sample>;
}

const FIXTURES: ReadonlyArray<Fixture> = [
  { name: 'two filled rectangles', pdf: pdfWith(CONTENT, FILLED), samples: FILL_SAMPLES },
  { name: 'a filled and a stroked rectangle', pdf: pdfWith(CONTENT, FILLED_AND_STROKED), samples: STROKE_SAMPLES },
];

describe('a Type 3 glyph described with d1 under a soft mask, against the renderers', () => {
  it.each(FIXTURES)('masks each pixel of $name once, as the renderers do', async ({ pdf, samples }) => {
    const ours = rendered(pdf);
    expect(ours.warnings).toStrictEqual([]);
    const theirs = await Promise.all(ENGINES.map(async engine => [engine, await renderWith(engine, pdf)] as const));

    // The fixture separates the rule from the paints masked on their own, by far more than the tolerances.
    expect(Math.max(...MASKED_ONCE.map((channel, index) => Math.abs(channel - (MASKED_TWICE[index] ?? Number.NaN))))).toBeGreaterThan(5 * (HAND + ENGINE));

    const first = samples[0];
    const reference = pixelOf(ours.image, around(first?.at ?? [0, 0]));
    // Each comparison that misses, with its measured difference, so that a failure names every one.
    const missed: Array<[string, number]> = [];
    const check = (label: string, measured: number, limit: number): void => {
      if (!(measured <= limit)) {
        missed.push([label, measured]);
      }
    };
    for (const sample of samples) {
      const rect = around(sample.at);
      const colour = sample.painted ? MASKED_ONCE : WHITE;
      check(`${sample.label} from the hand computation`, largestFrom(ours.image, rect, colour), HAND);
      // Every painted pixel is the same one, to the level: the overlap is masked once, not once for each rectangle.
      check(`${sample.label} from the first sample's pixel`, samePixels(ours.image, rect, sample.painted ? reference : WHITE) ? 0 : 1, 0);
      for (const [engine, image] of theirs) {
        check(`${sample.label}, ${engine}`, largestDifference(ours.image, image, rect), ENGINE);
        check(`${sample.label}, ${engine} from the hand computation`, largestFrom(image, rect, colour), ENGINE + HAND);
      }
    }

    // Whole rows across both glyphs: the interior of each renderer's row is renderPage's within the tolerance, and its edges within the larger one.
    for (const y of ROWS) {
      for (const [engine, image] of theirs) {
        const { interior, edge } = rowDifference(ours.image, image, y);
        check(`row at y = ${String(y)}, ${engine}, interior`, interior, ENGINE);
        check(`row at y = ${String(y)}, ${engine}, edges`, edge, EDGE);
      }
    }
    expect(missed).toStrictEqual([]);
  });
});
