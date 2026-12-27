import type { IllustratorDocument, PathGeometry, ProcessSwatch, RasterItem, RasterMatrix, SpotColor, Stroke } from '@pdfwright/illustrator';

import { cmyk, createDocument, loadDocument, pdfDate, pt, rect } from '@pdfwright/core';
import { OUTPUT_REVISION, attachIllustratorData, writeIllustratorPdf } from '@pdfwright/illustrator';
import { assert, expect, it } from 'vitest';

import expected from './outputRevisionHashes.json';

const revisionMessage = 'Raise OUTPUT_REVISION and record the new hashes when a change to written bytes is intended.';

const geometry: PathGeometry = {
  subpaths: [
    {
      start: [4.2, 5.6],
      segments: [
        { kind: 'line', to: [25.1, 10.7] },
        { kind: 'curve', control1: [26.3, 11.8], control2: [31.5, 25.2], to: [28, 28] },
        { kind: 'line', to: [7, 25.6] },
      ],
    },
  ],
};
const varnish: SpotColor = { name: 'Varnish #1', alternate: { space: 'cmyk', components: [0.123454999996, 0, 0.27, 0.01] } };
const artwork: IllustratorDocument = {
  artboards: [{ name: 'Front', width: 40, height: 35 }],
  bleed: 2,
  lastModified: pdfDate({ year: 2026, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' }),
  layers: [
    {
      name: 'Artwork',
      items: [
        {
          kind: 'clipGroup',
          clip: geometry,
          items: [
            {
              kind: 'group',
              opacity: 0.68,
              isolated: true,
              items: [
                {
                  kind: 'raster',
                  width: 2,
                  height: 1,
                  bounds: { x: 6, y: 8, width: 21, height: 15 },
                  color: { space: 'cmyk', samples: Uint8Array.of(40, 30, 20, 10, 3, 94, 28, 50) },
                  alpha: Uint8Array.of(103, 255),
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: 'Varnish',
      items: [
        { kind: 'clipGroup', clip: geometry, items: [] },
        {
          kind: 'path',
          geometry,
          fill: {
            paint: { kind: 'spot', spot: varnish, tint: 0.64 },
          },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.8] }, width: 1.3 },
        },
        { kind: 'group', blendMode: 'Multiply', items: [{ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0.3, 0.05, 0, 0] } } }] },
      ],
    },
    {
      name: 'Foil',
      opacity: 0.71,
      locked: true,
      items: [
        { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.24, 0.65, 0.1] } } },
        { kind: 'path', geometry, stroke: { paint: { kind: 'process', cmyk: [0.1, 0, 0.4, 0.5] }, width: 0.6 } },
        {
          kind: 'raster',
          width: 2,
          height: 1,
          bounds: { x: 12, y: 11, width: 6, height: 3 },
          color: { space: 'spot', spot: varnish, samples: Uint8Array.of(41, 203) },
          alpha: Uint8Array.of(255, 77),
        },
      ],
    },
  ],
};

const black: ProcessSwatch = { name: 'C=0 M=0 Y=0 K=100', cmyk: [0, 0, 0, 1] };
const plateAlpha = Uint8Array.of(0, 90, 255, 17, 200, 255);
const plated: IllustratorDocument = {
  ...artwork,
  layers: [
    {
      name: '白',
      opacity: 0.3,
      items: [
        {
          kind: 'raster',
          width: 3,
          height: 2,
          bounds: { x: 6, y: 8, width: 21, height: 15 },
          color: { space: 'process', swatch: black, samples: plateAlpha },
          alpha: plateAlpha,
        },
      ],
    },
    ...artwork.layers,
  ],
};

const strokes: ReadonlyArray<Omit<Stroke, 'paint'>> = [
  { width: 1.3, cap: 'round', dash: { array: [3.1, 2.7, 0.4], phase: 1.9 } },
  { width: 0.8, cap: 'projecting', dash: { array: [4, 1.5], phase: 0 } },
  { width: 2.2, join: 'round' },
  { width: 1.7, join: 'bevel', overprint: true },
  { width: 2.6, miterLimit: 1.25 },
];
const strokeStyled: IllustratorDocument = {
  ...artwork,
  layers: [
    { name: 'Strokes', items: strokes.map(style => ({ kind: 'path', geometry, stroke: { paint: { kind: 'process', cmyk: [0.2, 0, 0, 0.9] }, ...style } })) },
  ],
};

