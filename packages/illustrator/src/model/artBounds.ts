import type { Bounds } from '../geometry/bounds.ts';
import type { IllustratorDocument } from './illustratorDocument.ts';

import { itemBounds, visibleBounds } from '../geometry/bounds.ts';
import { coordinateNumber } from '../geometry/coordinateNumber.ts';

import { firstArtboard } from './firstArtboard.ts';

/** Returns the union of visible art, or the artboard when no visible object contributes bounds. */
export const artBounds = (document: IllustratorDocument): Bounds => {
  const bounds = visibleBounds(document.layers, itemBounds);
  if (bounds !== undefined) {
    return bounds;
  }
  const { width, height } = firstArtboard(document);
  return { minX: 0, minY: 0, maxX: coordinateNumber(width), maxY: coordinateNumber(height) };
};
