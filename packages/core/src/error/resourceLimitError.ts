import { PdfwrightError } from './pdfwrightError.ts';

/**
 * The limit or recursion guard that rejected an operation.
 *
 * - `alignment-steps` — Work steps spent aligning found and expected text.
 * - `allocation-failed` — The engine refused to allocate a typed array or ArrayBuffer that every limit bounding it allowed; the engine's RangeError is the error's `cause`, and `length` gives the bytes asked for. It ends the operation as an exhausted budget does, so a run that a tolerant reader would otherwise have finished with a degraded result fails instead.
 * - `calculator-procedure-depth` — Nesting depth of braces in calculator function source, including the outer braces.
 * - `calculator-stack-values` — More than 100 values on the calculator operand stack, including the initial inputs.
 * - `calculator-tokens` — Tokens in calculator function source.
 * - `carrier-walk-steps` — Steps spent walking resource carriers.
 * - `clip-glyphs` — Glyphs one page adds to clips for drawing, at most 262,144.
 * - `clip-paths` — Clipping paths one page keeps at once for drawing, at most 8,192 in `renderPage` and `walkGeometry`, or the bytes their paths, text clip glyphs and the fonts of those glyphs count at once, at most 4.5 MiB in `renderPage` and `walkGeometry`.
 * - `cmap-chain-entries` — Entries accumulated across a resolved usecmap chain.
 * - `cmap-entries` — Definitions and array destinations read from one CMap.
 * - `cmap-variation-entries` — Selector records, ranges and mappings in a TrueType format 14 cmap.
 * - `codespace-checks` — CMap codespace checks used to split shown strings.
 * - `color-function-samples` — Samples generated for a converted colour function.
 * - `color-space-depth` — Levels of nested colour-space resources.
 * - `colorants-entries` — Colorants dictionary entries read for a page.
 * - `content-operands` — Pending operands for a content operation.
 * - `content-stream-depth` — The fixed ceiling on nested content streams during interpretation.
 * - `cover-comparisons` — Opaque-rectangle comparisons used to check for covered text.
 * - `flatten-depth` — Bisections along a branch of a cubic while flattening a path, at most 16.
 * - `font-character-codes` — Distinct glyph and source-text pairs an embedded font shows, at most 65,535 for TrueType outlines, the two-byte codes after CID 0, and 65,534 for CFF outlines, whose program holds a glyph for each code and .notdef in an INDEX of at most 65,535.
 * - `font-charstring-steps` — Steps walking the charstring of a name-keyed CFF glyph shown or embedded, or of a CFF glyph of either keying whose box `glyphBounds` reads or whose outline `glyphOutline` reads, and the subroutines it calls, at most 4,096 plus 64 for each byte of the glyph's charstring.
 * - `font-program-bytes` — The charstrings an embedded CFF font's program holds, one for each code that shows a glyph and one for .notdef, would take more than the font's `CFF ` table.
 * - `font-unicode-bytes` — An embedded font retains more than 1 MiB of UTF-16 mapping bytes.
 * - `glyph-run-glyphs` — A glyph run contains more than 65,535 glyphs.
 * - `glyph-run-text` — A glyph run contains more than 1 MiB of UTF-16 source bytes.
 * - `glyph-cluster-text` — A cluster contains more than 256 UTF-16 code units.
 * - `function-cycle` — A PDF function refers to itself, directly or through other functions.
 * - `function-depth` — Nesting depth of PDF function objects.
 * - `function-objects` — Function objects built by one PDF function reader.
 * - `glyph-component-depth` — Levels of composite glyphs nested in a font being subset, at most 32.
 * - `glyph-outline-components` — Component records one TrueType glyph outline places, those of nested composite glyphs included, at most 4,096.
 * - `glyph-outline-contours` — Contours of one glyph outline read from an embedded font program or by `glyphOutline`, a TrueType glyph's components included, at most 16,384.
 * - `glyph-outline-depth` — Levels of composite glyphs nested below one TrueType glyph outline, at most 16.
 * - `glyph-outline-points` — End and control points of one glyph outline read from an embedded font program or by `glyphOutline`, a TrueType glyph's components included, at most 65,536.
 * - `graphics-state-depth` — Graphics-state saves within one content stream.
 * - `graphics-state-operands` — Values in dash and colour arrays of more than 4 values created by content and held across the current and saved graphics states of all open streams on a page, at most 65,536, counting shared arrays once.
 * - `icc-clut-entries` — Entries in an ICC lookup table’s CLUT.
 * - `icc-tags` — Tags in an ICC profile.
 * - `image-working-bytes` — Bytes in an RGB image’s ICC profile under the conversion working limit.
 * - `inline-image-working-bytes` — Combined input and output bytes for inline RGB image conversion.
 * - `marked-content-depth` — Nested marked-content sequences during content interpretation.
 * - `max-carrier-scan-steps` — Repeated work during colour conversion, bounded by maxCarrierScanSteps.
 * - `max-coefficient-bytes` — Quantized coefficients a JPEG decode stores for a frame coded in several scans, bounded by maxCoefficientBytes.
 * - `max-content-bytes` — Content bytes lexed per page by the interpreter, bounded by maxContentBytes.
 * - `max-copied-bytes` — Heap bytes the objects copied for one placed page are estimated to take, bounded by maxCopiedBytes.
 * - `max-copied-objects` — Objects copied for one placed page, bounded by maxCopiedObjects.
 * - `max-coverage-records` — Glyph IDs or range records in one Coverage table of a lookup that a font's vert feature names, bounded by maxCoverageRecords.
 * - `max-decode-steps` — Steps spent reading a JPEG's headers or decoding its scans, bounded by maxDecodeSteps.
 * - `max-decoded-bytes` — Decoded or rewritten data, or working rows, bounded by maxDecodedBytes.
 * - `max-filter-output-bytes` — Combined output of a stream's filters and predictors, bounded by maxFilterOutputBytes.
 * - `max-font-bytes` — Bytes of a font file's tables after unwrapping, bounded by maxFontBytes.
 * - `max-font-faces` — Fonts in a font collection's header, bounded by maxFontFaces.
 * - `max-font-name-records` — Records of the name tables read to list a font file's faces or select one by name, bounded by maxFontNameRecords.
 * - `max-font-tables` — Tables in a font file's table directory, bounded by maxFontTables.
 * - `max-generated-xref-entries` — Entries for unused object numbers in a generated cross-reference stream, bounded by maxGeneratedXrefEntries.
 * - `max-glyphs` — Glyphs read from shown text, bounded by maxGlyphs.
 * - `max-held-bytes` — Bytes one call holds at once as its holders count them: for a render the page's pixels, its drawing buffers and the caches it keeps across paints, for a text extraction the glyph records it returns, the fills it tests them against and the fonts and programs it keeps, for a walk of paints the numbers of the objects it reads, the states of forms it keeps to skip draws and the tint transforms it keeps, for a listing of colorants the fonts it keeps for the call, for a decoded stream read the buffers its filters write into and the data it returns, and for each what the content interpreter holds and what the document holds during the call, and for a read of image rows the filters' stages, the predictor rows, the row being cut, a JPEG's decoded input, coefficients and MCU row and what the document holds, counted when the read opens, bounded by the call's maxHeldBytes, the document's LoadOptions.maxHeldBytes, or the bound of a call on the document it runs inside; for a load the cross-reference data, a reconstruction's table, the warnings, the strings of each parse in progress and the caches of source pages and endstream keywords, bounded by LoadOptions.maxLoadHeldBytes.
 * - `max-icc-profile-bytes` — ICC profile input bytes, bounded by maxIccProfileBytes.
 * - `max-image-bytes` — Decoded image bytes that colour conversion reads in one operation, bounded by maxImageBytes.
 * - `max-item-points` — Points of the paths, clips and raster corners that `convertPageToItems` of `@pdfwright/illustrator` puts in its result across placements, or of the glyph paths `outlineText` puts in its label, bounded by maxItemPoints.
 * - `max-native-bytes` — Decompressed Illustrator native data and the private-data blocks that wrap it, bounded by maxNativeBytes.
 * - `max-nesting` — Nesting depth bounded by maxNesting.
 * - `max-object-bytes` — Decoded bytes of the literal strings, hexadecimal strings and names that one parse of file syntax allocates, bounded by maxObjectBytes.
 * - `max-object-stream-members` — Members declared by an object stream, bounded by maxObjectStreamMembers.
 * - `max-object-values` — Values and dictionary keys in a file object or trailer, bounded by maxObjectValues.
 * - `max-operations` — Content operations executed per page by the interpreter, or read by `readContentOperations`, bounded by maxOperations.
 * - `max-output-bytes` — Bytes emitted by the flate inflater, bounded by maxOutputBytes.
 * - `max-page-tree-depth` — Page tree levels, bounded by maxPageTreeDepth.
 * - `max-path-points` — Points of the paths and clipping paths `walkGeometry` reports over a page, a form's each time it is drawn, and under `glyphOutlines: 'read'` those of a glyph's outline each time a glyph is given it, bounded by maxPathPoints.
 * - `max-processed-bytes` — Stream bytes decoded, file syntax parsed and clip tests made by one operation, bounded by maxProcessedBytes, or by maxLoadProcessedBytes while loading.
 * - `max-raster-bytes` — Bytes of 8-bit raster planes that `convertPageToItems` of `@pdfwright/illustrator` allocates in one call, bounded by maxRasterBytes.
 * - `max-read-bytes` — Bytes one read of a loaded document's RandomAccessSource asks for, bounded by the source's maxReadBytes; `offset` and `length` say what was asked for.
 * - `max-recovered-objects` — Readable copies of objects that a reconstruction of a damaged file finds, bounded by maxRecoveredObjects.
 * - `max-render-bytes` — Live bytes in render scratch buffers and clip masks, 32 MiB by default.
 * - `max-render-pixels` — Pixels in a render buffer, 2,097,152 by default.
 * - `max-row-bytes` — Working bytes for one JPEG MCU row, or one image row or predictor row that `imageRows` reads, bounded by maxRowBytes.
 * - `max-scans` — Scans read from a JPEG, bounded by maxScans.
 * - `max-source-read-bytes` — Bytes one operation asks the `read` of a loaded document's RandomAccessSource for, bounded by maxSourceReadBytes.
 * - `max-structure-bytes` — Bytes one placement processes reading source objects it does not copy, bounded by maxStructureBytes.
 * - `max-table-gap-entries` — Entries for unused object numbers in a classic cross-reference table, bounded by maxTableGapEntries.
 * - `max-tint-evaluation-bytes` — Bytes the tint transform evaluations of the Separation images that `convertPageToItems` of `@pdfwright/illustrator` converts count in one call, with the decoded data of the function streams the call holds for them, bounded by maxTintEvaluationBytes.
 * - `max-token-bytes` — Source bytes of a name, number or keyword, bounded by maxTokenBytes.
 * - `max-vertical-lookups` — Distinct lookups a font's vert features name, bounded by maxVerticalLookups.
 * - `max-vertical-substitutions` — Glyphs the Coverage tables of the single substitutions of a font's vert lookups cover in all, bounded by maxVerticalSubstitutions.
 * - `max-xmp-bytes` — Bytes of an XMP packet `readXmp` reads, bounded by maxXmpBytes.
 * - `max-xmp-tokens` — XML tokens in an XMP packet `readXmp` reads, bounded by maxXmpTokens.
 * - `mesh-working-bytes` — Bytes a mesh shading conversion holds or writes, including the vertices subdivision generates, under its in-memory ceiling of at most maxDecodedBytes.
 * - `native-artboard-count` — Artboards in Illustrator native data.
 * - `native-group-depth` — Levels of Illustrator native groups and clipping groups.
 * - `object-values` — Values in one content operand, including its root value.
 * - `optional-content-entries` — Array entries read from optional content structures in one inspection, such as one `extractText` call: OCProperties OCGs, the default configuration's ON, OFF, Intent and AS arrays, the categories of a Print usage application once more for each group it names, membership dictionary OCGs, visibility expression elements, the OCGs and visibility expression arrays `walkPaints` and `walkGeometry` read again to collect the groups of each value, and the groups of each distinct pair of lists of groups they merge for a paint or, in `walkGeometry`, a clip event, both except under `optionalContent: 'ignore'`, and, in `listOptionalContent`, the groups of each distinct list of groups it merges into the groups each page names and into those it paints, once for each page, the default configuration's Locked array, each group's Intent array and each array of the Order tree read.
 * - `optional-content-order-depth` — Nested arrays of an optional content Order tree, at most 32.
 * - `path-points` — Points one path keeps for drawing, at most 1,048,576.
 * - `predictor-row-bytes` — A FlateDecode or LZWDecode predictor row longer than the row of the image it decodes, which `imageRows` and `renderPage` refuse unless their `predictorRows` option is `any`; `renderPage` decodes a predictor before DCTDecode either way.
 * - `read-refused` — A loaded document's `beforeRead` callback threw before a parse of an object or a decode of an object stream; the thrown value is the error's `cause`.
 * - `recursive-form` — A form XObject paints itself through Do operators.
 * - `stopped` — A `shouldStop` callback of a loaded document or of a budget from `createBudget` returned true, or anything but false, or threw; a thrown value is the error's `cause`.
 * - `source-read-failed` — The `read` of a loaded document's RandomAccessSource threw; the thrown value is the error's `cause`, and `offset` and `length` say what was asked for.
 * - `source-read-allocation-failed` — The array for a read of a loaded document's RandomAccessSource could not be allocated, so the source was not asked; the engine's RangeError is the error's `cause`, and `offset` and `length` say what was asked for.
 * - `reference-cycle-steps` — Work spent describing reference cycles during comparison.
 * - `reference-depth` — References followed when describing a compared value.
 * - `render-dash-steps` — Entries in a dash array or dash steps across a stroke, at most 65,536.
 * - `render-filter-stages` — Filters one stream's data passes through when it is decoded as a sequence of chunks, at most 32, or items in an image's Filter or DecodeParms array as renderPage reads it, at most 33.
 * - `render-image-weights` — Weights the box filter of one image or mask drawn by renderPage counts along its axes, each a count of samples times cells times 255, at most 2^53 − 1 so that it stays exact.
 * - `render-path-segments` — Line and close segments in a flattened path or stroke outline, at most 65,536.
 * - `repeated-values` — Values copied or written again because an array or dictionary occurs more than once in one value, at most 16,777,216 for a write once the value has passed 4,194,304 values, or 65,536 for a copy once it has passed 1,000,000.
 * - `resample-weights` — Weights the box filter of `resampleRows` sums: the source's samples times 65,025, or along either axis a count of source samples times target samples, at most 2^53 − 1 so that they stay exact; `subsampleRows` checks the two axis products only, which keep its selection exact.
 * - `sampled-function-entries` — Entries in the sample table of a PDF function.
 * - `shading-function-bytes` — Bytes renderPage counts the Functions of one shading as holding while it builds them to sample them, with the outputs of their samples, or the transfer function of one soft mask while it builds it, at most 4 MiB.
 * - `stream-resolution-depth` — Parses and object-stream decodes nested in one another while resolving streams' Length, Filter or DecodeParms, at most 32.
 * - `type3-glyph-read-steps` — Type 3 glyph procedure read steps during PDF/X page preparation, with maxDecodedBytes as the step limit.
 * - `visibility-expression-depth` — Nested arrays of one optional content visibility expression.
 * - `xmp-attributes` — Attributes on one element of an XMP packet `readXmp` reads, at most 256.
 * - `xmp-depth` — Nested elements with start and end tags in an XMP packet `readXmp` reads, at most 64.
 */
