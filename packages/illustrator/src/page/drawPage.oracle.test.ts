import type { Plate } from '../../../../scripts/plateOracle.ts';
import type { Fill, IllustratorDocument, PathGeometry, PathItem, SpotColor, Stroke, Subpath } from '../model/illustratorDocument.ts';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { renderPage as renderPixels } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { parsePam, parseTiff, readPlate, renderGsCmykPixel, renderPlates, renderRgbPixel, sampleIndex } from '../../../../scripts/plateOracle.ts';
import { readerReports, runChecked, runQpdf, runTool } from '../../../../scripts/readerOracle.ts';
import { CORNER_COLOURS, MATRIX_PLACEMENTS, MATRIX_PLACEMENT_NAMES, cornerRaster } from '../testing/matrixRasters.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });
const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.1] } };
const gloss: SpotColor = { name: 'Gloss', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
const rectangle = (left: number, bottom: number, paint: Fill): PathItem => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [left, bottom],
        segments: [
          { kind: 'line', to: [left + 6, bottom] },
          { kind: 'line', to: [left + 6, bottom + 6] },
          { kind: 'line', to: [left, bottom + 6] },
        ],
      },
    ],
  },
  fill: paint,
});

const model: IllustratorDocument = {
  artboards: [{ width: 20, height: 20 }],
  lastModified: date,
  layers: [
    { name: 'White', items: [rectangle(2, 2, { paint: { kind: 'spot', spot: white } })] },
    {
      name: 'Gloss',
      opacity: 0.3,
      items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [rectangle(10, 2, { paint: { kind: 'spot', spot: gloss } })] }],
    },
    { name: 'Design', items: [rectangle(2, 10, { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } })] },
  ],
};

const square = (left: number, bottom: number, size: number): Subpath => ({
  start: [left, bottom],
  segments: [
    { kind: 'line', to: [left + size, bottom] },
    { kind: 'line', to: [left + size, bottom + size] },
    { kind: 'line', to: [left, bottom + size] },
  ],
});
// Two squares drawn the same way round: the inner one has winding number 2, inside by the nonzero rule and outside by the even-odd rule (ISO 32000-1:2008, 8.5.3.3).
const ring = (left: number): PathGeometry => ({ subpaths: [square(left + 2, 2, 16), square(left + 6, 6, 8)] });
// A band 100 wide and 20 high.
const band = (bottom: number): PathGeometry => ({
  subpaths: [
    {
      start: [0, bottom],
      segments: [
        { kind: 'line', to: [100, bottom] },
        { kind: 'line', to: [100, bottom + 20] },
        { kind: 'line', to: [0, bottom + 20] },
      ],
    },
  ],
});
// Whether a pixel of a gradient holds an ink amount, within what the ramp changes over a pixel.
const near = (plate: Plate | undefined, x: number, y: number, ink: number): boolean => Math.abs((plate?.inkAt(x, y) ?? -99) - ink) <= 8;
const cover = (paint: Fill): PathItem => ({ kind: 'path', geometry: { subpaths: [square(0, 0, 60)] }, fill: paint });

const renderRgbTiff = async (tool: string, args: Array<string>, output: string) => {
  const { code, output: printed } = await runTool(tool, args);
  if (code !== 0 || printed.includes('Page drawing error')) {
    throw new Error(`${tool} exited ${String(code)}: ${printed}`);
  }
  const image = parseTiff(await readFile(output));
  if (image.samplesPerPixel !== 3) {
    throw new Error(`${tool} did not write an RGB TIFF`);
  }
  return (x: number, y: number): ReadonlyArray<number> => {
    const offset = sampleIndex(image, x, y);
    return [...image.data.subarray(offset, offset + 3)];
  };
};

const renderedInk = (plate: Plate, [minX, minY, maxX, maxY]: readonly [number, number, number, number]) => {
  let ink = 0;
  let escaped = 0;
  for (let y = 0; y < plate.height; y++) {
    for (let x = 0; x < plate.width; x++) {
      if (plate.inkAt(x, y) < 128) {
        continue;
      }
      ink++;
      if (x + 1 < minX || x > maxX || plate.height - y < minY || plate.height - y - 1 > maxY) {
        escaped++;
      }
    }
  }
  return { ink, escaped };
};

