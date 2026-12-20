import type { Coordinate } from './illustratorDocument.ts';
import type { Length } from '@pdfwright/core';

import { compare, negate, pt, subtract } from '@pdfwright/core';

/** The most artboards a document may have, which the writer writes and the reader accepts. */
export const ARTBOARD_LIMIT = 1000;

// A page is its artboard's size when each side differs by at most half of 0.01 point, the limit included, so a page size written with two fractional digits still matches; the difference is exact.
const PAGE_SIZE_TOLERANCE = pt(0.005);

/** Whether a side of a page's TrimBox is that of its artboard, as the reader matches the pages of several artboards. */
export const matchesArtboard = (page: Length, artboard: Coordinate): boolean => {
  const difference = subtract(page, typeof artboard === 'number' ? pt(artboard) : artboard);
  return compare(difference, PAGE_SIZE_TOLERANCE) <= 0 && compare(negate(difference), PAGE_SIZE_TOLERANCE) <= 0;
};
