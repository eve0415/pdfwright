import type { Bounds, WrittenNumbers } from '../geometry/bounds.ts';
import type { Layer } from '../model/illustratorDocument.ts';
import type { NativePointFormatter } from './writePath.ts';

import { writtenArtBounds } from '../geometry/bounds.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';
import { createPointFormatter } from './writePath.ts';
import { rasterMatrix } from './writeRaster.ts';

const nativeNumbers = (yOffset: number, formatPoint: NativePointFormatter): WrittenNumbers => ({
  point: point => {
    const [x, y] = formatPoint(point, yOffset);
    return [Number(x), Number(y)];
  },
  width: width => Number(formatNativeNumber(width)),
  // A stored scale times a whole pixel count, and a stored top less that height, are numbers at native precision, so rounding them there removes only the binary rounding of the arithmetic.
  raster: item => {
    const size = { width: item.width, height: item.height };
    const [scaleX, , , scaleY, tx, ty] = rasterMatrix(item, size, yOffset);
    const width = Number(formatNativeNumber(Number(scaleX) * size.width));
    const height = Number(formatNativeNumber(Number(scaleY) * size.height));
    return { x: Number(tx), y: Number(formatNativeNumber(Number(ty) - height)), width, height };
  },
});

/**
 * Bounds the visible art from the numbers the native artwork lines store, in native coordinates, so a document read back from those lines gives the same bounds.
 * Returns `undefined` when no visible object contributes bounds.
 */
export const nativeArtBounds = (
  layers: ReadonlyArray<Layer>,
  yOffset: number,
  formatPoint: NativePointFormatter = createPointFormatter(),
): Bounds | undefined => writtenArtBounds(layers, nativeNumbers(yOffset, formatPoint));
