import { PdfwrightError } from './pdfwrightError.ts';

/**
 * Why an argument was refused, for the refusals reported by `InvalidArgumentError.reason`.
 *
 * - `document-handle` — A function was given a value that is not a document `loadDocument` returned or, where the function also takes new documents, one `createDocument` returned; `argument` names the parameter.
 * - `page-index` — A function was given a page index that is not the index of a page of the document; `argument` names the parameter, or the option that lists the indexes, such as `options.pages`.
 * - `page-box-name` — A method of a page, `placePage` or `renderPage` was given a box that is not MediaBox, CropBox, BleedBox, TrimBox or ArtBox; `argument` names the parameter or option.
 * - `invalid-limit` — An option that limits what a call reads, does or holds, such as `maxOperations`, is not a safe integer the option takes, 0 or more unless the option says otherwise. `null` is refused too, since only an absent or undefined limit takes its default; `argument` names the option.
 * - `load-options` — `loadDocument` was given options that are not an object, or a policy or `shouldStop` outside its type, which `argument` names.
 * - `inspect-options` — A function of `@pdfwright/core/inspect` was given options that are not an object, or an argument or option outside its type, which `argument` names.
 * - `place-options` — `placePage` was given options that are not an object, or an option outside its type, which `argument` names.
 * - `metadata-history` — An incremental save would keep superseded metadata in an earlier revision.
 * - `signed-document` — The requested edit or save mode would invalidate signatures without permission.
 * - `color-conversion` — An incremental save cannot carry the colour conversion.
 * - `pdfx-preparation` — An incremental save cannot carry an output intent, or the page boxes and page groups that `preparePdfX4Pages` changes.
 * - `xref-entry-offset` — An incremental save of a document loaded with `headerValidation: 'on-read'` would keep a cross-reference entry whose offset does not hold its object.
 * - `invalid-save-options` — The save options are not an object or name an invalid save mode.
 * - `invalid-image-options` — Image input mixes raw, encoded or prepared fields, or names an invalid filter or alpha, or preparation is given a `validateJpeg` that is not a boolean.
 * - `image-data-length` — Flate image data does not fill the declared row layout.
 * - `image-predictor-layout` — Flate predictor parameters disagree with the image layout.
 * - `image-jpeg-layout` — A JPEG frame disagrees with the declared image layout.
 * - `image-jpeg-dimensions` — A JPEG frame is wider or taller than 65,500 pixels, the most libjpeg decodes.
 * - `image-jpeg-dnl` — A JPEG uses DNL, which PDF pass-through does not support.
 * - `image-jpeg-color-transform` — RGB component labels without Adobe APP14 leave the JPEG colour transform ambiguous, or a four-component JPEG has Adobe APP14 transform 1.
 * - `image-jpeg-jfif-version` — A JFIF APP0 segment has a major version other than 1.
 * - `image-jpeg-sampling` — A JPEG component's sampling factor does not divide the frame's largest factor in the same direction.
 * - `image-jpeg-trailing-data` — Bytes follow the first JPEG end-of-image marker.
 * - `invalid-image-data` — Encoded image data is malformed or uses an unsupported encoding.
 * - `invalid-form-matrix` — A placed form has a non-finite or singular matrix.
 * - `invalid-object-stream-mode` — The save options name an invalid object-stream mode.
 * - `object-streams-incremental` — An incremental save requests generation of object streams.
 * - `object-number-limit` — A save would exceed the largest supported object number.
 * - `table-offset-limit` — A save would write a cross-reference table entry for an offset above 9,999,999,999, which the entry's ten digits cannot hold.
 * - `table-generation-limit` — An incremental save would write a cross-reference table entry for an object whose generation is above 65,535, the largest a table gives.
 * - `invalid-object-number` — A candidate object number or the first generated object stream number is not a positive safe integer.
 * - `object-number-in-use` — A candidate object number reaches or exceeds the first generated object stream number.
 * - `duplicate-object-number` — An object number is offered more than once for object-stream generation.
 * - `not-a-stream` — A stream read names a different kind of object or an absent object.
 * - `invalid-stream-data` — A byte input has an unsupported type, invalid spans or an invalid length.
 * - `detached-input` — An input buffer was detached or resized below a retained byte range.
 * - `invalid-rational` — A rational value has a denominator that is not positive.
 * - `cyclic-object` — An array or dictionary being copied, written, compared or digested contains itself.
 * - `sparse-array` — An array to copy or write has a hole or an undefined item.
 * - `stream-options` — An object read, a decoded stream read, a page's content stream read or an image row read has invalid options; `argument` names the option, such as `options.predictorRows`, or is `options` when the options are not an object.
 * - `glyph-cluster` — A glyph run or cluster has an invalid structure or an empty source or glyph list.
 * - `glyph-cluster-index` — A cluster offset is outside the run range or is not an integer.
 * - `glyph-cluster-boundary` — A cluster offset or run range splits a surrogate pair.
 * - `glyph-cluster-order` — Cluster offsets are out of order for the run direction.
 * - `glyph-cluster-start` — A run with glyphs has no cluster at the start of its range.
 * - `glyph-run-range` — A positioned run has invalid range options.
 * - `glyph-direction` — A positioned run specifies an unknown direction.
 * - `glyph-id` — An original glyph ID is not an integer within the font.
 * - `glyph-position` — A glyph position or derived text position is non-finite or out of range.
 * - `glyph-source-text` — Source text is not a well-formed UTF-16 string.
 * - `glyph-font` — A glyph run uses invalid font metrics or a font that is not embedded in this document.
 * - `glyph-code` — `createGlyphOutlineReader` was given codes that are not iterable, more than 65,536 codes, or a code that is not a safe integer from 0 to 4,294,967,295; `argument` is `codes`.
 * - `glyph-outline-reentry` — A reader that `createGlyphOutlineReader` returned was called from inside one of its own calls, such as from its `fontProvider` or `cmapProvider` or the document's `shouldStop`.
 * - `text-marks` — The mark placement mode is unsupported.
 * - `text-missing-glyph` — The `missingGlyph` mode of `show` or `textGlyphs` is unsupported.
 * - `layout-tag` — An OpenType script or language system tag is not one to four printable ASCII characters.
 * - `font-face-required` — A font collection was read without a face to select.
 * - `font-face` — A face index or PostScript name selects no face of the font file, or a face index is not a safe integer of 0 or more.
 * - `font-language` — `embedFont` was given a language system for a horizontal handle, or one other than the language system of the vertical handle it already issued for the font.
 * - `line-break-input` — `lineBreaks` was given a text that is not a string, options that are not an object, or a `strictness` other than `strict`, `normal` and `loose`, which `argument` names.
 * - `wrap-text-input` — `wrapText` was given a text that is not a string, a measure that is not a function, a `maxWidth` that is not a number of 0 or more, options that are not an object, a `strictness` other than `strict`, `normal` and `loose`, or an `overflowWrap` other than `normal` and `anywhere`, which `argument` names.
 * - `wrap-text-width` — The measure given to `wrapText` returned a value that is not a finite number of 0 or more.
 * - `budget-documents` — `createBudget` was given no document.
 * - `budget-options` — `createBudget` was given options that are not a plain object, or whose `shouldStop` is not a function; `argument` names which.
 * - `budget-callback` — A budget entry's callback is not a function, or returned a value whose work runs when it is consumed: a thenable, an iterator or an async iterable.
 * - `read-observer-callback` — A loaded document's `beforeRead` is not a function, or it or the `onIndirectRead` of a `decodeStream` or `imageRows` read returned a value whose work runs when it is consumed: a thenable, an iterator or an async iterable.
 * - `read-observer-reentry` — A loaded document's `beforeRead` callback read an object of the document it observes.
 * - `random-access-source` — A load input with a `read` property, which makes it a RandomAccessSource, has no `byteLength` that is a non-negative safe integer, has a `read` that is not a function, or has a `maxReadBytes` that is not a safe integer of at least `sourcePageBytes`.
 * - `source-paging` — `sourcePageBytes` is not a safe integer of at least 4,096, or `sourceCacheBytes` is not a safe integer of at least twice `sourcePageBytes`.
 * - `source-read-result` — The `read` of a loaded document's RandomAccessSource returned something other than the number of bytes asked for, such as a short count or a promise. `mustPropagate` returns true for it.
 * - `source-read-reentry` — The `read` of a loaded document's RandomAccessSource read the document it serves, or the source, again.
 * - `should-stop-reentry` — A `shouldStop` callback read an object of a loaded document while that document was parsing an object or decoding an object stream.
 * - `render-options` — `renderPage` was given options that are not an object, or an option outside its domain that no reason of its own names, which `argument` names.
 * - `png-page` — `encodePng` was given a page that is not an object, or whose `width`, `height` or `rgba` no PNG can be encoded from, which `argument` names.
 * - `png-options` — `encodePng` was given options that are not an object, or an option outside its domain, which `argument` names.
 * - `decoded-png` — `pngToRgba8` was given a PNG whose `width` or `height` is not a non-negative safe integer, which `argument` names, or whose width × height × 4 bytes pass 2^53 − 1, with `argument` `png`.
 * - `resample-rows` — `resampleRows` or `subsampleRows` was given rows that are not iterable, or a row that is not a `Uint8Array` of the row size its options give; `argument` is `rows`.
 * - `resample-options` — `resampleRows` or `subsampleRows` was given options that are not an object, an option outside its domain, or a target larger than the source on either axis, which `argument` names.
 * - `compare-options` — `compareDocuments` was given an `include` that is not an array of the names of areas it compares; `argument` names the option, or the item of `include`.
 * - `content-operation` — `writeContentOperations` was given an operation whose bytes would read back as different operations or past a limit of `readContentOperations` that no option raises: an operator that is not one keyword, `R` after two operands written as integers, an `invalid` operand that is not one invalid token, an inline image on an operator other than BI, an `ID` operation after a BI without one, a name longer than the reader's token cap, too many operands or values, or, from a caller without type checking, bytes that are not a Uint8Array, an integer, real, boolean or reference whose fields are of another JavaScript type, or a value of no operand kind.
 * - `inline-image-data` — `writeContentOperations` was given an inline image whose data `readContentOperations` would end elsewhere once written.
 * - `color-kind` — `fillColor` or `strokeColor` was given a colour whose `kind` is not DeviceGray, DeviceRGB, DeviceCMYK, Separation or ICCBased; `argument` is `color`.
 * - `optional-content-group-options` — `optionalContentGroup` was given options that are not an object, or a `visible` or `locked` that is not a boolean, which `argument` names.
 * - `graphics-state-options` — `graphicsState` was given a `blendMode` that is not one of the 16 standard blend modes of ISO 32000-1:2008, Tables 136 and 137, an `overprintMode` that is neither 0 nor 1 (Table 58), or an `overprintFill` or `overprintStroke` that is not a boolean; `argument` names the option, such as `options.blendMode`.
 */
