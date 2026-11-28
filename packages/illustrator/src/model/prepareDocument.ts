import type { DocumentColors } from '../native/writeHeader.ts';
import type { IllustratorDocument } from './illustratorDocument.ts';

import { documentColors } from '../native/writeHeader.ts';

import { validateDocument } from './validateDocument.ts';

export interface PreparedDocument {
  readonly colors: DocumentColors;
}

export const prepareDocument = (document: IllustratorDocument): PreparedDocument => {
  validateDocument(document);
  return { colors: documentColors(document) };
};
