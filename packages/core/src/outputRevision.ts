/**
 * For the documents this package's revision test pins, identical input and options produce identical bytes in every supported runtime while this revision stays the same.
 *
 * The pinned PDFs are:
 * - `classic` and `packed`: a new page with embedded fonts, positioned glyphs, strokes, clipping, images, spot colours and PieceInfo, saved with a classic cross-reference table and with object streams.
 * - `placed`: a placed page with an FT resource name, a non-field FT value, a deeply nested reference, escaped text and optional content.
 * - `edited` and `editedPacked`: a PDF 1.4 file with metadata and content edits and a derived ID, fully rewritten with a classic table and with generated object streams.
 * - `preservedObjectStreams`: a full rewrite of a PDF with an existing object stream.
 * - `incrementalClassic` and `incrementalXrefStream`: incremental edits after a classic table and after a cross-reference stream, including a produced stream and a freed object in the latter.
 * - `cmykPdfX`: streamed PDF/X-4 output with CMYK conversion of fills, images, forms, transparency groups, a luminosity mask and axial shading.
 * - `cmykMesh`: a CMYK conversion of Coons patch shading.
 *
 * Raise this revision whenever identical input and options produce different bytes, including when correcting the output.
 */
export const OUTPUT_REVISION: number = 1;
