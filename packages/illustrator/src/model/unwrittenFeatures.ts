import type { IllustratorDocument, Item, PathGeometry, Stroke } from './illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

import { coordinateNumber } from './coordinateNumber.ts';

const refuseOpen = (geometry: PathGeometry): void => {
  if (geometry.subpaths.some(subpath => subpath.closed === false)) {
    throw new UnsupportedFeatureError('writing an open subpath is unsupported', 'illustrator-open-path');
  }
};

const refuseStyle = ({ cap, join, miterLimit, dash }: Stroke): void => {
  if (
    (cap ?? 'butt') !== 'butt' ||
    (join ?? 'miter') !== 'miter' ||
    (miterLimit ?? 10) !== 10 ||
    (dash !== undefined && (dash.array.length > 0 || coordinateNumber(dash.phase) !== 0))
  ) {
    throw new UnsupportedFeatureError(
      'writing a stroke style other than butt caps, miter joins, a miter limit of 10 and a solid line is unsupported',
      'illustrator-stroke-style',
    );
  }
};

const refuseItems = (items: ReadonlyArray<Item>): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      refuseOpen(item.geometry);
      if (item.stroke !== undefined) {
        refuseStyle(item.stroke);
      }
    } else if (item.kind === 'clipGroup') {
      refuseOpen(item.clip);
      refuseItems(item.items);
    } else if (item.kind === 'group') {
      refuseItems(item.items);
    }
  }
};

/**
 * Refuses a validated document that uses a value the writer does not write: more than one artboard, an open subpath, or a stroke whose cap, join, miter limit or dash is not the default the writer draws. Their native form has not been confirmed in Illustrator, so the writer writes neither the native copy nor the page for them.
 */
export const refuseUnwrittenFeatures = (document: IllustratorDocument): void => {
  if (document.artboards.length > 1) {
    throw new UnsupportedFeatureError('writing more than one artboard is unsupported', 'illustrator-artboards');
  }
  for (const layer of document.layers) {
    refuseItems(layer.items);
  }
};
