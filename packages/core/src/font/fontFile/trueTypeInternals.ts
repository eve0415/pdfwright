import type { TrueTypeCmap } from '../trueType/cmapTable.ts';
import type { TrueTypeFont } from './parseTrueTypeFont.ts';

/** What other parts of the library read from a font `parseTrueTypeFont` returned; the public handle does not expose it. */
export interface TrueTypeInternals {
  /** The font's tables by tag, as read: these are not copies, and nothing may change them. */
  readonly tables: ReadonlyMap<string, Uint8Array>;
  readonly cmap: TrueTypeCmap;
  /** `head` indexToLocFormat: true for Offset32 `loca` entries. */
  readonly longOffsets: boolean;
  /** `hhea` numberOfHMetrics. */
  readonly longMetrics: number;
}

const internals = new WeakMap<TrueTypeFont, TrueTypeInternals>();

export const registerTrueTypeInternals = (font: TrueTypeFont, parts: TrueTypeInternals): void => {
  internals.set(font, parts);
};

/** The internals of a font this library read, or undefined for any other value. */
export const trueTypeInternalsOf = (font: TrueTypeFont): TrueTypeInternals | undefined => internals.get(font);

/** Unicode's variation selectors VS1 to VS256 and the Mongolian free variation selectors FVS1 to FVS4, the selectors StandardizedVariants.txt pairs with base characters. */
export const isVariationSelector = (codePoint: number): boolean =>
  (codePoint >= 0xfe_00 && codePoint <= 0xfe_0f) ||
  (codePoint >= 0xe_01_00 && codePoint <= 0xe_01_ef) ||
  (codePoint >= 0x18_0b && codePoint <= 0x18_0d) ||
  codePoint === 0x18_0f;