export type InvalidArgumentReason =
  | 'document-handle'
  | 'page-index'
  | 'page-box-name'
  | 'invalid-limit'
  | 'load-options'
  | 'inspect-options'
  | 'place-options'
  | 'metadata-history'
  | 'signed-document'
  | 'color-conversion'
  | 'pdfx-preparation'
  | 'xref-entry-offset'
  | 'invalid-save-options'
  | 'invalid-image-options'
  | 'image-data-length'
  | 'image-predictor-layout'
  | 'image-jpeg-layout'
  | 'image-jpeg-dimensions'
  | 'image-jpeg-dnl'
  | 'image-jpeg-color-transform'
  | 'image-jpeg-jfif-version'
  | 'image-jpeg-sampling'
  | 'image-jpeg-trailing-data'
  | 'invalid-image-data'
  | 'invalid-form-matrix'
  | 'invalid-object-stream-mode'
  | 'object-streams-incremental'
  | 'object-number-limit'
  | 'table-offset-limit'
  | 'table-generation-limit'
  | 'invalid-object-number'
  | 'object-number-in-use'
  | 'duplicate-object-number'
  | 'not-a-stream'
  | 'invalid-stream-data'
  | 'detached-input'
  | 'invalid-rational'
  | 'cyclic-object'
  | 'sparse-array'
  | 'stream-options'
  | 'glyph-cluster'
  | 'glyph-cluster-index'
  | 'glyph-cluster-boundary'
  | 'glyph-cluster-order'
  | 'glyph-cluster-start'
  | 'glyph-run-range'
  | 'glyph-direction'
  | 'glyph-id'
  | 'glyph-position'
  | 'glyph-source-text'
  | 'glyph-font'
  | 'glyph-code'
  | 'glyph-outline-reentry'
  | 'text-marks'
  | 'text-missing-glyph'
  | 'layout-tag'
  | 'font-face-required'
  | 'font-face'
  | 'font-language'
  | 'line-break-input'
  | 'wrap-text-input'
  | 'wrap-text-width'
  | 'budget-documents'
  | 'budget-options'
  | 'budget-callback'
  | 'read-observer-callback'
  | 'read-observer-reentry'
  | 'random-access-source'
  | 'source-paging'
  | 'source-read-result'
  | 'source-read-reentry'
  | 'should-stop-reentry'
  | 'render-options'
  | 'png-page'
  | 'png-options'
  | 'decoded-png'
  | 'resample-rows'
  | 'resample-options'
  | 'compare-options'
  | 'content-operation'
  | 'inline-image-data'
  | 'color-kind'
  | 'optional-content-group-options'
  | 'graphics-state-options';

/** A caller supplied an argument or save mode this operation does not accept. */
export class InvalidArgumentError extends PdfwrightError {
  override readonly code = 'invalid-argument' as const;
  readonly reason: InvalidArgumentReason | undefined;
  /** The argument refused, where the refusal names one: a parameter's name, followed by the path to the option or field within it, such as `options.size.width`. */
  readonly argument: string | undefined;

  constructor(message: string, reason?: InvalidArgumentReason, argument?: string) {
    super(message, 'invalid-argument');
    this.name = 'InvalidArgumentError';
    this.reason = reason;
    this.argument = argument;
  }
}
