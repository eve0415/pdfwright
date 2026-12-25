import type { Artboard, IllustratorDocument } from './illustratorDocument.ts';

import { IllustratorValidationError } from '../error/illustratorValidationError.ts';

/** The first artboard, from whose lower-left corner every model coordinate is measured, and which the native header's cropmarks and boxes name. */
export const firstArtboard = (document: IllustratorDocument): Artboard => {
  const [artboard] = document.artboards;
  if (artboard === undefined) {
    throw new IllustratorValidationError('a document needs at least one artboard', 'illustrator-model');
  }
  return artboard;
};
