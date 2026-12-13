import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName } from '../document/loadedPage.ts';
import type { PagePlacement } from '../document/pageGeometry.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { readPlacementBoxes } from '../document/loadedPage.ts';
import { pageGeometry } from '../document/pageGeometry.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { shownValue } from '../error/shownValue.ts';

/**
 * The geometry placing page `pageIndex` of `document` by `box` computes, reading only what it reads: the box and the boxes it defaults to (ISO 32000-1:2008, 7.7.3.3, Table 30), the MediaBox, Rotate and UserUnit, so a malformed box the placement does not use is never read.
 * Runs inside the operation of the caller, which pays for the reads.
 * Throws InvalidArgumentError for a document this library did not load or a page index out of range, ParseError for an unreadable box, Rotate or UserUnit, and what pageGeometry throws.
 */
export const readPageGeometry = (document: LoadedDocument, pageIndex: number, box: BoxName): PagePlacement => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new InvalidArgumentError('the document was not read by loadDocument');
  }
  // A value that is not an integer is checked before it indexes the pages, which would convert it to a key.
  const entry = Number.isSafeInteger(pageIndex) ? internals.pages[pageIndex] : undefined;
  if (entry === undefined) {
    throw new InvalidArgumentError(`page index ${shownValue(pageIndex)} is outside 0 to ${String(internals.pages.length - 1)}`);
  }
  return pageGeometry(readPlacementBoxes(box)(internals.objects, entry), box);
};
