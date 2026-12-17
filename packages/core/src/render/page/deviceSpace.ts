import type { Matrix } from '../../content/matrix.ts';
import type { PagePlacement } from '../../document/pageGeometry.ts';
import type { Bounds } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';

import { multiply } from '../../content/matrix.ts';

/** How large a rendered page is: `resolution` at `pixelsPerInch` pixels per inch of the page, or `fit` at the largest scale at which the page fits inside `width` by `height` pixels. */
export type RenderSize =
  | { readonly kind: 'resolution'; readonly pixelsPerInch: number }
  | { readonly kind: 'fit'; readonly width: number; readonly height: number };

/** The device space of a rendered page: the buffer's size, the matrix from the page's default user space to device pixels, and the page box in device pixels. */
export interface DeviceSpace {
  readonly width: number;
  readonly height: number;
  /** Device pixels per point of the rotated box, UserUnit included. */
  readonly scale: number;
  /** Maps the page's default user space to device space, with the origin at the top left and y down. */
  readonly matrix: Matrix;
  /** The page box in device pixels, w × scale by h × scale before rounding, within the buffer: the clip every paint starts under. */
  readonly page: Bounds;
}

/**
 * The device space of a page of `geometry` at `size`: scaled uniformly by `pixelsPerInch / 72`, or for `fit` by the largest scale at which the rotated box fits, its buffer max(1, floor(w × scale + 0.5)) by max(1, floor(h × scale + 0.5)) pixels for the rotated box's w by h in points, the content not stretched to the rounded size.
 * Checks the buffer's area with `memory` before anything is allocated, throwing ResourceLimitError `max-render-pixels` past `maxPixels`, and for an area whose RGBA bytes, four a pixel, are not a finite safe integer.
 */
export const deviceSpace = (geometry: PagePlacement, size: RenderSize, memory: RenderMemory): DeviceSpace => {
  const { width: w, height: h } = geometry;
  const scale = size.kind === 'resolution' ? size.pixelsPerInch / 72 : Math.min(size.width / w, size.height / h);
  const deviceWidth = w * scale;
  const deviceHeight = h * scale;
  const width = Math.max(1, Math.floor(deviceWidth + 0.5));
  const height = Math.max(1, Math.floor(deviceHeight + 0.5));
  const pixels = width * height;
  memory.checkPixels(Number.isSafeInteger(width) && Number.isSafeInteger(height) && Number.isSafeInteger(pixels * 4) ? pixels : Infinity);
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = geometry.matrix;
  // The box's lower left corner goes to the bottom left of the buffer and y turns downward.
  const matrix = multiply([a, b, c, d, e, f], [scale, 0, 0, -scale, 0, deviceHeight]);
  return { width, height, scale, matrix, page: { left: 0, top: 0, right: Math.min(width, deviceWidth), bottom: Math.min(height, deviceHeight) } };
};
