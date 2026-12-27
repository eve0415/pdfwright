import type { Bounds, WrittenNumbers } from '../geometry/bounds.ts';
import type { Layer, RasterItem } from '../model/illustratorDocument.ts';

import { writtenArtBounds } from '../geometry/bounds.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { rasterMatrix } from '../syntax/rasterTokens.ts';

import { formatNativePoint } from './writePath.ts';

const native = (value: number): number => Number(formatNativeNumber(value));

const nativeNumbers = (yOffset: number): WrittenNumbers => ({
  point: point => {
    const [x, y] = formatNativePoint(point, yOffset);
    return [Number(x), Number(y)];
  },
  width: width => Number(formatNativeNumber(width)),
  // Rasters are bounded from their stored tokens by `nativeRasterBounds`.
  raster: item => (item.matrix === undefined ? { bounds: item.bounds } : { matrix: item.matrix }),
});

// A stored scale times a whole pixel count, and a stored corner plus or less such a product, are numbers at native precision, so rounding them there removes only the binary rounding of the arithmetic.
const nativeRasterBounds =
  (yOffset: number) =>
  (item: RasterItem): Bounds => {
    const size = { width: item.width, height: item.height };
    const tokens = rasterMatrix(item, size, yOffset);
    const [t0, t1, t2, t3, t4, t5] = [
      Number(tokens[0]),
      Number(tokens[1]),
      Number(tokens[2]),
      Number(tokens[3]),
      Number(tokens[4]),
      Number(tokens[5]),
    ] as const;
    // An upright raster's top-left corner and size.
    if (tokens[1] === '0' && tokens[2] === '0' && t0 > 0 && t3 > 0) {
      const width = native(t0 * size.width);
      const height = native(t3 * size.height);
      const y = native(t5 - height);
      return { minX: t4, minY: y, maxX: t4 + width, maxY: y + height };
    }
    // The procset places sample (i, j), rows counted down, at N·(i, −j), so the corners are (T4, T5), (T4 + T0·W, T5 + T1·W), (T4 − T2·H, T5 − T3·H) and their sum.
    const [rowX, rowY, columnX, columnY] = [native(t0 * size.width), native(t1 * size.width), native(t2 * size.height), native(t3 * size.height)];
    const xs = [t4, native(t4 + rowX), native(t4 - columnX), native(t4 + rowX - columnX)];
    const ys = [t5, native(t5 + rowY), native(t5 - columnY), native(t5 + rowY - columnY)];
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  };

/**
 * Bounds the visible art from the numbers the native artwork lines store, in native coordinates, so a document read back from those lines gives the same bounds.
 * Returns `undefined` when no visible object contributes bounds.
 */
export const nativeArtBounds = (layers: ReadonlyArray<Layer>, yOffset: number): Bounds | undefined =>
  writtenArtBounds(layers, nativeNumbers(yOffset), nativeRasterBounds(yOffset));
