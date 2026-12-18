import type { IllustratorDocument, Item, PathGeometry, Stroke } from './illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

import { coordinateNumber } from './coordinateNumber.ts';
import { writtenArtboard } from './firstArtboard.ts';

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

/** A refused value the writer can write, named by the reason its refusal carries, which only the package's own tests and checks admit. */
export type AdmittedFeature = 'illustrator-open-path' | 'illustrator-stroke-style';

const refuseItems = (items: ReadonlyArray<Item>, admitted: ReadonlyArray<AdmittedFeature>): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      if (!admitted.includes('illustrator-open-path')) {
        refuseOpen(item.geometry);
      }
      if (item.stroke !== undefined && !admitted.includes('illustrator-stroke-style')) {
        refuseStyle(item.stroke);
      }
    } else if (item.kind === 'clipGroup') {
      if (!admitted.includes('illustrator-open-path')) {
        refuseOpen(item.clip);
      }
      refuseItems(item.items, admitted);
    } else if (item.kind === 'group') {
      refuseItems(item.items, admitted);
    }
  }
};

/**
 * Refuses a validated document that uses a value the writer does not write: more than one artboard, an open subpath, or a stroke whose cap, join, miter limit or dash is not the default the writer draws. Their native form has not been confirmed in Illustrator, so the writer writes neither the native copy nor the page for them. The writer can write open subpaths and the stroke styles, which are refused unless `admitted` names them, so that files for that confirmation can be written.
 */
export const refuseUnwrittenFeatures = (document: IllustratorDocument, admitted: ReadonlyArray<AdmittedFeature> = []): void => {
  writtenArtboard(document);
  for (const layer of document.layers) {
    refuseItems(layer.items, admitted);
  }
};
