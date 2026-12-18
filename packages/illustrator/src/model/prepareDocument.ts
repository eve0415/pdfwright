import type { Bounds } from '../geometry/bounds.ts';
import type { DocumentColors } from '../native/writeHeader.ts';
import type { IllustratorDocument } from './illustratorDocument.ts';
import type { AdmittedFeature } from './unwrittenFeatures.ts';

import { artBounds } from '../geometry/bounds.ts';
import { documentColors } from '../native/writeHeader.ts';

import { refuseUnwrittenFeatures } from './unwrittenFeatures.ts';
import { validateDocument } from './validateDocument.ts';

export interface PreparedDocument {
  readonly bounds: Bounds;
  readonly colors: DocumentColors;
  /** The refused values this document was prepared to admit. */
  readonly admitted: ReadonlyArray<AdmittedFeature>;
}

/** Validates the document with the page's reals written with `fractionDigits` fractional digits, refuses every value the writer does not write except the `admitted` ones, and computes what both outputs share. */
export const prepareDocument = (document: IllustratorDocument, fractionDigits?: number, admitted: ReadonlyArray<AdmittedFeature> = []): PreparedDocument => {
  validateDocument(document, fractionDigits);
  refuseUnwrittenFeatures(document, admitted);
  return { bounds: artBounds(document), colors: documentColors(document), admitted };
};
