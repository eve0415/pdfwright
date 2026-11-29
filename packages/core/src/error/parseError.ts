import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why an image file could not be parsed or a type 4 (PostScript calculator) function could not run, for the refusals callers are expected to handle by reason.
 * The `calculator-*` reasons are the error kinds of ISO 32000-1:2008, 7.10.5.2 and the PostScript Language Reference, third edition: `syntax` for code outside the type 4 language, `stack-underflow` for an operator without enough operands, `type` for an operand or output that is not of the type needed, `range` for an operand outside the operator's range, `undefined-result` for a result that is not a finite number, and `dimension` for a number of inputs or outputs that differs from the function's Domain or Range.
 */
export type ParseReason =
  | 'image-truncated'
  | 'image-invalid'
  | 'image-crc-mismatch'
  | 'image-checksum-mismatch'
  | 'calculator-syntax'
  | 'calculator-stack-underflow'
  | 'calculator-type'
  | 'calculator-range'
  | 'calculator-undefined-result'
  | 'calculator-dimension';

/** PDF, image or compressed data could not be parsed at the reported offset. */
export class ParseError extends PdfwrightError {
  override readonly code = 'parse' as const;
  readonly offset: number;
  readonly reason: ParseReason | undefined;

  constructor(message: string, offset: number, reason?: ParseReason) {
    super(message, 'parse');
    this.name = 'ParseError';
    this.offset = offset;
    this.reason = reason;
  }
}
