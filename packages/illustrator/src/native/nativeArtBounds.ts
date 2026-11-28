import type { Bounds } from '../geometry/bounds.ts';
import type { Item, Layer, PathGeometry, Point, Segment, Subpath } from '../model/illustratorDocument.ts';

import { visibleArtBounds } from '../geometry/bounds.ts';
import { cubicSegments } from '../model/cubicSegments.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';
import { formatNativePoint } from './writePath.ts';
import { rasterMatrix } from './writeRaster.ts';

const storedPoint = (point: Point, yOffset: number): Point => {
  const [x, y] = formatNativePoint(point, yOffset);
  return [Number(x), Number(y)];
};

const storedSubpath = (subpath: Subpath, yOffset: number): Subpath => ({
  start: storedPoint(subpath.start, yOffset),
  segments: cubicSegments(subpath).map((segment): Segment =>
    segment.kind === 'line'
      ? { kind: 'line', to: storedPoint(segment.to, yOffset) }
      : {
          kind: 'curve',
          control1: storedPoint(segment.control1, yOffset),
          control2: storedPoint(segment.control2, yOffset),
          to: storedPoint(segment.to, yOffset),
        },
  ),
});

const storedGeometry = (geometry: PathGeometry, yOffset: number): PathGeometry => ({
  ...geometry,
  subpaths: geometry.subpaths.map(subpath => storedSubpath(subpath, yOffset)),
});

const storedItem = (item: Item, yOffset: number): Item => {
  switch (item.kind) {
    case 'path': {
      const geometry = storedGeometry(item.geometry, yOffset);
      return item.stroke === undefined
        ? { ...item, geometry }
        : { ...item, geometry, stroke: { ...item.stroke, width: Number(formatNativeNumber(item.stroke.width)) } };
    }
    case 'raster': {
      const [scaleX, , , scaleY, tx, ty] = rasterMatrix(item, yOffset);
      const width = Number(scaleX) * item.width;
      const height = Number(scaleY) * item.height;
      return { ...item, bounds: { x: Number(tx), y: Number(ty) - height, width, height } };
    }
    case 'clipGroup': {
      // A clipping group is bounded by its clipping path alone.
      return { ...item, clip: storedGeometry(item.clip, yOffset) };
    }
    case 'group': {
      return { ...item, items: item.items.map(child => storedItem(child, yOffset)) };
    }
    default: {
      return item;
    }
  }
};

/**
 * Bounds the visible art from the numbers the native artwork lines store, in native coordinates, so a document read back from those lines gives the same bounds.
 * Returns `undefined` when no visible object contributes bounds.
 */
export const nativeArtBounds = (layers: ReadonlyArray<Layer>, yOffset: number): Bounds | undefined =>
  visibleArtBounds(layers.filter(layer => layer.visible !== false).map(layer => ({ ...layer, items: layer.items.map(item => storedItem(item, yOffset)) })));
