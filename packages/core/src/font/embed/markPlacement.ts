import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';

import { markClass } from '../fontFile/markProperties.ts';

/** Position and nominal width of a mark in PDF glyph space (1000 units to the em). */
export interface MarkPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
}

const GAP_EM = 1 / 16;

type GlyphBox = ReturnType<TrueTypeGlyphBounds['bounds']>;
type PlaceMark = (mark: GlyphBox, markWidth: number, codePoint: number) => MarkPlacement;

/** Centres marks on the base ink, stacks Above and Below marks on their respective sides and fits kana voicing marks within the base's advance. */
export const markPlacer = (base: GlyphBox, baseWidth: number): PlaceMark => {
  const baseBox = base === 'empty' ? undefined : base;
  const baseCentre = baseBox === undefined ? baseWidth / 2 : 500 * (baseBox[0] + baseBox[2]);
  let bottom = baseBox?.[1];
  let top = baseBox?.[3];
  return (mark, markWidth, codePoint) => {
    // Unicode Standard Annex #44, 5.7.4: 8 is Kana Voicing, 220 is Below and 230 is Above.
    const kind = markClass(codePoint);
    if (kind === 8) {
      const right = mark === undefined || mark === 'empty' ? markWidth : 1000 * mark[2];
      const origin = markWidth === 0 ? baseWidth : 0;
      return { x: Math.min(origin, baseWidth - right), y: 0, width: markWidth };
    }
    const markBox = mark === 'empty' ? undefined : mark;
    const markCentre = markBox === undefined ? markWidth / 2 : 500 * (markBox[0] + markBox[2]);
    let y = 0;
    if (markBox !== undefined) {
      if (kind === 220) {
        y = bottom === undefined ? 0 : bottom - GAP_EM - markBox[3];
        bottom = y + markBox[1];
      } else if (kind === 230) {
        y = top === undefined ? 0 : top + GAP_EM - markBox[1];
        top = y + markBox[3];
      }
    }
    return { x: baseCentre - markCentre, y: 1000 * y, width: markWidth };
  };
};
