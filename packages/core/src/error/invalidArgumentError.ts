import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why an argument was refused, for the refusals callers are expected to handle by reason.
 * `not-a-stream` is a stream read whose reference resolves to a different kind of object or is absent.
 * `invalid-stream-data` is stream data whose spans or byte length are invalid.
 * `stream-options` is a decoded stream read with invalid options.
 * `invalid-form-matrix` is a placed form's non-finite or singular matrix.
 */
export type InvalidArgumentReason =
  | 'metadata-history'
  | 'signed-document'
  | 'color-conversion'
  | 'invalid-save-options'
  | 'invalid-form-matrix'
  | 'invalid-object-stream-mode'
  | 'object-streams-incremental'
  | 'object-number-limit'
  | 'invalid-object-number'
  | 'object-number-in-use'
  | 'duplicate-object-number'
  | 'not-a-stream'
  | 'invalid-stream-data'
  | 'stream-options';

/** A caller supplied an argument or save mode this operation does not accept. */
export class InvalidArgumentError extends PdfwrightError {
  override readonly code = 'invalid-argument' as const;
  readonly reason: InvalidArgumentReason | undefined;

  constructor(message: string, reason?: InvalidArgumentReason) {
    super(message, 'invalid-argument');
    this.name = 'InvalidArgumentError';
    this.reason = reason;
  }
}
