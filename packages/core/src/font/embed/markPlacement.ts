import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';

import { CLASS_220, CLASS_230 } from './combiningClasses.ts';

/** Position and nominal width of a mark in PDF glyph space (1000 units to the em). */
export interface MarkPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
}

const parseRanges = (data: string): ReadonlyArray<number> => data.split(/[;\n]/u).map(value => Number.parseInt(value, 16));
const below = parseRanges(CLASS_220);
const above = parseRanges(CLASS_230);

const inRanges = (codePoint: number, ranges: ReadonlyArray<number>): boolean => {
  let start = 0;
  let end = ranges.length / 2;
  while (start < end) {
    const middle = (start + end) >>> 1;
    const min = ranges[2 * middle] ?? 0;
    const max = ranges[2 * middle + 1] ?? 0;
    if (codePoint < min) {
      end = middle;
    } else if (codePoint > max) {
      start = middle + 1;
    } else {
      return true;
    }
  }
  return false;
};

const GAP_EM = 1 / 16;

/** Centres the mark on the base ink and clears it vertically for the Below and Above combining classes. */
export const placeMark = (
  base: ReturnType<TrueTypeGlyphBounds['bounds']>,
  mark: ReturnType<TrueTypeGlyphBounds['bounds']>,
  baseWidth: number,
  markWidth: number,
  codePoint: number,
): MarkPlacement => {
  const baseBox = base === 'empty' ? undefined : base;
  const markBox = mark === 'empty' ? undefined : mark;
  const baseCentre = baseBox === undefined ? baseWidth / 2 : 500 * (baseBox[0] + baseBox[2]);
  const markCentre = markBox === undefined ? markWidth / 2 : 500 * (markBox[0] + markBox[2]);
  let y = 0;
  if (baseBox !== undefined && markBox !== undefined) {
    // Unicode Standard Annex #44, 5.7.4: 220 is Below and 230 is Above.
    if (inRanges(codePoint, below)) {
      y = 1000 * (baseBox[1] - GAP_EM - markBox[3]);
    } else if (inRanges(codePoint, above)) {
      y = 1000 * (baseBox[3] + GAP_EM - markBox[1]);
    }
  }
  return { x: baseCentre - markCentre, y, width: markWidth };
};
