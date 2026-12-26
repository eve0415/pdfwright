import { rangeTable } from '../../unicode/rangeTable.ts';

import { FULL_WIDTH_OR_WIDE } from './eastAsianWidth.ts';

const inRange = rangeTable(FULL_WIDTH_OR_WIDE, () => true);

/** Whether a code point's Unicode East_Asian_Width is F (fullwidth) or W (wide) (UAX #11), which CJK fonts draw one em wide. */
export const isFullWidthOrWide = (codePoint: number): boolean => inRange(codePoint) === true;
