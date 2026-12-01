import type { Plate } from '../../../../scripts/plateOracle.ts';
import type { Fill, IllustratorDocument, PathGeometry, PathItem, SpotColor, Subpath } from '../model/illustratorDocument.ts';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { parseTiff, readPlate, renderPlates, renderRgbPixel, sampleIndex } from '../../../../scripts/plateOracle.ts';
import { readerReports } from '../../../../scripts/readerOracle.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });
const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.1] } };
const primer: SpotColor = { name: 'Primer', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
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
      name: 'Primer',
      opacity: 0.3,
      items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [rectangle(10, 2, { paint: { kind: 'spot', spot: primer } })] }],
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
const cover = (paint: Fill): PathItem => ({ kind: 'path', geometry: { subpaths: [square(0, 0, 60)] }, fill: paint });

const checkQpdf = async (file: string): Promise<number> => {
  const child = spawn('qpdf', ['--check', file]);
  await once(child, 'close');
  return child.exitCode ?? -1;
};

const renderRgbTiff = async (tool: string, args: Array<string>, output: string) => {
  const child = spawn(tool, args);
  const [, stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
  if (child.exitCode !== 0 || `${stdout}${stderr}`.includes('Page drawing error')) {
    throw new Error(`${tool} exited ${String(child.exitCode)}: ${stdout}${stderr}`);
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
          { name: 'Primer', items: [{ kind: 'clipGroup', clip: ring(20), items: [cover({ paint: { kind: 'spot', spot: primer } })] }] },
          {
            name: 'Design',
            items: [{ kind: 'clipGroup', clip: { ...ring(40), fillRule: 'evenodd' }, items: [cover({ paint: { kind: 'process', cmyk: [1, 0, 0, 0] } })] }],
          },
        ],
      };
      await writeFile(file, writeIllustratorPdf(compound));
      const files = await renderPlates(file, path.join(directory, 'plates'), true);
      const plates = await Promise.all(['White', 'Primer', 'Cyan'].map(async name => readPlate(files, new TextEncoder().encode(name))));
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
      const primerPlate = await readPlate(files, new TextEncoder().encode('Primer'));
      const cyanPlate = await readPlate(files, new TextEncoder().encode('Cyan'));
      await expect(checkQpdf(file)).resolves.toBe(0);
      expect(whitePlate.inkAt(5, 14)).toBeGreaterThan(253);
      expect(Math.abs(primerPlate.inkAt(13, 14) - 38)).toBeLessThanOrEqual(2);
      expect(cyanPlate.inkAt(5, 6)).toBeGreaterThan(253);
      expect([whitePlate.inkAt(18, 18), primerPlate.inkAt(18, 18), cyanPlate.inkAt(18, 18)]).toStrictEqual([0, 0, 0]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
