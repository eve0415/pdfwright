import type { IllustratorDocument, Item, LinearGradient, PathItem, RasterItem } from '../model/illustratorDocument.ts';
import type { PdfDate } from '@pdfwright/core';

import { pdfDate } from '@pdfwright/core';

import { writeNative } from '../native/writeNative.ts';

import { edited } from './nativeEdits.ts';

export const date: PdfDate = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
export const geometry = {
  subpaths: [
    {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [10, 0] },
        { kind: 'line', to: [10, 10] },
        { kind: 'line', to: [0, 10] },
      ],
    },
  ],
} as const;
const [square] = geometry.subpaths;
export const white = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } } as const;
export const document: IllustratorDocument = {
  artboards: [{ width: 100, height: 70, name: 'Board' }],
  bleed: 3,
  layers: [
    { name: 'Hidden', visible: false, items: [] },
    {
      name: 'Design',
      opacity: 0.3,
      items: [
        { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: white, tint: 0.25 } } },
        { kind: 'path', geometry: { subpaths: [square, square] }, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2 } },
        {
          kind: 'raster',
          width: 1,
          height: 1,
          bounds: { x: 5, y: 6, width: 7, height: 8 },
          color: { space: 'spot', spot: white },
          alpha: new Uint8Array([64]),
        },
        { kind: 'group', opacity: 0.5, items: [{ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.5, 0, 0] } } }] },
        {
          kind: 'clipGroup',
          clip: geometry,
          items: [
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 1, y: 2, width: 3, height: 4 },
              color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4]) },
              alpha: new Uint8Array([128]),
            },
          ],
        },
      ],
    },
  ],
  lastModified: date,
  title: 'Round trip',
};

export const nativeBytes: Uint8Array = writeNative(document).bytes;

const planeRaster = (size: number): RasterItem => ({
  kind: 'raster',
  width: size,
  height: size,
  bounds: { x: 5, y: 6, width: 8, height: 2 },
  color: { space: 'spot', spot: white, samples: new Uint8Array(size * size).fill(7) },
  alpha: new Uint8Array(size * size).fill(9),
});
export const planeNative = (size: number): Uint8Array =>
  writeNative({ artboards: [{ width: 100, height: 70 }], layers: [{ name: 'White', items: [planeRaster(size)] }], lastModified: date }).bytes;
// The reader inverts the planes of a kind 2 raster.
export const asKindTwo = (bytes: Uint8Array): Uint8Array => edited(bytes, ' 3 Xh', ' 2 Xh');

export const designLb = '1 1 1 1 0 0 1 1 255 79 79 0 50 0 Lb';

export const gold = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } } as const;
export const sky = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } } as const;
// Three stops with asymmetric midpoints, a spot at tint 0.3 and a spot with an RGB alternate, so that a midpoint read from the neighbouring line, a tint read as its complement or a twin left unread changes the model.
export const rampStops: LinearGradient['stops'] = [
  { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
  { offset: 0.4, midpoint: 0.7, color: { kind: 'spot', spot: gold, tint: 0.3 } },
  { offset: 1, color: { kind: 'spot', spot: sky } },
];
export const shadedPath = (start: readonly [number, number], end: readonly [number, number], stops: LinearGradient['stops'] = rampStops): PathItem => ({
  kind: 'path',
  geometry,
  fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'linear', start, end }, stops, name: 'Ramp' } } },
});
export const yellowPath: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } } };
export const shadedModel = (...items: ReadonlyArray<Item>): IllustratorDocument => ({
  artboards: [{ width: 100, height: 70 }],
  layers: [{ name: 'Art', items }],
  lastModified: date,
});
export const shadedText: string = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), yellowPath)).bytes);
