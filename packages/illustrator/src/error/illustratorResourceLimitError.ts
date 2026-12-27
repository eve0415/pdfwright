import { ResourceLimitError } from '@pdfwright/core';

/**
 * What an `IllustratorResourceLimitError` reports in `illustratorReason`.
 *
 * - `max-item-points` — Points of the paths, clips and raster corners that `convertPageToItems` of `@pdfwright/illustrator` puts in its result across placements, or of the glyph paths `outlineText` puts in its label, bounded by maxItemPoints.
 * - `max-native-bytes` — Decompressed Illustrator native data and the private-data blocks that wrap it, bounded by maxNativeBytes.
 * - `max-raster-bytes` — Bytes of 8-bit raster planes that `convertPageToItems` of `@pdfwright/illustrator` allocates in one call, bounded by maxRasterBytes.
 * - `max-tint-evaluation-bytes` — Bytes the tint transform evaluations of the Separation images, and the function evaluations of the shadings, that `convertPageToItems` of `@pdfwright/illustrator` converts count in one call, with the decoded data of the function streams the call holds for them, bounded by maxTintEvaluationBytes.
 * - `native-artboard-count` — Artboards in Illustrator native data.
 * - `native-group-depth` — Levels of Illustrator native groups and clipping groups.
 * - `native-line-length` — Bytes of one line of Illustrator native data.
 */
export type IllustratorResourceLimitReason =
  | 'max-item-points'
  | 'max-native-bytes'
  | 'max-raster-bytes'
  | 'max-tint-evaluation-bytes'
  | 'native-artboard-count'
  | 'native-group-depth'
  | 'native-line-length';

/** Reading or converting Illustrator artwork exceeded a limit of this package. `illustratorReason` names the limit, and `reason` is `dependent-package`. */
export class IllustratorResourceLimitError extends ResourceLimitError {
  readonly illustratorReason: IllustratorResourceLimitReason;

  constructor(illustratorReason: IllustratorResourceLimitReason, message: string, offset?: number, options?: ErrorOptions) {
    super('dependent-package', message, offset, options);
    this.name = 'IllustratorResourceLimitError';
    this.illustratorReason = illustratorReason;
  }
}
