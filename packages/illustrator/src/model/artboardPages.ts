import type { Coordinate } from './illustratorDocument.ts';
import type { Length, LoadedPage } from '@pdfwright/core';

import { compare, multiply, negate, pt, subtract } from '@pdfwright/core';

import { coordinateLength } from '../geometry/coordinateNumber.ts';

/** The most artboards a document may have, which the writer writes and the reader accepts. */
export const ARTBOARD_LIMIT = 1000;

// A page is its artboard's size when each side differs by at most half of 0.01 point, the limit included, so a page size written with two fractional digits still matches; the difference is exact.
const PAGE_SIZE_TOLERANCE = pt(0.005);

/** Whether a side of a page's TrimBox is that of its artboard, as the reader matches the pages of several artboards. */
export const matchesArtboard = (page: Length, artboard: Coordinate): boolean => {
  const difference = subtract(page, coordinateLength(artboard));
  return compare(difference, PAGE_SIZE_TOLERANCE) <= 0 && compare(negate(difference), PAGE_SIZE_TOLERANCE) <= 0;
};

/** The exact width and height of a page's TrimBox, reduced to its MediaBox and scaled by its UserUnit, reading only those boxes and the CropBox the TrimBox defaults to. */
export const pageTrimSize = (page: LoadedPage): readonly [width: Length, height: Length] => {
  // ISO 32000-1:2008, 14.11.2: the TrimBox, which defaults to the CropBox, bounds the finished page, reduced to its intersection with the MediaBox; 7.7.3.3, Table 30: UserUnit scales its default units.
  // Each edge is the exact decimal the number was read as, so the sides are exact however far the page lies from the origin.
  const [left, bottom, right, top] = page.box('TrimBox').rect.map(edge => pt(edge));
  const [mediaLeft, mediaBottom, mediaRight, mediaTop] = page.box('MediaBox').rect.map(edge => pt(edge));
  const userUnit = page.userUnit();
  const side = (low: Length, high: Length, mediaLow: Length, mediaHigh: Length): Length => {
    const length = subtract(compare(high, mediaHigh) < 0 ? high : mediaHigh, compare(low, mediaLow) > 0 ? low : mediaLow);
    return multiply(compare(length, pt(0)) > 0 ? length : pt(0), userUnit);
  };
  return [
    side(left ?? pt(0), right ?? pt(0), mediaLeft ?? pt(0), mediaRight ?? pt(0)),
    side(bottom ?? pt(0), top ?? pt(0), mediaBottom ?? pt(0), mediaTop ?? pt(0)),
  ] as const;
};