const openGeometry: PathGeometry = { subpaths: geometry.subpaths.map(subpath => ({ ...subpath, closed: false })) };
const openPaths: IllustratorDocument = {
  ...artwork,
  layers: [
    {
      name: 'Open',
      items: [
        { kind: 'path', geometry: openGeometry, stroke: { paint: { kind: 'process', cmyk: [0, 0.3, 0, 0.8] }, width: 1.4, cap: 'projecting' } },
        {
          kind: 'path',
          geometry: {
            subpaths: [
              ...openGeometry.subpaths,
              {
                start: [12, 9],
                segments: [
                  { kind: 'line', to: [19, 9] },
                  { kind: 'line', to: [16, 15.5] },
                ],
              },
            ],
          },
          fill: { paint: { kind: 'process', cmyk: [0.5, 0, 0, 0] } },
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.6 },
        },
        { kind: 'clipGroup', clip: openGeometry, items: [{ kind: 'path', geometry: openGeometry, fill: { paint: { kind: 'spot', spot: varnish } } }] },
      ],
    },
  ],
};

const severalArtboards: IllustratorDocument = {
  ...artwork,
  artboards: [...artwork.artboards, { x: 20, y: -50.5, width: 35, height: 45 }, { name: '裏', x: -30.25, y: 10, width: 50, height: 20 }],
};

// A localized registration name, a registration fill at 0.3 and stroke at 1, a spot fill and a raster that tints a process swatch, so that the header and palette list registration before the swatch and the spot.
const registration: IllustratorDocument = {
  ...artwork,
  registrationName: '[レジストレーション]',
  layers: [
    {
      name: 'Marks',
      items: [
        { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: varnish } } },
        {
          kind: 'raster',
          width: 3,
          height: 2,
          bounds: { x: 6, y: 8, width: 21, height: 15 },
          color: { space: 'process', swatch: black, samples: plateAlpha },
          alpha: plateAlpha,
        },
        { kind: 'path', geometry, fill: { paint: { kind: 'registration', tint: 0.3 } }, stroke: { paint: { kind: 'registration', tint: 1 }, width: 0.25 } },
      ],
    },
  ],
};

// Rasters placed upright, mirrored each way, turned a quarter each way, turned 30 degrees and skewed, each with a different colour in each corner, and a spot ramp turned 30 degrees; the turn is built from a square root alone, which every runtime computes alike.
const cos30 = Math.sqrt(3) / 2;
const cornerRaster = (matrix: RasterMatrix): RasterItem => ({
  kind: 'raster',
  width: 3,
  height: 2,
  matrix,
  color: { space: 'cmyk', samples: Uint8Array.of(255, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 255) },
  alpha: Uint8Array.of(255, 255, 200, 255, 120, 255),
});
const matrixRasters: IllustratorDocument = {
  ...artwork,
  artboards: [{ name: 'Turns', width: 200, height: 120 }],
  layers: [
    {
      name: 'Rasters',
      items: [
        cornerRaster([30, 0, 0, 12, 10, 10]),
        cornerRaster([-30, 0, 0, 12, 80, 10]),
        cornerRaster([30, 0, 0, -12, 90, 22]),
        cornerRaster([0, 30, -12, 0, 152, 10]),
        cornerRaster([0, -30, 12, 0, 160, 40]),
        cornerRaster([30 * cos30, 15, -6, 12 * cos30, 20, 60]),
        cornerRaster([30, 0, 8, 12, 80, 60]),
        {
          kind: 'raster',
          width: 4,
          height: 2,
          matrix: [40 * cos30, 20, -8, 16 * cos30, 140, 70],
          color: { space: 'spot', spot: varnish, samples: Uint8Array.of(0, 85, 170, 255, 0, 85, 170, 255) },
          alpha: new Uint8Array(8).fill(255),
        },
      ],
    },
  ],
};

