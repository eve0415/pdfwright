import type { RasterMatrix, RasterPlacement } from '../model/illustratorDocument.ts';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { singularMatrix } from '../geometry/rasterMatrix.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

const number = coordinateNumber;

/** The pixel size of a raster, read once so that its samples, byte counts, size lines and scales agree. */
export interface RasterSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The tokens of a raster's placement matrix as the native copy stores them: the per-pixel scales for a raster of `size` and the image's top-left corner, with y moved by `yOffset`.
 * The `Xh` of Illustrator's `Adobe_ColorImage_AI6` procset concatenates this matrix and images the samples through `[W 0 0 -H 0 0]`, so sample (i, j), rows counted down, lands at N·(i, −j); an image matrix M puts it at M·(i/W, 1 − j/H) (ISO 32000-1:2008, 8.9.4), so N is `[a/W b/W c/H d/H e+c f+d]`.
 */
export const rasterMatrix = (
  item: RasterPlacement,
  { width, height }: RasterSize,
  yOffset: number,
): readonly [string, string, string, string, string, string] => {
  if (item.matrix !== undefined) {
    const [a, b, c, d, e, f] = item.matrix;
    return [
      formatNativeNumber(number(a) / width),
      formatNativeNumber(number(b) / width),
      formatNativeNumber(number(c) / height),
      formatNativeNumber(number(d) / height),
      formatNativeNumber(number(e) + number(c)),
      formatNativeNumber(number(f) + number(d) + yOffset),
    ];
  }
  const scaleX = number(item.bounds.width) / width;
  const scaleY = number(item.bounds.height) / height;
  const tx = number(item.bounds.x);
  const ty = number(item.bounds.y) + number(item.bounds.height) + yOffset;
  const zero = formatNativeNumber(0);
  return [formatNativeNumber(scaleX), zero, zero, formatNativeNumber(scaleY), formatNativeNumber(tx), formatNativeNumber(ty)];
};

/** Whether a raster of `size` pixels placed by `matrix` has no area: its 2×2 part is singular as given, or as the native copy writes it, whose first four tokens do not depend on the native origin. */
export const rasterWithoutArea = (matrix: RasterMatrix, size: RasterSize): boolean => {
  const tokens = rasterMatrix({ matrix }, size, 0);
  // A token holds at most 15 significant digits, so the number it parses to prints as the token itself.
  return (
    singularMatrix([matrix[0], matrix[1], matrix[2], matrix[3]]) || singularMatrix([Number(tokens[0]), Number(tokens[1]), Number(tokens[2]), Number(tokens[3])])
  );
};
