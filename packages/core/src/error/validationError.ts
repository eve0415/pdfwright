import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why a validation failed, for the failures callers are expected to handle by reason.
 * `foreign-form` is a placed form drawn outside the document that owns it.
 */
export type ValidationReason =
  | 'document-id-required'
  | 'metadata-date-required'
  | 'xmp-unreadable'
  | 'xmp-unrepresentable'
  | 'signed-document'
  | 'output-intent-conflict'
  | 'application-data'
  | 'default-gray'
  | 'default-cmyk-conflict'
  | 'unreadable-resource'
  | 'color-space'
  | 'color-operator'
  | 'overprint-mode-change'
  | 'blend-space-change'
  | 'pdf-extensions'
  | 'colorant-ascii-only'
  | 'reserved-colorant'
  | 'invisible-overprint'
  | 'raw-content-unchecked'
  | 'font-embedding-restricted'
  | 'glyph-missing'
  | 'text-object'
  | 'foreign-form'
  | 'page-box-empty'
  | 'illustrator-spot-identity'
  | 'illustrator-model'
  | 'illustrator-page-count'
  | 'illustrator-page-size';

/** An input or document state violates a requirement of the requested operation. */
export class ValidationError extends PdfwrightError {
  override readonly code = 'validation' as const;
  readonly reason: ValidationReason | undefined;

  constructor(message: string, reason?: ValidationReason) {
    super(message, 'validation');
    this.name = 'ValidationError';
    this.reason = reason;
  }
}

/** Text shows a code point its font maps to no glyph, an unpaired surrogate included; reason `glyph-missing`. */
export class MissingGlyphError extends ValidationError {
  /** The code point, or the surrogate code unit, the font does not map. */
  readonly codePoint: number;
  /** Its UTF-16 offset in the string shown. */
  readonly index: number;

  constructor(message: string, codePoint: number, index: number) {
    super(message, 'glyph-missing');
    this.name = 'MissingGlyphError';
    this.codePoint = codePoint;
    this.index = index;
  }
}
