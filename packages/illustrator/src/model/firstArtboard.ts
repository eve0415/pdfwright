import type { Artboard, IllustratorDocument } from './illustratorDocument.ts';

import { UnsupportedFeatureError, ValidationError } from '@pdfwright/core';

/** The first artboard, from whose lower-left corner every model coordinate is measured and which the writer writes. */
export const firstArtboard = (document: IllustratorDocument): Artboard => {
  const [artboard] = document.artboards;
  if (artboard === undefined) {
    throw new ValidationError('a document needs at least one artboard', 'illustrator-model');
  }
  return artboard;
};

/** The one artboard the writer writes; a document with more raises `UnsupportedFeatureError` with reason `illustrator-artboards`, whatever entry point writes it. */
export const writtenArtboard = (document: IllustratorDocument): Artboard => {
  if (document.artboards.length > 1) {
    throw new UnsupportedFeatureError('writing more than one artboard is unsupported', 'illustrator-artboards');
  }
  return firstArtboard(document);
};