// The RGB pixels of a page, the first by default, as MuPDF draws it at 72 dpi.
const renderMuPdf = async (file: string, output: string, page = 1) => {
  await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-F', 'pam', '-o', output, file, String(page)]);
  const image = parsePam(await readFile(output));
  if (image.samplesPerPixel !== 3) {
    throw new Error('MuPDF did not write an RGB image');
  }
  return (x: number, y: number): ReadonlyArray<number> => {
    const offset = sampleIndex(image, x, y);
    return [...image.data.subarray(offset, offset + 3)];
  };
};

// A pixel at 72 dpi is one point square, so the pixel holding page point (x, y) is column ⌊x⌋ and row ⌊height − y⌋; it reads as ink when dark, paper when light, and edge between.
const coverage = ([red = 0, green = 0, blue = 0]: ReadonlyArray<number>): string => {
  const level = (red + green + blue) / 3;
  if (level < 96) {
    return 'ink';
  }
  return level > 200 ? 'paper' : 'edge';
};

type StyleSample = readonly [x: number, y: number, expected: 'ink' | 'paper'];

// The triangle (10, 10), (60, 60), (110, 10), closed and stroked 20 wide: its apex joins at 90°, a miter ratio of √2 (ISO 32000-1:2008, 8.4.3.5).
// A miter tip reaches 60 + 10√2 ≈ 74.14 above the apex, a round join 70 and a bevel 60 + 10 / √2 ≈ 67.07, so the pixels at (60.5, 71.5) and (60.5, 68.5) tell the three apart with a margin of about a pixel.
const joined = (style: Partial<Stroke>): IllustratorDocument => ({
  artboards: [{ width: 120, height: 80 }],
  lastModified: date,
  layers: [
    {
      name: 'Joins',
      items: [
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [10, 10],
                segments: [
                  { kind: 'line', to: [60, 60] },
                  { kind: 'line', to: [110, 10] },
                ],
              },
            ],
          },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 20, ...style },
        },
      ],
    },
  ],
});

// The rectangle from (10, 10) to (110, 30), closed and stroked 16 wide along a dash of 4 on and 28 off that starts at (10, 10) and runs right (ISO 32000-1:2008, 8.4.3.6).
// With phase 0 the first two dashes cover x from 10 to 14 and from 42 to 46 on the bottom edge; with phase 2, from 10 to 12 and from 40 to 44.
// A round cap reaches 8 past the end of a dash along the edge, so it covers (20.5, 10.5) but not (21.5, 17.5), 9.9 from the dash end; a projecting cap covers the square to x = 22 and y = 18, both of them (8.4.3.3).
const dashedEdge = (style: Partial<Stroke>): IllustratorDocument => ({
  artboards: [{ width: 120, height: 40 }],
  lastModified: date,
  layers: [
    {
      name: 'Dashes',
      items: [
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [10, 10],
                segments: [
                  { kind: 'line', to: [110, 10] },
                  { kind: 'line', to: [110, 30] },
                  { kind: 'line', to: [10, 30] },
                ],
              },
            ],
          },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 16, ...style },
        },
      ],
    },
  ],
});

