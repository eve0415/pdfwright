import { TRANSFORMED_VERTICAL_ORIENTATION } from './verticalOrientation.ts';

const RANGES: ReadonlyArray<readonly [number, number, 'Tu' | 'Tr']> = TRANSFORMED_VERTICAL_ORIENTATION.split('\n').map(line => {
  const [first = '', last = '', value = ''] = line.split(';');
  return [Number.parseInt(first, 16), Number.parseInt(last, 16), value === 'Tr' ? 'Tr' : 'Tu'] as const;
});

/**
 * Whether a code point's Unicode Vertical_Orientation is Tu or Tr (UAX #50: "Transformed typographically"), so that a font sets it in vertical text with a vertical alternate glyph.
 * Chromium's subsets drop the substitution tables, so their cmap does not list such alternates.
 */
export const hasVerticalAlternate = (codePoint: number): boolean => transformedOrientation(codePoint) !== undefined;

/** A code point's Unicode Vertical_Orientation when it is Tu or Tr (UAX #50), else undefined. */
export const transformedOrientation = (codePoint: number): 'Tu' | 'Tr' | undefined =>
  RANGES.find(([first, last]) => codePoint >= first && codePoint <= last)?.[2];
