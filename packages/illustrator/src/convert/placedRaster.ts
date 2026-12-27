import type { AffineMatrix } from '../geometry/transform.ts';
import type { PathGeometry, RasterBounds, RasterItem } from '../model/illustratorDocument.ts';
import type { PageRaster } from './pageDraws.ts';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { ACCURACY, compose } from '../geometry/transform.ts';
import { vanishesOnPage } from '../model/validateDocument.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';

import { orientation } from './pageImages.ts';

/** The rectangle of a raster's bounds, whose corners the canvas must hold. */
export const boundsOutline = ({ x, y, width, height }: RasterBounds): PathGeometry => ({
  subpaths: [
    {
      start: [x, y],
      segments: [
        { kind: 'line', to: [coordinateNumber(x) + coordinateNumber(width), y] },
        { kind: 'line', to: [coordinateNumber(x) + coordinateNumber(width), coordinateNumber(y) + coordinateNumber(height)] },
        { kind: 'line', to: [x, coordinateNumber(y) + coordinateNumber(height)] },
      ],
    },
  ],
});

const roundsToZero = (scale: number): boolean => scale < 1 && formatNativeNumber(scale) === '0';

/** Where a raster lies, and the raster itself, whose samples are permuted only once it is asked for. */
export interface PlacedRaster {
  readonly bounds: RasterBounds;
  readonly item: () => RasterItem;
}

/** The raster an image draw gives under `matrix`, or `image-transform` where the composed matrix [a b c d e f] does not draw the unit square upright, turned by a quarter turn or mirrored. ISO 32000-1:2008, 8.9.4: the image's first row is drawn at the top of the unit square, along v = 1, and its first column along u = 0. With b and c 0, u runs along x by a and v along y by d; with a and d 0, u runs along y by b and v along x by c, the image's rows becoming the raster's columns. The other terms move the corner (1, 1) furthest, by √(b² + c²) or √(a² + d²), which must be 0.01 pt at most. */
export const rasterOf = (draw: PageRaster, matrix: AffineMatrix): PlacedRaster | 'image-transform' => {
  const [a, b, c, d, e, f] = compose(draw.transform, matrix);
  const limit = ACCURACY * ACCURACY;
  const upright = b * b + c * c <= limit;
  if (!upright && a * a + d * d > limit) {
    return 'image-transform';
  }
  const [across, down] = upright ? [a, d] : [c, b];
  const { image } = draw;
  const width = upright ? image.width : image.height;
  const height = upright ? image.height : image.width;
  const bounds = { x: e + Math.min(across, 0), y: f + Math.min(down, 0), width: Math.abs(across), height: Math.abs(down) };
  // The writer refuses a raster whose scale the native copy writes as 0, or whose side the page does. A scale of 1 or more cannot round to 0 and may pass the digits the native copy writes, which leaves it to the canvas check.
  if (roundsToZero(bounds.width / width) || roundsToZero(bounds.height / height) || vanishesOnPage(bounds.width) || vanishesOnPage(bounds.height)) {
    return 'image-transform';
  }
  // Upright, the raster's columns run with u, reversed where a < 0, and its rows, top first, against v, reversed where d < 0. Turned, its columns run with v, so against the image's rows where c > 0, and its rows against u where b > 0.
  const turn = upright ? orientation(false, a < 0, d < 0) : orientation(true, c > 0, b > 0);
  const { mask } = draw;
  const item = (): RasterItem => {
    const planes = image.oriented(turn);
    const color: RasterItem['color'] =
      mask?.space === 'cmyk'
        ? mask
        : mask !== undefined
          ? mask.samples === undefined
            ? { space: 'spot', spot: mask.spot }
            : { space: 'spot', spot: mask.spot, samples: mask.samples }
          : image.colour.kind === 'spot'
            ? { space: 'spot', spot: image.colour.spot, samples: planes.samples }
            : { space: 'cmyk', samples: planes.samples };
    return { kind: 'raster', width, height, bounds, color, alpha: planes.alpha };
  };
  return { bounds, item };
};
