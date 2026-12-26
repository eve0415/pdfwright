import { rangeTable } from '../../unicode/rangeTable.ts';

import { TRANSFORMED_VERTICAL_ORIENTATION } from './verticalOrientation.ts';

const inRange = rangeTable(TRANSFORMED_VERTICAL_ORIENTATION, () => true);

/**
 * Whether a code point's Unicode Vertical_Orientation is Tu or Tr (UAX #50: "Transformed typographically"), so that a font sets it in vertical text with a vertical alternate glyph.
 * Chromium's subsets drop the substitution tables, so their cmap does not list such alternates.
 */
export const hasVerticalAlternate = (codePoint: number): boolean => inRange(codePoint) === true;
