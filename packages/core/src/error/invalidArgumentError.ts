import { PdfwrightError } from './pdfwrightError.ts';

/** Why an argument was refused, for the refusals callers are expected to handle by reason. */
export type InvalidArgumentReason =
  | 'metadata-history'
  | 'signed-document'
  | 'color-conversion'
  | 'object-number-limit'
  | 'invalid-object-number'
  | 'object-number-in-use'
  | 'duplicate-object-number'
  | 'not-a-stream'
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
