import { PdfwrightError } from './pdfwrightError.ts';

/**
 * `UnsupportedFeatureError.reason` describes an input feature the requested operation cannot process. JPEG reasons follow ITU-T T.81:1992, Annex B.
 *
 * - `alpha-mask-form` — Colour conversion cannot process a form that an alpha mask in an RGB blending space draws.
 * - `compressed-rgb-image` — Colour conversion cannot process the image's compression or filter chain.
 * - `crypt-filter` — A Crypt filter other than Identity requires decryption (ISO 32000-1:2008, 7.4.10).
 * - `device-n-components` — A DeviceN space has more than four colourants.
 * - `device-n-stitching` — Colour conversion cannot process a DeviceN stitching function.
 * - `external-stream` — The stream's data is in an external file (ISO 32000-1:2008, 7.3.8.2, Table 5, F).
 * - `font-cff-font-matrix` — A CFF font's FontMatrix scales its outlines otherwise than its `head` unitsPerEm, which its widths use, or translates them, which readers combine differently.
 * - `font-cff-seac` — A glyph of a name-keyed CFF font ends with the deprecated seac form of endchar, which composes glyphs named by StandardEncoding codes, or calls a subroutine by a number it computes, so that it cannot be shown free of that form.
 * - `font-cff-synthetic` — A CFF font is a synthetic font built on another font (SyntheticBase).
 * - `font-cff2` — The font has CFF2 outlines.
 * - `font-cmap` — The font has no supported Unicode cmap subtable.
 * - `font-collection` — A WOFF 1.0 file's flavor is a font collection.
 * - `font-flavor` — A WOFF flavor is not a supported sfnt version.
 * - `font-glyph-bounds` — A glyph's ink box cannot be computed: its CFF charstring uses the random operator, so its outline is not determined.
 * - `font-glyph-outline` — A glyph's outline cannot be read: its CFF charstring uses the random operator, whose value Adobe Technical Note #5177 leaves to the implementation.
 * - `font-no-subsetting` — A font with CFF outlines whose fsType forbids subsetting cannot be embedded, since its program is always a subset.
 * - `font-no-vertical-metrics` — A font embedded for vertical writing has no `vhea` and `vmtx`.
 * - `font-woff2` — The font uses WOFF2 compression.
 * - `icc-mpet` — The ICC profile uses multi-process element tags.
 * - `icc-version-5` — The ICC profile uses version 5.
 * - `jpeg-12-bit` — The JPEG uses 12-bit samples.
 * - `jpeg-arithmetic` — The JPEG uses arithmetic coding.
 * - `jpeg-color-transform` — An Adobe APP14 transform flag is above 2, or is 2 on an image with fewer than four components.
 * - `jpeg-components` — The JPEG frame has a component count other than 1, 3 or 4 (B.2.2).
 * - `jpeg-lossless` — The JPEG uses a lossless process.
 * - `jpeg-process` — The JPEG uses another unsupported process.
 * - `jpx-color-space` — A JPEG 2000 image without a ColorSpace names none that can be classified as RGB, gray or CMYK.
 * - `luminosity-compressed-rgb-image` — An RGB image in a luminosity mask uses unsupported compression.
 * - `nchannel-process` — An NChannel Process uses an RGB colour space.
 * - `optional-content` — Placement refuses to copy page artwork or resources with optional content.
 * - `optional-content-conflict` — An unreadable or conflicting source or target layer configuration prevents placement from preserving optional content.
 * - `png-critical-chunk` — The PNG has an unknown critical chunk (PNG Third Edition, 5.4).
 * - `produced-stream` — The stream's data is generated when the document is saved.
 * - `shared-carrier` — A shared pattern, annotation appearance, Type 3 glyph, soft mask or form that cannot take a copy needs different colour conversions at different uses.
 * - `stream-filter` — The stream uses a filter pdfwright does not decode (ISO 32000-1:2008, 7.4.1, Table 6).
 * - `vertical-text-form` — Vertical text shows a Tu or Tr character with no vertical alternate in a font without a `vert` feature.
 * - `vertical-text-mark` — Vertical text shows a combining mark attached to a base and not composed with it, which mark placement positions only for horizontal text.
 */
export type UnsupportedFeatureReason =
  | 'alpha-mask-form'
  | 'compressed-rgb-image'
  | 'crypt-filter'
  | 'device-n-components'
  | 'device-n-stitching'
  | 'external-stream'
  | 'font-cff-font-matrix'
  | 'font-cff-seac'
  | 'font-cff-synthetic'
  | 'font-cff2'
  | 'font-cmap'
  | 'font-collection'
  | 'font-flavor'
  | 'font-glyph-bounds'
  | 'font-glyph-outline'
  | 'font-no-subsetting'
  | 'font-no-vertical-metrics'
  | 'font-woff2'
  | 'icc-mpet'
  | 'icc-version-5'
  | 'jpeg-12-bit'
  | 'jpeg-arithmetic'
  | 'jpeg-color-transform'
  | 'jpeg-components'
  | 'jpeg-lossless'
  | 'jpeg-process'
  | 'jpx-color-space'
  | 'luminosity-compressed-rgb-image'
  | 'nchannel-process'
  | 'optional-content'
  | 'optional-content-conflict'
  | 'png-critical-chunk'
  | 'produced-stream'
  | 'shared-carrier'
  | 'stream-filter'
  | 'vertical-text-form'
  | 'vertical-text-mark';

/** An input uses a feature the requested operation cannot process. */
export class UnsupportedFeatureError extends PdfwrightError {
  override readonly code = 'unsupported-feature' as const;
  readonly reason: UnsupportedFeatureReason | undefined;

  constructor(message: string, reason?: UnsupportedFeatureReason) {
    super(message, 'unsupported-feature');
    this.name = 'UnsupportedFeatureError';
    this.reason = reason;
  }
}

/** Vertical text shows a character that `show` cannot set upright with the font's vertical forms; reason `vertical-text-form` or `vertical-text-mark`. */
export class VerticalTextError extends UnsupportedFeatureError {
  /** The character's code point. */
  readonly codePoint: number;
  /** Its UTF-16 offset in the string shown. */
  readonly index: number;

  constructor(message: string, reason: 'vertical-text-form' | 'vertical-text-mark', codePoint: number, index: number) {
    super(message, reason);
    this.name = 'VerticalTextError';
    this.codePoint = codePoint;
    this.index = index;
  }
}
