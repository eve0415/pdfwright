import type { RasterItem } from '../model/illustratorDocument.ts';

/** The cosine of 30 degrees, built from a square root alone so that every runtime computes the same double. */
export const COS_30: number = Math.sqrt(3) / 2;

/** The name of each placement. */
export type MatrixPlacementName = 'upright' | 'mirroredInX' | 'mirroredInY' | 'quarterTurnAnticlockwise' | 'quarterTurnClockwise' | 'turned30' | 'skewed';

/** An image matrix in numbers. */
export type NumberMatrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

/**
 * Placements of a 3 × 2 raster across 30 points and up 12, so that a pixel is 10 points wide and 6 points high and swapping W and H, transposing b and c or flipping a sign moves a corner.
 * Each matrix is the image matrix of ISO 32000-1:2008, 8.9.4: the top row of samples lies along v = 1.
 */
export const MATRIX_PLACEMENTS: Readonly<Record<MatrixPlacementName, NumberMatrix>> = {
  upright: [30, 0, 0, 12, 40, 50],
  mirroredInX: [-30, 0, 0, 12, 70, 50],
  mirroredInY: [30, 0, 0, -12, 40, 62],
  quarterTurnAnticlockwise: [0, 30, -12, 0, 52, 50],
  quarterTurnClockwise: [0, -30, 12, 0, 40, 80],
  turned30: [30 * COS_30, 30 * 0.5, -12 * 0.5, 12 * COS_30, 46, 50],
  skewed: [30, 0, 8, 12, 40, 50],
};

/** The names of the placements, in the order above. */
export const MATRIX_PLACEMENT_NAMES: ReadonlyArray<MatrixPlacementName> = [
  'upright',
  'mirroredInX',
  'mirroredInY',
  'quarterTurnAnticlockwise',
  'quarterTurnClockwise',
  'turned30',
  'skewed',
];

/** A corner pixel of the image. */
export type ImageCorner = 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

/** The CMYK colour of each corner pixel, top left cyan, top right magenta, bottom left yellow and bottom right black; the two middle pixels are white. */
export const CORNER_COLOURS: Readonly<Record<ImageCorner, readonly [number, number, number, number]>> = {
  topLeft: [255, 0, 0, 0],
  topRight: [0, 255, 0, 0],
  bottomLeft: [0, 0, 255, 0],
  bottomRight: [0, 0, 0, 255],
};

const WHITE = [0, 0, 0, 0] as const;

/** The CMYK samples of the 3 × 2 raster, top row first. */
export const cornerSamples = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from([CORNER_COLOURS.topLeft, WHITE, CORNER_COLOURS.topRight, CORNER_COLOURS.bottomLeft, WHITE, CORNER_COLOURS.bottomRight].flat());

/** An opaque 3 × 2 CMYK raster with a different colour in each corner pixel, placed by `matrix`. */
export const cornerRaster = (matrix: NumberMatrix): RasterItem<Uint8Array> => ({
  kind: 'raster',
  width: 3,
  height: 2,
  matrix,
  color: { space: 'cmyk', samples: cornerSamples() },
  alpha: new Uint8Array(6).fill(255),
});
