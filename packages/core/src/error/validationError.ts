import { PdfwrightError } from './pdfwrightError.ts';

/**
 * `ValidationError.reason` describes a requirement the input or document state violates.
 *
 * - `document-id-required` — The requested metadata needs a document identifier.
 * - `metadata-date-required` — The requested metadata needs an explicit date.
 * - `xmp-unreadable` — The existing or edited XMP packet cannot be read.
 * - `xmp-unrepresentable` — A value to write to XMP contains a character XML cannot represent.
 * - `signed-document` — The document has signatures the requested operation would invalidate.
 * - `output-intent-conflict` — An output intent is malformed, conflicts with the requested printing condition or lacks required identifying information.
 * - `application-data` — The edit would invalidate PieceInfo application data.
 * - `default-gray` — A DefaultGray space would remap DeviceGray colours and the conversion policy preserves it.
 * - `default-cmyk-conflict` — An existing DefaultCMYK space conflicts with the requested CMYK conversion.
 * - `unreadable-resource` — An object or resource needed by the operation cannot be read.
 * - `color-space` — A colour space, colour resource or colour-bearing value cannot be used by the operation.
 * - `color-operator` — A content operation cannot be interpreted or rewritten for colour conversion.
 * - `overprint-mode-change` — The converted content cannot preserve its overprint behaviour.
 * - `blend-space-change` — The conversion would change the blend space and its compositing behaviour.
 * - `pdf-extensions` — The document uses PDF extensions that prevent PDF/X-4 version lowering.
 * - `colorant-ascii-only` — The colorant policy requires ASCII name bytes from 0x21 through 0x7E, excluding spaces.
 * - `reserved-colorant` — The special colorant All or None is disallowed by the colorant policy.
 * - `invisible-overprint` — The selected overprint settings make a mark invisible.
 * - `raw-content-unchecked` — The raw content cannot be checked for invisible overprint, ends a scope it did not begin, or leaves a graphics state save, marked-content sequence, text object, unpainted path or inline image open.
 * - `page-content-unchecked` — The content a page already has cannot be read, leaves an inline image open, or restores the graphics state too many times more than it saves it, so content appended after it cannot be given the graphics state the page starts with.
 * - `font-embedding-restricted` — The font's embedding permissions do not allow the requested embedding.
 * - `glyph-missing` — Text includes a character the font does not map to a glyph, or an unpaired surrogate.
 * - `text-object` — A text or graphics operation violates the current text or path scope.
 * - `foreign-form` — A placed form is drawn outside the document that owns it.
 * - `optional-content-name` — An optional content group name or layer order label is empty or cannot be written as a PDF text string.
 * - `optional-content-duplicate` — An optional content group is created with the name of an earlier group of the document, and either group is hidden or locked.
 * - `optional-content-order` — An optional content order names a group twice, reaches one of its nodes twice, or is not a tree of groups and labels.
 * - `foreign-optional-content-group` — An optional content group is drawn outside the document that owns it, or a layer order names a value that is not a group created by or placed into the document.
 * - `color-components` — A colour has a component count its colour space does not take, or a component outside 0 to 1.
 * - `foreign-color-space` — A colour is drawn outside the document that created its colour space.
 * - `foreign-shading` — A gradient is drawn outside the document that created it.
 * - `shading-definition` — A gradient's ends, stops or colours do not define one.
 * - `soft-mask` — A soft mask's kind, group or backdrop does not define one.
 * - `optional-content-scope` — A path or graphics state save crosses an optional content boundary, or a callback left the marked-content sequence open.
 * - `page-box-empty` — A page box selected for placement has no area inside the MediaBox.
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
  | 'page-content-unchecked'
  | 'font-embedding-restricted'
  | 'glyph-missing'
  | 'text-object'
  | 'foreign-form'
  | 'optional-content-name'
  | 'optional-content-duplicate'
  | 'optional-content-order'
  | 'foreign-optional-content-group'
  | 'color-components'
  | 'foreign-color-space'
  | 'foreign-shading'
  | 'shading-definition'
  | 'soft-mask'
  | 'optional-content-scope'
  | 'page-box-empty';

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
