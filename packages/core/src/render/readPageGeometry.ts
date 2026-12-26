import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName } from '../document/loadedPage.ts';
import type { PageGeometry } from '../document/pageGeometry.ts';

import { requireInternals, requirePage } from '../document/documentInternals.ts';
import { readPlacementBoxes } from '../document/loadedPage.ts';
import { pageGeometry } from '../document/pageGeometry.ts';

/**
 * The geometry placing page `pageIndex` of `document` by `box` computes, reading only what it reads: the box and the boxes it defaults to (ISO 32000-1:2008, 7.7.3.3, Table 30), the MediaBox, Rotate and UserUnit, so a malformed box the placement does not use is never read.
 * Runs inside the operation of the caller, which pays for the reads.
 * Throws InvalidArgumentError for a document this library did not load or a page index out of range, ParseError for an unreadable box, Rotate or UserUnit, and what pageGeometry throws.
 */
export const readPageGeometry = (document: LoadedDocument, pageIndex: number, box: BoxName): PageGeometry => {
  const internals = requireInternals(document, 'renderPage');
  const [, entry] = requirePage(internals.pages, 'renderPage', pageIndex);
  return pageGeometry(readPlacementBoxes(box)(internals.objects, entry), box);
};