export type ResourceLimitReason =
  | 'alignment-steps'
  | 'allocation-failed'
  | 'calculator-procedure-depth'
  | 'calculator-stack-values'
  | 'calculator-tokens'
  | 'carrier-walk-steps'
  | 'clip-glyphs'
  | 'clip-paths'
  | 'cmap-chain-entries'
  | 'cmap-entries'
  | 'cmap-variation-entries'
  | 'codespace-checks'
  | 'color-function-samples'
  | 'color-space-depth'
  | 'colorants-entries'
  | 'content-operands'
  | 'content-stream-depth'
  | 'cover-comparisons'
  | 'flatten-depth'
  | 'font-character-codes'
  | 'font-charstring-steps'
  | 'font-program-bytes'
  | 'font-unicode-bytes'
  | 'glyph-run-glyphs'
  | 'glyph-run-text'
  | 'glyph-cluster-text'
  | 'function-cycle'
  | 'function-depth'
  | 'function-objects'
  | 'glyph-component-depth'
  | 'glyph-outline-components'
  | 'glyph-outline-contours'
  | 'glyph-outline-depth'
  | 'glyph-outline-points'
  | 'graphics-state-depth'
  | 'graphics-state-operands'
  | 'icc-clut-entries'
  | 'icc-tags'
  | 'image-working-bytes'
  | 'inline-image-working-bytes'
  | 'marked-content-depth'
  | 'max-carrier-scan-steps'
  | 'max-coefficient-bytes'
  | 'max-content-bytes'
  | 'max-copied-bytes'
  | 'max-copied-objects'
  | 'max-coverage-records'
  | 'max-decode-steps'
  | 'max-decoded-bytes'
  | 'max-filter-output-bytes'
  | 'max-font-bytes'
  | 'max-font-faces'
  | 'max-font-name-records'
  | 'max-font-tables'
  | 'max-generated-xref-entries'
  | 'max-glyphs'
  | 'max-held-bytes'
  | 'max-icc-profile-bytes'
  | 'max-image-bytes'
  | 'max-item-points'
  | 'max-native-bytes'
  | 'max-nesting'
  | 'max-object-bytes'
  | 'max-object-stream-members'
  | 'max-object-values'
  | 'max-operations'
  | 'max-output-bytes'
  | 'max-page-tree-depth'
  | 'max-path-points'
  | 'max-processed-bytes'
  | 'max-raster-bytes'
  | 'max-read-bytes'
  | 'max-recovered-objects'
  | 'max-render-bytes'
  | 'max-render-pixels'
  | 'max-row-bytes'
  | 'max-scans'
  | 'max-source-read-bytes'
  | 'max-structure-bytes'
  | 'max-table-gap-entries'
  | 'max-tint-evaluation-bytes'
  | 'max-token-bytes'
  | 'max-vertical-lookups'
  | 'max-vertical-substitutions'
  | 'max-xmp-bytes'
  | 'max-xmp-tokens'
  | 'mesh-working-bytes'
  | 'native-artboard-count'
  | 'native-group-depth'
  | 'object-values'
  | 'optional-content-entries'
  | 'optional-content-order-depth'
  | 'path-points'
  | 'predictor-row-bytes'
  | 'read-refused'
  | 'recursive-form'
  | 'stopped'
  | 'source-read-failed'
  | 'source-read-allocation-failed'
  | 'reference-cycle-steps'
  | 'reference-depth'
  | 'render-dash-steps'
  | 'render-filter-stages'
  | 'render-image-weights'
  | 'render-path-segments'
  | 'repeated-values'
  | 'resample-weights'
  | 'sampled-function-entries'
  | 'shading-function-bytes'
  | 'stream-resolution-depth'
  | 'type3-glyph-read-steps'
  | 'visibility-expression-depth'
  | 'xmp-attributes'
  | 'xmp-depth';

/** An input exceeds a documented size, depth or work limit. */
export class ResourceLimitError extends PdfwrightError {
  override readonly code = 'resource-limit' as const;

  readonly reason: ResourceLimitReason;
  /** The byte offset where the limit was exceeded, when the reader has one; for `max-read-bytes`, `source-read-failed` and `source-read-allocation-failed`, where the refused read started. */
  declare readonly offset?: number;
  /** For `max-read-bytes`, `source-read-failed` and `source-read-allocation-failed`, the number of bytes the refused read asked for; for `allocation-failed`, the bytes of the array that could not be allocated. */
  declare readonly length?: number;

  constructor(reason: ResourceLimitReason, message: string, offset?: number, options?: ErrorOptions & { readonly length?: number }) {
    super(message, 'resource-limit', options);
    this.name = 'ResourceLimitError';
    this.reason = reason;
    if (offset !== undefined) {
      this.offset = offset;
    }
    if (options?.length !== undefined) {
      this.length = options.length;
    }
  }
}