// One filled curve, whose least y lies between its ends and is the same in every runtime only when the cubic is evaluated by products.
const curveBounds: IllustratorDocument = {
  ...artwork,
  artboards: [{ name: 'Curve', width: 1000, height: 1000 }],
  layers: [
    {
      name: 'Curve',
      items: [
        {
          kind: 'path',
          geometry: {
            subpaths: [{ start: [472.9, 517.79], segments: [{ kind: 'curve', control1: [253.51, 306.59], control2: [126.46, 977.36], to: [705.23, 685.05] }] }],
          },
          fill: { paint: { kind: 'process', cmyk: [0, 0.24, 0.65, 0.1] } },
        },
      ],
    },
  ],
};

const rawFrame = (bytes: Uint8Array): Uint8Array => {
  // The single-segment frame has one raw block and a two-byte content size (RFC 8878, 3.1.1).
  const size = bytes.length - 256;
  const block = (bytes.length << 3) | 1;
  assert.isAtLeast(size, 0);
  assert.isAtMost(size, 65_535);
  const frame = new Uint8Array(10 + bytes.length);
  frame.set([0x28, 0xb5, 0x2f, 0xfd, 0x60, size & 255, size >>> 8, block & 255, (block >>> 8) & 255, block >>> 16]);
  frame.set(bytes, 10);
  return frame;
};

// A page core draws at the artboard's size, with the plated artwork's native copy attached and saved in full.
const attachedPage = (model: IllustratorDocument = plated): Uint8Array<ArrayBuffer> => {
  const page = createDocument();
  page.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(35)) }).draw(content => {
    content.fillColor(cmyk(0, 0.24, 0.65, 0.1));
    content.path(path => path.rect(4.2, 5.6, 20.9, 20));
    content.fill('nonzero');
  });
  const document = loadDocument(page.save().toBytes());
  const { digest } = attachIllustratorData(document, model);
  return document.save({ mode: 'full', fileIdentifier: [digest, digest] }).toBytes();
};

// A primer plate at full tint, and a curve whose highest x is 8, at t = 2/3.
const fullTint: IllustratorDocument = {
  ...artwork,
  layers: [
    {
      name: 'Primer',
      items: [
        { kind: 'raster', width: 700, height: 500, bounds: { x: 10, y: 10, width: 14, height: 10 }, color: { space: 'spot', spot: varnish } },
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [0, 0],
                segments: [
                  { kind: 'curve', control1: [4, 5], control2: [14, 10], to: [3, 15] },
                  { kind: 'line', to: [0, 15] },
                ],
              },
            ],
          },
          fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
        },
      ],
    },
  ],
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the Illustrator output revision and written PDF bytes', async () => {
  expect(OUTPUT_REVISION, 'Set expected.revision to OUTPUT_REVISION and record the hashes for it.').toBe(expected.revision);
  assert.deepEqual(
    {
      layered: await sha256(writeIllustratorPdf(artwork, { info: { title: 'Layered proof' } })),
      layeredRawBlocks: await sha256(writeIllustratorPdf(artwork, { compression: 'zstandard-raw-blocks', nativeOrigin: 'artboard-top-left' })),
      layeredExternalFrame: await sha256(writeIllustratorPdf(artwork, { compression: { zstandard: rawFrame } })),
      strokeStyles: await sha256(writeIllustratorPdf(strokeStyled)),
      openPaths: await sha256(writeIllustratorPdf(openPaths)),
      artboards: await sha256(writeIllustratorPdf(severalArtboards)),
      platedCompatibility17: await sha256(writeIllustratorPdf(plated, { compatibility: 'illustrator-17' })),
      fullTintCompatibility17: await sha256(writeIllustratorPdf(fullTint, { compatibility: 'illustrator-17' })),
      attachedCompatibility17: await sha256(attachedPage()),
      linearGradient: await sha256(
        attachedPage({
          ...artwork,
          layers: [
            {
              name: 'Ramp',
              items: [
                {
                  kind: 'path',
                  geometry,
                  fill: {
                    paint: {
                      kind: 'gradient',
                      gradient: {
                        shape: { kind: 'linear', start: [4, 8], end: [21, 17] },
                        stops: [
                          { offset: 0, color: { kind: 'process', cmyk: [0, 1, 0, 0] } },
                          { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          ],
        }),
      ),
      registration: await sha256(writeIllustratorPdf(registration)),
      matrixRasters: await sha256(writeIllustratorPdf(matrixRasters)),
      curveBounds: await sha256(writeIllustratorPdf(curveBounds)),
    },
    expected.hashes,
    revisionMessage,
  );
});
