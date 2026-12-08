import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';

// Drawn at 144 pixels per inch, two pixels to the point, so that every edge on the whole-point grid falls on a pixel boundary.
const PPI = 144;
// Regions are read from 2 pixels inside each edge, so that no edge pixel, which a renderer may anti-alias or snap, is compared.
const INSET = 2;

/** A rendered page as packed 8-bit R, G, B samples, rows from the top. */
interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

/** A rectangle of pixels, right and bottom exclusive. */
interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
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

// Page 1 of `pdf` as Ghostscript draws it, with anti-aliasing on and overprint simulation off, so that it draws a spot colour through its alternate space as renderPage does.
const ghostscript = async (pdf: Uint8Array): Promise<RgbImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-omit-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.ppm');
  await writeFile(input, pdf);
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
  return parsePpm(new Uint8Array(await readFile(output)));
};

// The page as renderPage draws it on paper, its alpha dropped after checking that every pixel is opaque.
const rendered = (pdf: Uint8Array, omitColorants?: ReadonlyArray<string>): RgbImage => {
  const size = { kind: 'resolution', pixelsPerInch: PPI } as const;
  const page = renderPage(loadDocument(pdf), 0, omitColorants === undefined ? { size } : { size, omitColorants });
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

// The largest channel difference between two images of one size over the pixels of `rects`.
const largestDifference = (left: RgbImage, right: RgbImage, rects: ReadonlyArray<PixelRect>): number => {
  expect([left.width, left.height]).toStrictEqual([right.width, right.height]);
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

const HEIGHT = 60;

// The pixels of a rectangle given in points on the page, read from 2 pixels inside each edge.
const insetRect = (left: number, bottom: number, right: number, top: number): PixelRect => {
  const scale = PPI / 72;
  return { left: left * scale + INSET, top: (HEIGHT - top) * scale + INSET, right: right * scale - INSET, bottom: (HEIGHT - bottom) * scale - INSET };
};

// A page 100 by 60 points: red DeviceRGB artwork at x 10 to 50 and green in the Separation Other at x 60 to 90, both y 10 to 50, then, when `plate`, a Varnish plate set to overprint over x 30 to 80, y 20 to 40, whose alternate is yellow.
const platePage = (plate: boolean): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 ${String(HEIGHT)}]/Contents 4 0 R/Resources<</ColorSpace<</V 100 0 R/O 101 0 R>>/ExtGState<</OP<</OP true/op true/OPM 1>>>>>>>>`,
        },
        {
          number: 4,
          body: streamBody('', `1 0 0 rg 10 10 40 40 re f /O cs 1 scn 60 10 30 40 re f${plate ? ' /OP gs /V cs 1 scn 30 20 50 20 re f' : ''}`),
        },
        { number: 100, body: '[/Separation/Varnish/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 1 0]/N 1>>]' },
        { number: 101, body: '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 1 0]/N 1>>]' },
      ],
    },
  ]).bytes;

it('draws a page with its Varnish plate left out as Ghostscript draws the page without the plate, within 1 level', async () => {
  // The red artwork alone, the plate over the artwork, over paper and over the green Separation, the green alone, and paper.
  const plated = [insetRect(30, 20, 50, 40), insetRect(50, 20, 60, 40), insetRect(60, 20, 80, 40)];
  const rects = [insetRect(10, 10, 30, 20), ...plated, insetRect(80, 10, 90, 50), insetRect(90, 0, 100, 60)];
  const ours = rendered(platePage(true), ['Varnish']);
  const gs = await ghostscript(platePage(false));
  // Every colour here is 0 or 1 in each channel through DeviceRGB, which each renderer converts exactly; 1 level allows for a renderer rounding the tint transform's output.
  expect(largestDifference(ours, gs, rects)).toBeLessThanOrEqual(1);
  // Without the option the yellow plate hides what is below it, which differs from the page without the plate by a full channel.
  expect(largestDifference(rendered(platePage(true)), gs, plated)).toBe(255);
});
