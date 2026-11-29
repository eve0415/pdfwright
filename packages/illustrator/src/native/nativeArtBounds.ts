import type { Bounds, WrittenNumbers } from '../geometry/bounds.ts';
import type { Coordinate, Layer } from '../model/illustratorDocument.ts';

import { writtenArtBounds } from '../geometry/bounds.ts';
import { writtenNumber } from '../geometry/writtenNumber.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

import { formatNativeNumber, nativeFractionDigits } from './formatNativeNumber.ts';
import { rasterMatrix } from './writeRaster.ts';

// Below 10^14 a number keeps within the native 15-digit budget even where rounding carries into a new whole digit, so only the formatter refuses what it refuses.
const MAX_ARITHMETIC = 1e14;

// The number formatNativeNumber writes for a value, found without formatting a plain number away from a rounding midpoint.
const stored = (value: Coordinate): number =>
  typeof value === 'number' && Math.abs(value) < MAX_ARITHMETIC ? writtenNumber(value, nativeFractionDigits(value)) : Number(formatNativeNumber(value));

const nativeNumbers = (yOffset: number): WrittenNumbers => ({
  // The y offset is added as formatNativePoint adds it.
  point: ([x, y]) => [stored(x), stored(yOffset === 0 ? y : coordinateNumber(y) + yOffset)],
  width: stored,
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
