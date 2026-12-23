import { PdfwrightError } from './pdfwrightError.ts';

/**
 * `UnsupportedFeatureError.reason` describes an input feature the requested operation cannot process. JPEG reasons follow ITU-T T.81:1992, Annex B. Illustrator native content that would otherwise be skipped is refused when the caller requests it.
 *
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
 * - `illustrator-artboards` — The Illustrator artwork has more than one artboard and is to be written in the form of compatibility 17 or with its native origin at the artboard's upper-left corner.
 * - `illustrator-blend-mode` — An Illustrator group, path or raster has a blend mode whose native code is not confirmed.
 * - `illustrator-raster-gray` — A gray raster requires a supplied page.
 * - `illustrator-object-transparency` — Object transparency requires a supplied page.
 * - `illustrator-gradient` — A gradient requires a supplied page, one subpath, no stroke or overprint and a centred circle for a radial fill.
 * - `illustrator-layer-print` — An Illustrator layer that is shown but does not print is to be written with a drawn page, which cannot mark a layer as not printing.
 * - `illustrator-raster-process-swatch` — An Illustrator raster tints a process swatch that is not one process colorant at full tint.
 * - `illustrator-raster-spot-alternate` — A spot raster with an RGB alternate requires a supplied page.
 * - `illustrator-stroke-transform` — A stroke drawn under a matrix would be an ellipse whose edge moves by more than 0.01 pt between its axes, or would move its miter joins or dashes by as much, which an Illustrator stroke of one width and dash cannot draw.
 * - `jpeg-12-bit` — The JPEG uses 12-bit samples.
 * - `jpeg-arithmetic` — The JPEG uses arithmetic coding.
 * - `jpeg-color-transform` — An Adobe APP14 transform flag is above 2, or is 2 on an image with fewer than four components.
 * - `jpeg-components` — The JPEG frame has a component count other than 1, 3 or 4 (B.2.2).
 * - `jpeg-lossless` — The JPEG uses a lossless process.
 * - `jpeg-process` — The JPEG uses another unsupported process.
 * - `jpx-color-space` — A JPEG 2000 image has no classifiable RGB colour space.
 * - `luminosity-compressed-rgb-image` — An RGB image in a luminosity mask uses unsupported compression.
 * - `native-appearance` — The Illustrator native art has an unsupported appearance.
 * - `native-filled-clip` — The Illustrator native clipping path also has a fill.
 * - `native-guide` — The Illustrator native object is a guide.
 * - `native-hidden-object` — The Illustrator native object is hidden.
 * - `native-object-transparency` — The Illustrator native object has unsupported transparency.
 * - `native-plugin-art` — The Illustrator native object is plugin art.
 * - `native-point-path` — The Illustrator native path has no segments.
 * - `native-raster-colour` — The Illustrator native raster has unsupported colour.
 * - `native-raster-format` — The Illustrator native raster format cannot be sized, for example because it does not use eight bits per component.
 * - `native-raster-overprint` — The Illustrator native raster overprints.
 * - `native-raster-transform` — The Illustrator native raster has a placement without area.
 * - `native-text` — The Illustrator native object is text.
 * - `native-unpainted-path` — The Illustrator native path has neither fill nor stroke.
 * - `nchannel-process` — An NChannel Process uses an RGB colour space.
 * - `optional-content` — Placement refuses to copy page artwork or resources with optional content.
 * - `optional-content-conflict` — An unreadable or conflicting source or target layer configuration prevents placement from preserving optional content.
 * - `png-critical-chunk` — The PNG has an unknown critical chunk (PNG Third Edition, 5.4).
 * - `produced-stream` — The stream's data is generated when the document is saved.
 * - `shared-carrier` — A shared pattern, annotation appearance, Type 3 glyph or form that cannot take a copy needs different colour conversions at different uses.
 * - `stream-filter` — The stream uses a filter pdfwright does not decode (ISO 32000-1:2008, 7.4.1, Table 6).
 * - `vertical-text-form` — Vertical text shows a Tu or Tr character with no vertical alternate in a font without a `vert` feature.
 * - `vertical-text-mark` — Vertical text shows a combining mark attached to a base and not composed with it, which mark placement positions only for horizontal text.
 * - `zstandard-decoder` — Illustrator native data is compressed with Zstandard and the caller supplied no decoder.
 */
export type UnsupportedFeatureReason =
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
  | 'illustrator-artboards'
  | 'illustrator-blend-mode'
  | 'illustrator-raster-gray'
  | 'illustrator-object-transparency'
  | 'illustrator-gradient'
  | 'illustrator-layer-print'
  | 'illustrator-raster-process-swatch'
  | 'illustrator-raster-spot-alternate'
  | 'illustrator-stroke-transform'
  | 'jpeg-12-bit'
  | 'jpeg-arithmetic'
  | 'jpeg-color-transform'
  | 'jpeg-components'
  | 'jpeg-lossless'
  | 'jpeg-process'
  | 'jpx-color-space'
  | 'luminosity-compressed-rgb-image'
  | 'native-appearance'
  | 'native-filled-clip'
  | 'native-guide'
  | 'native-hidden-object'
  | 'native-object-transparency'
  | 'native-plugin-art'
  | 'native-point-path'
  | 'native-raster-colour'
  | 'native-raster-format'
  | 'native-raster-overprint'
  | 'native-raster-transform'
  | 'native-text'
  | 'native-unpainted-path'
  | 'nchannel-process'
  | 'optional-content'
  | 'optional-content-conflict'
  | 'png-critical-chunk'
  | 'produced-stream'
  | 'shared-carrier'
  | 'stream-filter'
  | 'vertical-text-form'
  | 'vertical-text-mark'
  | 'zstandard-decoder';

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
