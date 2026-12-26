import type { Bounds } from '../geometry/bounds.ts';
import type { DocumentColors } from '../native/writeHeader.ts';
import type { GradientDefinitions } from './gradientDefinitions.ts';
import type { IllustratorDocument } from './illustratorDocument.ts';

import { artBounds } from '../geometry/bounds.ts';
import { documentColors } from '../native/writeHeader.ts';

import { gradientDefinitions } from './gradientDefinitions.ts';
import { validateDocument } from './validateDocument.ts';

export interface PreparedDocument {
  readonly bounds: Bounds;
  readonly colors: DocumentColors;
  readonly gradients: GradientDefinitions;
}

/** Validates the document with the page's reals written with `fractionDigits` fractional digits and computes what both outputs share. */
export const prepareDocument = (document: IllustratorDocument, fractionDigits?: number): PreparedDocument => {
  validateDocument(document, fractionDigits);
  // Naming the gradients refuses a name given two definitions, so it comes before anything is computed from the document.
  const gradients = gradientDefinitions(document);
  return { bounds: artBounds(document), colors: documentColors(document), gradients };
};
