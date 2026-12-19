import type { IllustratorDocument, Item, PathGeometry, Stroke } from './illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

import { coordinateNumber } from './coordinateNumber.ts';

/** Whether a geometry has an open subpath, which the writer refuses with reason `illustrator-open-path`. */
export const hasOpenSubpath = (geometry: PathGeometry): boolean => geometry.subpaths.some(subpath => subpath.closed === false);

/** Whether a stroke's cap, join, miter limit or dash is not the default the writer draws, which it refuses with reason `illustrator-stroke-style`. */
export const hasUnwrittenStrokeStyle = ({ cap, join, miterLimit, dash }: Pick<Stroke, 'cap' | 'join' | 'miterLimit' | 'dash'>): boolean =>
  (cap ?? 'butt') !== 'butt' ||
  (join ?? 'miter') !== 'miter' ||
  (miterLimit ?? 10) !== 10 ||
  (dash !== undefined && (dash.array.length > 0 || coordinateNumber(dash.phase) !== 0));

const refuseOpen = (geometry: PathGeometry): void => {
  if (hasOpenSubpath(geometry)) {
    throw new UnsupportedFeatureError('writing an open subpath is unsupported', 'illustrator-open-path');
  }
};

const refuseStyle = (stroke: Stroke): void => {
  if (hasUnwrittenStrokeStyle(stroke)) {
    throw new UnsupportedFeatureError(
      'writing a stroke style other than butt caps, miter joins, a miter limit of 10 and a solid line is unsupported',
      'illustrator-stroke-style',
    );
  }
};

/** A refused model value or option the writer can write, named by the reason its refusal carries, which only the package's own tests and checks admit. */
export type AdmittedFeature =
  | 'illustrator-artboards'
  | 'illustrator-compatibility'
  | 'illustrator-open-path'
  | 'illustrator-process-raster'
  | 'illustrator-stroke-style';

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
      if (item.stroke !== undefined && !admitted.includes('illustrator-stroke-style')) {
        refuseStyle(item.stroke);
      }
    } else if (item.kind === 'raster') {
      if (item.color.space === 'process' && !admitted.includes('illustrator-process-raster')) {
        throw new UnsupportedFeatureError('writing a raster that tints a process swatch is unsupported', 'illustrator-process-raster');
      }
    } else if (item.kind === 'clipGroup') {
      if (!admitted.includes('illustrator-open-path')) {
        refuseOpen(item.clip);
      }
      refuseItems(item.items, admitted);
    } else {
      refuseItems(item.items, admitted);
    }
  }
};

/**
 * Refuses a validated document that uses a value the writer does not write: more than one artboard, an open subpath, a raster that tints a process swatch, or a stroke whose cap, join, miter limit or dash is not the default the writer draws. Their native form has not been confirmed in Illustrator, so the writer writes neither the native copy nor the page for them. The writer can write several artboards, open subpaths, process-swatch rasters and the stroke styles, which are refused unless `admitted` names them, so that files for that confirmation can be written.
 */
export const refuseUnwrittenFeatures = (document: IllustratorDocument, admitted: ReadonlyArray<AdmittedFeature> = []): void => {
  refuseArtboards(document, admitted);
  for (const layer of document.layers) {
    refuseItems(layer.items, admitted);
  }
};