describe('visible-page stroke style render oracle', () => {
  const dash = { array: [4, 28], phase: 0 };
  it.each([
    {
      case: 'miter joins',
      document: joined({}),
      samples: [
        [60.5, 71.5, 'ink'],
        [60.5, 68.5, 'ink'],
      ],
    },
    {
      case: 'round joins',
      document: joined({ join: 'round' }),
      samples: [
        [60.5, 71.5, 'paper'],
        [60.5, 68.5, 'ink'],
      ],
    },
    {
      case: 'bevel joins',
      document: joined({ join: 'bevel' }),
      samples: [
        [60.5, 71.5, 'paper'],
        [60.5, 68.5, 'paper'],
      ],
    },
    {
      case: 'a miter limit of 1.5, above the apex ratio',
      document: joined({ miterLimit: 1.5 }),
      samples: [
        [60.5, 71.5, 'ink'],
        [60.5, 68.5, 'ink'],
      ],
    },
    {
      case: 'a miter limit of 1.4, below the apex ratio',
      document: joined({ miterLimit: 1.4 }),
      samples: [
        [60.5, 71.5, 'paper'],
        [60.5, 68.5, 'paper'],
      ],
    },
    {
      case: 'butt caps on a dash',
      document: dashedEdge({ dash }),
      samples: [
        [12.5, 10.5, 'ink'],
        [13.5, 10.5, 'ink'],
        [20.5, 10.5, 'paper'],
        [21.5, 17.5, 'paper'],
        [40.5, 10.5, 'paper'],
      ],
    },
    {
      case: 'round caps on a dash',
      document: dashedEdge({ cap: 'round', dash }),
      samples: [
        [12.5, 10.5, 'ink'],
        [20.5, 10.5, 'ink'],
        [21.5, 17.5, 'paper'],
        [28.5, 10.5, 'paper'],
      ],
    },
    {
      case: 'projecting caps on a dash',
      document: dashedEdge({ cap: 'projecting', dash }),
      samples: [
        [12.5, 10.5, 'ink'],
        [20.5, 10.5, 'ink'],
        [21.5, 17.5, 'ink'],
        [28.5, 10.5, 'paper'],
      ],
    },
    {
      case: 'butt caps on a dash with phase 2',
      document: dashedEdge({ dash: { array: [4, 28], phase: 2 } }),
      samples: [
        [10.5, 10.5, 'ink'],
        [13.5, 10.5, 'paper'],
        [40.5, 10.5, 'ink'],
      ],
    },
  ] as const satisfies Array<{ case: string; document: IllustratorDocument; samples: ReadonlyArray<StyleSample> }>)(
    'renders $case alike in Ghostscript and MuPDF',
    async ({ document, samples }) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-stroke-'));
      try {
        const file = path.join(directory, 'stroke.pdf');
        await writeFile(file, writeIllustratorPdf(document));
        const gsFile = path.join(directory, 'gs.tif');
        const gsPixel = await renderRgbTiff(
          'gs',
          ['-q', '-dBATCH', '-dNOPAUSE', '-sDEVICE=tiff24nc', '-sCompression=none', '-r72', `-sOutputFile=${gsFile}`, file],
          gsFile,
        );
        const muPixel = await renderMuPdf(file, path.join(directory, 'mu.pam'));
        const height = Number(document.artboards[0]?.height);
        const pixel = (x: number, y: number) => [Math.floor(x), Math.floor(height - y)] as const;
        const read = samples.map(([x, y]) => ({ Ghostscript: coverage(gsPixel(...pixel(x, y))), MuPDF: coverage(muPixel(...pixel(x, y))) }));
        expect(read).toStrictEqual(samples.map(([, , expected]) => ({ Ghostscript: expected, MuPDF: expected })));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  // A dash with projecting caps on the triangle's sloping sides puts cap corners up to 5√2 from the path (ISO 32000-1:2008, 8.4.3.3).
  it('keeps a rendered dash with projecting caps within its written ArtBox', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-stroke-box-'));
    try {
      const file = path.join(directory, 'dashed.pdf');
      const bytes = writeIllustratorPdf(joined({ cap: 'projecting', join: 'round', dash: { array: [7, 3], phase: 1 } }));
      await writeFile(file, bytes);
      const artBox = loadDocument(bytes).page(0).boxes().ArtBox.rect;
      const black = await readPlate(await renderPlates(file, path.join(directory, 'plates'), true), new TextEncoder().encode('Black'));
      const { ink, escaped } = renderedInk(black, artBox);
      expect(ink).toBeGreaterThan(0);
      expect(escaped).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('visible-page render oracle', () => {
  it('renders RGB spot alternates in composite and their fill and stroke tints on separate plates', async () => {
    const fillSpot: SpotColor = {
      name: 'Saffron Glaze',
      alternate: { space: 'rgb', nativeCmyk: [0.06, 0.18, 0.33, 0.47], components: [0.57, 0.71, 0.94] },
    };
    const strokeSpot: SpotColor = {
      name: 'Spruce Ink',
      alternate: { space: 'rgb', nativeCmyk: [0.08, 0.13, 0.29, 0.41], components: [0.61, 0.79, 0.93] },
    };
    const filled = rectangle(4, 4, { paint: { kind: 'spot', spot: fillSpot, tint: 0.625 } });
    const stroked: PathItem = { ...filled, stroke: { paint: { kind: 'spot', spot: strokeSpot, tint: 0.1875 }, width: 2 } };
    const fullTint = rectangle(12, 12, { paint: { kind: 'spot', spot: fillSpot } });
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-spot-'));
    try {
      const file = path.join(directory, 'spot.pdf');
      await writeFile(file, writeIllustratorPdf({ ...model, layers: [{ name: 'Glaze', items: [stroked, fullTint] }] }));
      const readers = await readerReports(file);
      expect(readers.map(({ tool, code, notices }) => [tool, code, notices])).toStrictEqual([
        ['qpdf', 0, []],
        ['mutool', 0, []],
        ['gs', 0, []],
        ['poppler', 0, []],
      ]);
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const samples = async (name: string): Promise<ReadonlyArray<number>> => {
        const plate = await readPlate(files, new TextEncoder().encode(name));
        return [plate.inkAt(7, 13), plate.inkAt(7, 9), plate.inkAt(15, 5), plate.inkAt(1, 1)];
      };
      expect(await samples(fillSpot.name)).toStrictEqual([159, 0, 255, 0]);
      expect(await samples(strokeSpot.name)).toStrictEqual([0, 48, 0, 0]);

      const gsFile = path.join(directory, 'gs.tif');
      const popplerFile = path.join(directory, 'poppler');
      const muFile = path.join(directory, 'mupdf.pam');
      const gsPixel = await renderRgbTiff(
        'gs',
        ['-q', '-dBATCH', '-dNOPAUSE', '-sDEVICE=tiff24nc', '-sCompression=none', '-r72', `-sOutputFile=${gsFile}`, file],
        gsFile,
      );
      const popplerPixel = await renderRgbTiff(
        'pdftoppm',
        ['-r', '72', '-singlefile', '-tiff', '-tiffcompression', 'none', file, popplerFile],
        `${popplerFile}.tif`,
      );
      // The RGB alternate interpolates from white at tint 0 to its components at tint 1.
      for (const { x, y, rgb } of [
        { x: 7, y: 13, rgb: [186, 209, 245] },
        { x: 15, y: 5, rgb: [145, 181, 240] },
      ]) {
        const pixels = { Ghostscript: gsPixel(x, y), MuPDF: await renderRgbPixel(file, muFile, x, y), Poppler: popplerPixel(x, y) };
        for (const [renderer, pixel] of Object.entries(pixels)) {
          expect(
            Math.max(...pixel.map((channel, index) => Math.abs(channel - (rgb[index] ?? Number.NaN)))),
            `${renderer} at (${String(x)}, ${String(y)}): ${pixel.join(', ')}`,
          ).toBeLessThanOrEqual(2);
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('renders spot coverage as tint times alpha', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-raster-'));
    try {
      const file = path.join(directory, 'raster.pdf');
      const raster: IllustratorDocument = {
        artboards: [{ width: 30, height: 10 }],
        lastModified: date,
        layers: [
          {
            name: 'White',
            items: [
              {
                kind: 'raster',
                width: 3,
                height: 1,
                bounds: { x: 0, y: 0, width: 30, height: 10 },
                color: { space: 'spot', spot: white, samples: Uint8Array.of(255, 128, 255) },
                alpha: Uint8Array.of(255, 128, 0),
              },
            ],
          },
        ],
      };
      await writeFile(file, writeIllustratorPdf(raster));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const plate = await readPlate(files, new TextEncoder().encode('White'));
      expect(Math.abs(plate.inkAt(5, 5) - 255)).toBeLessThanOrEqual(2);
      expect(Math.abs(plate.inkAt(15, 5) - 64)).toBeLessThanOrEqual(2);
      expect(plate.inkAt(25, 5)).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // ISO 32000-1:2008, 8.9.5.2: the page draws complement samples through Decode [1 0], which Ghostscript's separations honour. Rendered at 72 dpi, where each sample is one pixel, since a reduced image averages samples before its decode applies.
  it.each(['pdf', 'illustrator-17'] as const)(
    'separates complement spot and process rasters into the plates of their ink amounts at 1:1, in the form of %s',
    async compatibility => {
      const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-complement-'));
      try {
        const ink = Uint8Array.of(0, 3, 40, 200, 251, 130);
        const alpha = Uint8Array.of(255, 128, 7, 255, 60, 200);
        const varnish: SpotColor = { name: 'Varnish', alternate: { space: 'cmyk', components: [0.1, 0.6, 0.2, 0] } };
        const document = (samples: Uint8Array, samplesAre: 'ink' | 'complement'): IllustratorDocument => ({
          artboards: [{ width: 6, height: 2 }],
          lastModified: date,
          layers: [
            {
              name: 'Rasters',
              items: [
                {
                  kind: 'raster',
                  width: 3,
                  height: 2,
                  bounds: { x: 0, y: 0, width: 3, height: 2 },
                  color: { space: 'spot', spot: varnish, samples, samplesAre },
                  alpha,
                },
                {
                  kind: 'raster',
                  width: 3,
                  height: 2,
                  bounds: { x: 3, y: 0, width: 3, height: 2 },
                  color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples, samplesAre },
                  alpha,
                },
              ],
            },
          ],
        });
        const plates = async (name: string, model: IllustratorDocument) => {
          const file = path.join(directory, `${name}.pdf`);
          await writeFile(file, writeIllustratorPdf(model, { compatibility }));
          const files = await renderPlates(file, path.join(directory, name), true);
          return Promise.all(
            ['Varnish', 'Black'].map(async plate => {
              const read = await readPlate(files, new TextEncoder().encode(plate));
              return Array.from({ length: read.height }, (_, y) => Array.from({ length: read.width }, (_unused, x) => read.inkAt(x, y)));
            }),
          );
        };
        const complement = ink.map(sample => 255 - sample);
        const inkPlates = await plates('ink', document(ink, 'ink'));
        expect(inkPlates.map(plate => [plate.length, plate[0]?.length])).toStrictEqual([
          [2, 6],
          [2, 6],
        ]);
        expect(await plates('complement', document(complement, 'complement'))).toStrictEqual(inkPlates);
        // The complements drawn as ink amounts give other plates, so the equality above can fail.
        expect(await plates('complement-as-ink', document(complement, 'ink'))).not.toStrictEqual(inkPlates);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('prints gradients in process colours and in tints of a spot on their own plates, half of each colour at the midpoint', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-gradient-'));
    try {
      const file = path.join(directory, 'gradient.pdf');
      const gradients: IllustratorDocument = {
        artboards: [{ width: 100, height: 40 }],
        lastModified: date,
        layers: [
          {
            name: 'Gradients',
            items: [
              {
                kind: 'path',
                geometry: band(0),
                fill: {
                  paint: {
                    kind: 'gradient',
                    gradient: {
                      shape: { kind: 'linear', start: [10, 0], end: [90, 0] },
                      stops: [
                        { offset: 0, midpoint: 0.25, color: { kind: 'process', cmyk: [0, 0, 0, 0] } },
                        { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
                      ],
                    },
                  },
                },
              },
              {
                kind: 'path',
                geometry: band(20),
                fill: {
                  paint: {
                    kind: 'gradient',
                    gradient: {
                      shape: { kind: 'radial', center: [50, 30], radius: 40 },
                      stops: [
                        { offset: 0, color: { kind: 'spot', spot: gloss, tint: 0.2 } },
                        { offset: 1, color: { kind: 'spot', spot: gloss, tint: 1 } },
                      ],
                    },
                  },
                },
              },
            ],
          },
        ],
      };
      await writeFile(file, writeIllustratorPdf(gradients));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const [black, spot] = await Promise.all(['Black', 'Gloss'].map(async name => readPlate(files, new TextEncoder().encode(name))));
      // Rows count down from the top: the spot's band is rows 0 to 19 and the process one rows 20 to 39. The midpoint of the lower ramp is at x 30.
      expect([near(black, 4, 30, 0), near(black, 30, 30, 128), near(black, 96, 30, 255), near(black, 50, 10, 0)]).toStrictEqual([true, true, true, true]);
      expect([near(spot, 50, 10, 51), near(spot, 70, 10, 153), near(spot, 97, 10, 255), near(spot, 50, 30, 0)]).toStrictEqual([true, true, true, true]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('renders a spot raster without samples at full tint under its alpha', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-full-tint-'));
    try {
      const file = path.join(directory, 'full-tint.pdf');
      const raster: IllustratorDocument = {
        artboards: [{ width: 30, height: 10 }],
        lastModified: date,
        layers: [
          {
            name: 'White',
            items: [
              {
                kind: 'raster',
                width: 3,
                height: 1,
                bounds: { x: 0, y: 0, width: 30, height: 10 },
                color: { space: 'spot', spot: white },
                alpha: Uint8Array.of(255, 128, 0),
              },
            ],
          },
        ],
      };
      await writeFile(file, writeIllustratorPdf(raster));
      const plate = await readPlate(await renderPlates(file, path.join(directory, 'plates'), true), new TextEncoder().encode('White'));
      // Each pixel's ink is its alpha, because every sample is at full tint.
      expect(Math.abs(plate.inkAt(5, 5) - 255)).toBeLessThanOrEqual(2);
      expect(Math.abs(plate.inkAt(15, 5) - 128)).toBeLessThanOrEqual(2);
      expect(plate.inkAt(25, 5)).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // Ghostscript paints the apex miter tip whether or not a zero-length segment sits at the apex.
  it.each([
    {
      case: 'mitered triangle',
      segments: [
        { kind: 'line', to: [60, 60] },
        { kind: 'line', to: [110, 10] },
      ],
    },
    {
      case: 'mitered triangle with a zero-length segment at its apex',
      segments: [
        { kind: 'line', to: [60, 60] },
        { kind: 'line', to: [60, 60] },
        { kind: 'line', to: [110, 10] },
      ],
    },
  ] as const satisfies Array<{ case: string; segments: Subpath['segments'] }>)('keeps a rendered $case within its written ArtBox', async ({ segments }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-miter-'));
    try {
      const file = path.join(directory, 'triangle.pdf');
      const triangle: IllustratorDocument = {
        artboards: [{ width: 120, height: 100 }],
        lastModified: date,
        layers: [
          {
            name: 'Triangle',
            items: [
              {
                kind: 'path',
                geometry: { subpaths: [{ start: [10, 10], segments }] },
                stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 10 },
              },
            ],
          },
        ],
      };
      const bytes = writeIllustratorPdf(triangle);
      await writeFile(file, bytes);
      const artBox = loadDocument(bytes).page(0).boxes().ArtBox.rect;
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const black = await readPlate(files, new TextEncoder().encode('Black'));
      const { ink, escaped } = renderedInk(black, artBox);
      expect(ink).toBeGreaterThan(0);
      expect(escaped).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('renders the hole of a compound path and clip under the even-odd rule and fills it under the nonzero rule', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-compound-'));
    try {
      const file = path.join(directory, 'compound.pdf');
      const compound: IllustratorDocument = {
        artboards: [{ width: 60, height: 20 }],
        lastModified: date,
        layers: [
          { name: 'White', items: [{ kind: 'path', geometry: { ...ring(0), fillRule: 'evenodd' }, fill: { paint: { kind: 'spot', spot: white } } }] },
          { name: 'Gloss', items: [{ kind: 'clipGroup', clip: ring(20), items: [cover({ paint: { kind: 'spot', spot: gloss } })] }] },
          {
            name: 'Design',
            items: [{ kind: 'clipGroup', clip: { ...ring(40), fillRule: 'evenodd' }, items: [cover({ paint: { kind: 'process', cmyk: [1, 0, 0, 0] } })] }],
          },
        ],
      };
      await writeFile(file, writeIllustratorPdf(compound));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const plates = await Promise.all(['White', 'Gloss', 'Cyan'].map(async name => readPlate(files, new TextEncoder().encode(name))));
      // Each plate is sampled in its ring and in the middle of its inner square.
      const samples = plates.map((plate, index) => [plate.inkAt(index * 20 + 4, 10), plate.inkAt(index * 20 + 10, 10)]);
      expect(samples.map(pair => pair.map(ink => ink > 253))).toStrictEqual([
        [true, false],
        [true, true],
        [true, false],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('matches independently composed spot and process pixels', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-page-'));
    try {
      const file = path.join(directory, 'page.pdf');
      await writeFile(file, writeIllustratorPdf(model));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const whitePlate = await readPlate(files, new TextEncoder().encode('White'));
      const glossPlate = await readPlate(files, new TextEncoder().encode('Gloss'));
      const cyanPlate = await readPlate(files, new TextEncoder().encode('Cyan'));
      await expect(runQpdf(['--check', file])).resolves.toMatchObject({ stderr: '' });
      expect(whitePlate.inkAt(5, 14)).toBeGreaterThan(253);
      expect(Math.abs(glossPlate.inkAt(13, 14) - 38)).toBeLessThanOrEqual(2);
      expect(cyanPlate.inkAt(5, 6)).toBeGreaterThan(253);
      expect([whitePlate.inkAt(18, 18), glossPlate.inkAt(18, 18), cyanPlate.inkAt(18, 18)]).toStrictEqual([0, 0, 0]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const blackFill = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
const block = (left: number, bottom: number, right: number, top: number): PathItem => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [left, bottom],
        segments: [
          { kind: 'line', to: [right, bottom] },
          { kind: 'line', to: [right, top] },
          { kind: 'line', to: [left, top] },
        ],
      },
    ],
  },
  fill: blackFill,
});
// One black block on each artboard, at a different place on each page: (5, 5) to (20, 25) on the first, (25, 5) to (38, 25) on the second and, inside an isolated group, (45, 5) to (58, 25) on the third, each relative to its artboard's lower-left corner.
const boards: IllustratorDocument = {
  artboards: [
    { width: 100, height: 70 },
    { x: 150, y: -40, width: 60, height: 50 },
    { x: -120, y: 90, width: 80, height: 30 },
  ],
  lastModified: date,
  layers: [
    { name: 'Blocks', items: [block(5, 5, 20, 25), block(175, -35, 188, -15)] },
    { name: 'Grouped', items: [{ kind: 'group', isolated: true, items: [block(-75, 95, -62, 115)] }] },
  ],
};
// Page n's RGB pixels at 72 dpi, drawn by Ghostscript and by MuPDF.
const renderPage = async (file: string, directory: string, page: number) => {
  const gsFile = path.join(directory, `gs-${String(page)}.tif`);
  const gsPixel = await renderRgbTiff(
    'gs',
    [
      '-q',
      '-dBATCH',
      '-dNOPAUSE',
      '-sDEVICE=tiff24nc',
      '-sCompression=none',
      '-r72',
      `-dFirstPage=${String(page)}`,
      `-dLastPage=${String(page)}`,
      `-sOutputFile=${gsFile}`,
      file,
    ],
    gsFile,
  );
  const muPixel = await renderMuPdf(file, path.join(directory, `mu-${String(page)}.pam`), page);
  return { gsPixel, muPixel };
};

describe('several-artboard render oracle', () => {
  // Each page shows its own block and none of the others: a page drawn without its artboard's offset would show the first artboard's block at (12, 15) instead, and a form bounded in the first artboard's coordinates would leave the third page's grouped block out.
  it('draws each artboard on its own page, which qpdf checks', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-artboards-'));
    try {
      const file = path.join(directory, 'artboards.pdf');
      await writeFile(file, writeIllustratorPdf(boards));
      await expect(runQpdf(['--check', file])).resolves.toMatchObject({ stderr: '' });
      const samples: ReadonlyArray<readonly [x: number, y: number]> = [
        [12, 15],
        [31, 15],
        [51, 15],
      ];
      const pages = [];
      for (const [index, artboard] of boards.artboards.entries()) {
        const { gsPixel, muPixel } = await renderPage(file, directory, index + 1);
        const height = Number(artboard.height);
        const pixel = (x: number, y: number) => [Math.floor(x), Math.floor(height - y)] as const;
        pages.push(samples.map(([x, y]) => [coverage(gsPixel(...pixel(x, y))), coverage(muPixel(...pixel(x, y)))]));
      }
      expect(pages).toStrictEqual([
        [
          ['ink', 'ink'],
          ['paper', 'paper'],
          ['paper', 'paper'],
        ],
        [
          ['paper', 'paper'],
          ['ink', 'ink'],
          ['paper', 'paper'],
        ],
        [
          ['paper', 'paper'],
          ['paper', 'paper'],
          ['ink', 'ink'],
        ],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

// A rectangle from (left, bottom) to (right, top) with the fill.
const box = (left: number, bottom: number, right: number, top: number, fill: Fill): PathItem => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [left, bottom],
        segments: [
          { kind: 'line', to: [right, bottom] },
          { kind: 'line', to: [right, top] },
          { kind: 'line', to: [left, top] },
        ],
      },
    ],
  },
  fill,
});
const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
// A spot on the left half and a process colour on the right, under a registration fill at 0.3 across the spot's edge, a registration stroke at 1 across all, and registration fills at tint 0 over the spot and over the process colour.
const marks: IllustratorDocument = {
  artboards: [{ width: 40, height: 20 }],
  lastModified: date,
  layers: [
    {
      name: 'Ground',
      items: [box(0, 0, 20, 20, { paint: { kind: 'spot', spot: gold } }), box(30, 0, 40, 20, { paint: { kind: 'process', cmyk: [0.2, 0.4, 0.6, 0.8] } })],
    },
    {
      name: 'Registration',
      items: [
        box(10, 0, 30, 8, { paint: { kind: 'registration', tint: 0.3 } }),
        {
          kind: 'path',
          geometry: { subpaths: [{ start: [2, 15], segments: [{ kind: 'line', to: [38, 15] }], closed: false }] },
          stroke: { paint: { kind: 'registration', tint: 1 }, width: 2 },
        },
        box(2, 8, 8, 12, { paint: { kind: 'registration', tint: 0 } }),
        box(32, 8, 38, 12, { paint: { kind: 'registration', tint: 0 } }),
      ],
    },
  ],
};

// ISO 32000-1:2008, 8.6.6.4: the colorant All puts its tint on every separation, the spot's included, and knocks out what lies under it even at tint 0.
describe('registration plate oracle', () => {
  it('puts registration ink on Cyan, Magenta, Yellow, Black and the spot plate, inside the spot and outside it, and knocks out under tint 0', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-registration-'));
    try {
      const file = path.join(directory, 'registration.pdf');
      await writeFile(file, writeIllustratorPdf(marks));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const plates = await Promise.all(['Cyan', 'Magenta', 'Yellow', 'Black', 'Gold'].map(async name => readPlate(files, new TextEncoder().encode(name))));
      // Pixel (x, y) at 72 dpi is the square from x to x + 1 and from 20 − y − 1 to 20 − y in model coordinates.
      const inks = (x: number, y: number): ReadonlyArray<number> => plates.map(plate => plate.inkAt(x, y));
      expect({
        fillOverSpot: inks(15, 16),
        fillBesideSpot: inks(25, 16),
        strokeOverSpot: inks(5, 5),
        strokeBesideSpot: inks(25, 5),
        strokeOverProcess: inks(35, 5),
        knockoutOverSpot: inks(5, 9),
        knockoutOverProcess: inks(35, 9),
        spotAlone: inks(5, 16),
        processAlone: inks(35, 16),
      }).toStrictEqual({
        fillOverSpot: [76, 76, 76, 76, 76],
        fillBesideSpot: [76, 76, 76, 76, 76],
        strokeOverSpot: [255, 255, 255, 255, 255],
        strokeBesideSpot: [255, 255, 255, 255, 255],
        strokeOverProcess: [255, 255, 255, 255, 255],
        knockoutOverSpot: [0, 0, 0, 0, 0],
        knockoutOverProcess: [0, 0, 0, 0, 0],
        spotAlone: [0, 0, 0, 0, 255],
        processAlone: [51, 102, 153, 204, 0],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const classOf = (pixel: ReadonlyArray<number>): ReadonlyArray<boolean> => pixel.slice(0, 3).map(channel => channel > 128);

describe('matrix raster render oracle', () => {
  // ISO 32000-1:2008, 8.9.4: the image matrix maps the image's unit square to the page with its first row along v = 1, so the centre of the sample in column i and row j, rows counted down, lands at M·((i + ½)/W, 1 − (j + ½)/H).
  const corners = [
    { corner: 'topLeft', i: 0, j: 0 },
    { corner: 'topRight', i: 2, j: 0 },
    { corner: 'bottomLeft', i: 0, j: 1 },
    { corner: 'bottomRight', i: 2, j: 1 },
  ] as const;
  // Cyan, magenta, yellow and black each leave a different set of RGB channels above the middle of their range.
  const rgbClass = {
    topLeft: [false, true, true],
    topRight: [true, false, true],
    bottomLeft: [true, true, false],
    bottomRight: [false, false, false],
  } as const;

  it.each(MATRIX_PLACEMENT_NAMES)('puts each corner pixel of a raster placed %s where its matrix maps it, in renderPage, Ghostscript and MuPDF', async name => {
    const [a, b, c, d, e, f] = MATRIX_PLACEMENTS[name];
    const bytes = writeIllustratorPdf({
      artboards: [{ width: 100, height: 100 }],
      layers: [{ name: 'Image', items: [cornerRaster(MATRIX_PLACEMENTS[name])] }],
      lastModified: date,
    });
    const rendered = renderPixels(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-matrix-'));
    try {
      const file = path.join(directory, 'matrix.pdf');
      await writeFile(file, bytes);
      for (const { corner, i, j } of corners) {
        const [u, v] = [(i + 0.5) / 3, 1 - (j + 0.5) / 2];
        // At 72 dpi a device pixel is one point, counted from the top of the 100 pt page.
        const [x, y] = [Math.floor(a * u + c * v + e), Math.floor(100 - (b * u + d * v + f))];
        const at = (y * rendered.width + x) * 4;
        expect(classOf([...rendered.rgba.subarray(at, at + 3)]), `renderPage ${corner}`).toStrictEqual(rgbClass[corner]);
        expect(await renderGsCmykPixel(file, path.join(directory, 'gs.tif'), x, y), `Ghostscript ${corner}`).toStrictEqual(CORNER_COLOURS[corner]);
        expect(classOf(await renderRgbPixel(file, path.join(directory, 'mupdf.pam'), x, y)), `MuPDF ${corner}`).toStrictEqual(rgbClass[corner]);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
