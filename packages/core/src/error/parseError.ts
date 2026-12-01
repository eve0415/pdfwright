import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why input could not be parsed or the PostScript code of a type 4 (PostScript calculator) function could not be read or run, for the refusals callers are expected to handle by reason.
 * Five `calculator-*` reasons are the error kinds of ISO 32000-1:2008, 7.10.5.2 and the PostScript Language Reference, third edition: `syntax` for code outside the type 4 language, `stack-underflow` for an operator without enough operands, `type` for an operand or output that is not of the type needed, `range` for an operand outside the operator's range, and `undefined-result` for a result that is not a finite number.
 * `calculator-dimension` is the error 7.10.5.1 defines for a number of outputs that differs from Range.
 * A stack of more than 100 values, the overflow 7.10.5.2 also names, throws ResourceLimitError instead, as the calculator's other limits do.
 * The `font-*` reasons are a font file's: `font-truncated` for a structure or table that runs past the end of the file, `font-invalid` for any other malformed structure or value, and `font-missing-` followed by a table tag for a required table the font lacks.
 * `stream-filter` is a stream's malformed filter chain (ISO 32000-1:2008, 7.3.8.2, Table 5): a Filter item that is not a name, a DecodeParms item that is not a dictionary or null, a Crypt filter after the first, or a malformed byte-decoder parameter, including a parameter of the wrong type or a predictor dimension outside its allowed range.
 * `stream-resolution-depth` is a private-data stream whose entries require more than 32 nested object parses or object-stream decodes.
 * The `illustrator-*` reasons distinguish invalid private-data block numbering, mixed key spellings, two keys referencing one stream, and an entry whose value is not a stream.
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
  | 'calculator-dimension'
  | 'font-truncated'
  | 'font-invalid'
  | 'font-missing-cmap'
  | 'font-missing-glyf'
  | 'font-missing-head'
  | 'font-missing-hhea'
  | 'font-missing-hmtx'
  | 'font-missing-loca'
  | 'font-missing-maxp'
  | 'stream-filter'
  | 'stream-resolution-depth'
  | 'illustrator-block-numbering'
  | 'illustrator-block-spelling'
  | 'illustrator-block-reference'
  | 'illustrator-stream-type';

/** PDF, image, font or compressed data could not be parsed at the reported offset. */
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
