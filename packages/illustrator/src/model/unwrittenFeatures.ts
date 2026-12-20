import type { IllustratorDocument } from './illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

/** A refused value the writer can write, named by the reason its refusal carries, which only the package's own tests and checks admit. */
export type AdmittedFeature = 'illustrator-artboards';

/**
 * Refuses a document with more than one artboard unless `admitted` names `illustrator-artboards`. The native form of several has not been confirmed in Illustrator, so the writer writes neither the native copy nor the page for them, but can write them so that files for that confirmation can be written.
 * The native writer and the page drawer ask it again of the document they are given, so a document prepared with one artboard does not let them write several.
 */
export const refuseArtboards = (document: IllustratorDocument, admitted: ReadonlyArray<AdmittedFeature> = []): void => {
  if (document.artboards.length > 1 && !admitted.includes('illustrator-artboards')) {
    throw new UnsupportedFeatureError('writing more than one artboard is unsupported', 'illustrator-artboards');
  }
};
