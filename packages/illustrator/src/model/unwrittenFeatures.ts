import type { IllustratorDocument, Item, PathGeometry } from './illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

/** Whether a geometry has an open subpath, which the writer refuses with reason `illustrator-open-path`. */
export const hasOpenSubpath = (geometry: PathGeometry): boolean => geometry.subpaths.some(subpath => subpath.closed === false);

const refuseOpen = (geometry: PathGeometry): void => {
  if (hasOpenSubpath(geometry)) {
    throw new UnsupportedFeatureError('writing an open subpath is unsupported', 'illustrator-open-path');
  }
};

/** A refused value the writer can write, named by the reason its refusal carries, which only the package's own tests and checks admit. */
export type AdmittedFeature = 'illustrator-artboards' | 'illustrator-open-path';

/** Refuses a document with more than one artboard unless `admitted` names `illustrator-artboards`; the native writer and the page drawer ask it again of the document they are given, so a document prepared with one artboard does not let them write several. */
export const refuseArtboards = (document: IllustratorDocument, admitted: ReadonlyArray<AdmittedFeature>): void => {
  if (document.artboards.length > 1 && !admitted.includes('illustrator-artboards')) {
    throw new UnsupportedFeatureError('writing more than one artboard is unsupported', 'illustrator-artboards');
  }
};

const refuseItems = (items: ReadonlyArray<Item>, admitted: ReadonlyArray<AdmittedFeature>): void => {
  for (const item of items) {
    if (item.kind === 'path') {
      if (!admitted.includes('illustrator-open-path')) {
        refuseOpen(item.geometry);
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
 * Refuses a validated document that uses a value the writer does not write: more than one artboard or an open subpath. Their native form has not been confirmed in Illustrator, so the writer writes neither the native copy nor the page for them. The writer can write several artboards and open subpaths, which are refused unless `admitted` names them, so that files for that confirmation can be written.
 */
export const refuseUnwrittenFeatures = (document: IllustratorDocument, admitted: ReadonlyArray<AdmittedFeature> = []): void => {
  refuseArtboards(document, admitted);
  for (const layer of document.layers) {
    refuseItems(layer.items, admitted);
  }
};
