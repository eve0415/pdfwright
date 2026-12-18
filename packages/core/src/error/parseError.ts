import { PdfwrightError } from './pdfwrightError.ts';

/**
 * `ParseError.reason` reports typed refusals while reading input or running a type 4 function. Calculator reasons follow ISO 32000-1:2008, 7.10.5.1–7.10.5.2 and the PostScript Language Reference, third edition. The calculator stack limit throws `ResourceLimitError`.
 *
 * - `image-truncated` — An image ends before the decoder has all of its data.
 * - `image-invalid` — An image structure, value or chunk order is malformed.
 * - `image-crc-mismatch` — A PNG chunk CRC does not match its data.
 * - `image-checksum-mismatch` — A PNG zlib Adler-32 check value does not match its data.
 * - `calculator-syntax` — The source contains code outside the type 4 calculator language.
 * - `calculator-stack-underflow` — An operator has too few operands.
 * - `calculator-type` — An operand or output has the wrong type.
 * - `calculator-range` — An operand lies outside the operator's range.
 * - `calculator-undefined-result` — A calculation does not produce a finite number.
 * - `calculator-dimension` — The number of outputs differs from the function's Range.
 * - `content-cycle` — A form XObject draws itself, directly or through other forms, in content that placement filters (ISO 32000-1:2008, 8.10.1).
 * - `font-truncated` — A font structure or table extends past the end of the file.
 * - `font-invalid` — A font structure or value is otherwise malformed.
 * - `font-missing-cff` — A font with CFF outlines lacks its required CFF table.
 * - `font-missing-cmap` — A font lacks its required cmap table.
 * - `font-missing-glyf` — A font lacks its required glyf table.
 * - `font-missing-head` — A font lacks its required head table.
 * - `font-missing-hhea` — A font lacks its required hhea table.
 * - `font-missing-hmtx` — A font lacks its required hmtx table.
 * - `font-missing-loca` — A font lacks its required loca table.
 * - `font-missing-maxp` — A font lacks its required maxp table.
 * - `font-name-overlap` — The name tables of two fonts of a collection overlap without coinciding.
 * - `native-spot-identity` — Native spot definitions for one colorant have conflicting alternates.
 * - `native-spot-operands` — An Illustrator RGB spot paint has malformed operands.
 * - `native-spot-range` — An Illustrator RGB spot component or tint is out of range.
 * - `native-zstandard` — An Illustrator native Zstandard frame could not be decoded to the expected bytes.
 * - `page-rotate` — A page's Rotate is not a multiple of 90 (ISO 32000-1:2008, 7.7.3.3, Table 30).
 * - `stream-data` — A filter's or predictor's encoded data, or deflate data given to an inflate function, is damaged or cut short so that it cannot be decoded (ISO 32000-1:2008, 7.4; RFC 1950; RFC 1951).
 * - `stream-filter` — A stream's filter chain or its decoder parameters are malformed (ISO 32000-1:2008, 7.3.8.2, Table 5), including a Crypt filter after the first filter.
 * - `xref-entry-offset` — In a document loaded with `headerValidation: 'on-read'`, the offset an object's cross-reference entry gives does not hold that object's header (ISO 32000-1:2008, 7.3.10 and 7.5.4); `offset` is the entry's offset.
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
  | 'content-cycle'
  | 'font-truncated'
  | 'font-invalid'
  | 'font-missing-cff'
  | 'font-missing-cmap'
  | 'font-missing-glyf'
  | 'font-missing-head'
  | 'font-missing-hhea'
  | 'font-missing-hmtx'
  | 'font-missing-loca'
  | 'font-missing-maxp'
  | 'font-name-overlap'
  | 'native-spot-identity'
  | 'native-spot-operands'
  | 'native-spot-range'
  | 'native-zstandard'
  | 'page-rotate'
  | 'stream-data'
  | 'stream-filter'
  | 'xref-entry-offset';

/** PDF, image, font or compressed data could not be parsed at the reported offset. */
export class ParseError extends PdfwrightError {
  override readonly code = 'parse' as const;
  readonly offset: number;
  readonly reason: ParseReason | undefined;

  constructor(message: string, offset: number, reason?: ParseReason, options?: ErrorOptions) {
    super(message, 'parse', options);
    this.name = 'ParseError';
    this.offset = offset;
    this.reason = reason;
  }
}
