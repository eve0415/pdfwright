import { UnsupportedFeatureError } from '@pdfwright/core';

/**
 * What an `IllustratorUnsupportedFeatureError` reports in `illustratorReason`.
 *
 * - `illustrator-artboards` — The Illustrator artwork has more than one artboard and is to be written with its native origin at the artboard's upper-left corner or attached to an existing page.
 * - `illustrator-blend-mode` — An Illustrator group, path or raster has a blend mode whose native code is not confirmed.
 * - `illustrator-raster-gray` — A gray raster requires a supplied page.
 * - `illustrator-object-transparency` — Object transparency requires a supplied page.
 * - `illustrator-gradient` — A gradient fill requires one subpath, no stroke or overprint and a centered circle for a radial shape, and on a drawn page stops in process colors alone or in tints of one spot.
 * - `illustrator-layer-print` — An Illustrator layer that is shown but does not print is to be written with a drawn page, which cannot mark a layer as not printing.
 * - `illustrator-raster-process-swatch` — An Illustrator raster tints a process swatch that is not one process colorant at full tint.
 * - `illustrator-raster-spot-alternate` — A spot raster with an RGB alternate requires a supplied page.
 * - `illustrator-stroke-transform` — A stroke drawn under a matrix would be an ellipse whose edge moves by more than 0.01 pt between its axes, or would move its miter joins or dashes by as much, which an Illustrator stroke of one width and dash cannot draw.
 * - `native-appearance` — The Illustrator native art has an unsupported appearance.
 * - `native-filled-clip` — The Illustrator native clipping path also has a fill.
 * - `native-guide` — The Illustrator native object is a guide.
 * - `native-hidden-object` — The Illustrator native object is hidden.
 * - `native-object-transparency` — The Illustrator native object has unsupported transparency.
 * - `native-plugin-art` — The Illustrator native object is plugin art.
 * - `native-point-path` — The Illustrator native path has no segments.
 * - `native-raster-color` — The Illustrator native raster has unsupported color.
 * - `native-raster-format` — The Illustrator native raster format cannot be sized, for example because it does not use eight bits per component.
 * - `native-raster-overprint` — The Illustrator native raster overprints.
 * - `native-raster-transform` — The Illustrator native raster has a placement without area.
 * - `native-text` — The Illustrator native object is text.
 * - `native-unpainted-path` — The Illustrator native path has neither fill nor stroke.
 * - `zstandard-decoder` — Illustrator native data is compressed with Zstandard and the caller supplied no decoder.
 */
export type IllustratorUnsupportedFeatureReason =
  | 'illustrator-artboards'
  | 'illustrator-blend-mode'
  | 'illustrator-raster-gray'
  | 'illustrator-object-transparency'
  | 'illustrator-gradient'
  | 'illustrator-layer-print'
  | 'illustrator-raster-process-swatch'
  | 'illustrator-raster-spot-alternate'
  | 'illustrator-stroke-transform'
  | 'native-appearance'
  | 'native-filled-clip'
  | 'native-guide'
  | 'native-hidden-object'
  | 'native-object-transparency'
  | 'native-plugin-art'
  | 'native-point-path'
  | 'native-raster-color'
  | 'native-raster-format'
  | 'native-raster-overprint'
  | 'native-raster-transform'
  | 'native-text'
  | 'native-unpainted-path'
  | 'zstandard-decoder';

/** Illustrator artwork or native data uses something the requested operation cannot process. `illustratorReason` names the cause, and `reason`, which holds only the reasons of `@pdfwright/core`, is undefined. */
export class IllustratorUnsupportedFeatureError extends UnsupportedFeatureError {
  readonly illustratorReason: IllustratorUnsupportedFeatureReason;

  constructor(message: string, illustratorReason: IllustratorUnsupportedFeatureReason) {
    super(message);
    this.name = 'IllustratorUnsupportedFeatureError';
    this.illustratorReason = illustratorReason;
  }
}
