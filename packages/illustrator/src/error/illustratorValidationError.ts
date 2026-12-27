import { ValidationError } from '@pdfwright/core';

/**
 * What an `IllustratorValidationError` reports in `illustratorReason`.
 *
 * - `illustrator-spot-identity` — Illustrator spot colorants with the same name bytes have conflicting definitions.
 * - `illustrator-model` — The Illustrator artwork model or an Illustrator write option is invalid.
 * - `illustrator-page-count` — The number of PDF pages differs from the number of Illustrator artboards.
 * - `illustrator-page-size` — A PDF page's size differs from the size of its Illustrator artboard.
 * - `illustrator-page-nesting` — Artwork that a drawn page paints nests deeper than the page's graphics state levels allow.
 */
export type IllustratorValidationReason =
  | 'illustrator-spot-identity'
  | 'illustrator-model'
  | 'illustrator-page-count'
  | 'illustrator-page-size'
  | 'illustrator-page-nesting';

/** Illustrator artwork, a write option or a supplied page violates a requirement of the requested operation. `illustratorReason` names the cause, and `reason`, which holds only the reasons of `@pdfwright/core`, is undefined. */
export class IllustratorValidationError extends ValidationError {
  readonly illustratorReason: IllustratorValidationReason;

  constructor(message: string, illustratorReason: IllustratorValidationReason) {
    super(message);
    this.name = 'IllustratorValidationError';
    this.illustratorReason = illustratorReason;
  }
}
