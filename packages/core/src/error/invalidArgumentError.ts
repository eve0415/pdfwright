import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why an argument was refused, for the refusals callers are expected to handle by reason.
 * The fixture builders of `@pdfwright/core/testing` refuse with the rest: `not-latin1` for text with a character above U+00FF, `classic-object-streams` for object streams in a section with a classic cross-reference table, `cross-reference-entry` for an object number, generation or object-stream member index no cross-reference entry can hold, `free-entry` for a free entry that cannot be listed, `xref-stream-number` for a cross-reference stream number on a classic section or one that no cross-reference entry can hold or that its section already uses, and `classic-xref-stream-encoding` for a cross-reference stream encoding on a classic section.
 */
export type InvalidArgumentReason =
  | 'metadata-history'
  | 'signed-document'
  | 'color-conversion'
  | 'object-number-limit'
  | 'not-latin1'
  | 'classic-object-streams'
  | 'cross-reference-entry'
  | 'free-entry'
  | 'xref-stream-number'
  | 'classic-xref-stream-encoding';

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
