import type { Bounds, WrittenNumbers } from '../geometry/bounds.ts';
import type { Layer } from '../model/illustratorDocument.ts';

import { writtenArtBounds } from '../geometry/bounds.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';
import { formatNativePoint } from './writePath.ts';
import { rasterMatrix } from './writeRaster.ts';

const nativeNumbers = (yOffset: number): WrittenNumbers => ({
  point: point => {
    const [x, y] = formatNativePoint(point, yOffset);
    return [Number(x), Number(y)];
  },
  width: width => Number(formatNativeNumber(width)),
  raster: item => {
    const [scaleX, , , scaleY, tx, ty] = rasterMatrix(item, yOffset);
    const width = Number(scaleX) * item.width;
    const height = Number(scaleY) * item.height;
    return { x: Number(tx), y: Number(ty) - height, width, height };
  },
});

/**
 * Bounds the visible art from the numbers the native artwork lines store, in native coordinates, so a document read back from those lines gives the same bounds.
 * Returns `undefined` when no visible object contributes bounds.
 */
export const nativeArtBounds = (layers: ReadonlyArray<Layer>, yOffset: number): Bounds | undefined => writtenArtBounds(layers, nativeNumbers(yOffset));
