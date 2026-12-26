import type { CffLayout } from '../cff/cffTable.ts';
import type { CffGlyphWalks } from '../cff/charstring.ts';
import type { TrueTypeCmap } from '../trueType/cmapTable.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';
import type { VerticalAlternates } from './verticalAlternates.ts';

interface CommonInternals {
  /** The font's tables by tag, as read: these are not copies, and nothing may change them. */
  readonly tables: ReadonlyMap<string, Uint8Array>;
  readonly cmap: TrueTypeCmap;
  /** `hhea` numberOfHMetrics. */
  readonly longMetrics: number;
  /** The `GSUB` `vert` substitutions, read on first use, which the handle's `verticalAlternate` also reads. */
  readonly verticalAlternates: VerticalAlternates;
  /** A glyph's box in ems, which `show`, `inkBounds` and `textGlyphs` all place marks by. */
  readonly placementBounds: TrueTypeGlyphBounds['bounds'];
}

/** The internals of a font with TrueType outlines, whose `loca` and `glyf` tables `parseOpenTypeFont` has checked. */
export interface TrueTypeOutlineInternals extends CommonInternals {
  readonly outlines: 'truetype';
  /** `head` indexToLocFormat: true for Offset32 `loca` entries. */
  readonly longOffsets: boolean;
}

/** The internals of a font with CFF outlines, whose `CFF ` table `parseOpenTypeFont` has checked. */
export interface CffOutlineInternals extends CommonInternals {
  readonly outlines: 'cff';
  /** Where the structures of the `CFF ` table are, as the check at load found them. */
  readonly cff: CffLayout;
  /** The on-demand charstring walks shared by all uses of this parsed face. */
  readonly cffWalks: CffGlyphWalks;
}

/** What other parts of the library read from a font `parseOpenTypeFont` returned; the public handle does not expose it. */
export type OpenTypeInternals = TrueTypeOutlineInternals | CffOutlineInternals;

const internals = new WeakMap<OpenTypeFont, OpenTypeInternals>();

export const registerOpenTypeInternals = (font: OpenTypeFont, parts: OpenTypeInternals): void => {
  internals.set(font, parts);
};

/** The internals of a font this library read, or undefined for any other value. */
export const openTypeInternalsOf = (font: OpenTypeFont): OpenTypeInternals | undefined => internals.get(font);

/** Unicode's variation selectors VS1 to VS256 and the Mongolian free variation selectors FVS1 to FVS4, the selectors StandardizedVariants.txt pairs with base characters. */
export const isVariationSelector = (codePoint: number): boolean =>
  (codePoint >= 0xfe_00 && codePoint <= 0xfe_0f) ||
  (codePoint >= 0xe_01_00 && codePoint <= 0xe_01_ef) ||
  (codePoint >= 0x18_0b && codePoint <= 0x18_0d) ||
  codePoint === 0x18_0f;
