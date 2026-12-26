/**
 * For the documents this package's revision test pins, identical input and options produce identical bytes in every supported runtime while this revision stays the same.
 *
 * - `classic` and `packed` save a new page with embedded fonts, positioned glyphs, strokes, clipping, images, spot colours and PieceInfo with a classic cross-reference table and with object streams, respectively.
 * - `combiningMarks` saves stacked Above and Below placements with character spacing and fractional glyph widths.
 * - `placed` places a page with an FT resource name, a non-field FT value, a deeply nested reference, escaped text and optional content.
 * - `placedSelection` places the same page with only one of its optional content groups drawn.
 * - `placedSharedResources` places, under a selection, a page drawing two forms that read the page's resources, which the placed copies share as one object, and an image whose alternate image is left out.
 * - `placedSharedCategories` places, under a selection, a page painting two tiling patterns whose Resources name one Font dictionary and drawing two forms whose Resources name one XObject dictionary, each dictionary written once.
 * - `optionalContent` saves a new page with optional content in both the page stream and a transparency group.
 * - `optionalContentStates` saves a new page with optional content groups created hidden, locked, and both.
 * - `optionalContentOrder` saves a new page with optional content groups in a nested layer order with a label, and a group the order does not name.
 * - `imagePlanes` saves a new page with a CMYK image and its soft mask pushed a row at a time, and `fastImagePlanes` the same page with both compressed at level 1.
 * - `edited` and `editedPacked` fully rewrite a PDF 1.4 file with metadata and content edits and a derived ID, using a classic table and generated object streams, respectively.
 * - `preservedObjectStreams` rewrites a PDF with an existing object stream.
 * - `incrementalClassic` appends an edit after a classic table and `incrementalXrefStream` appends a produced stream and a freed object after a cross-reference stream.
 * - `progressiveJpegEdit` appends a progressive JPEG and raises the catalog version of a PDF 1.2 file.
 * - `undrawnGradient` adds an ICCBased colour space and a gradient in it that nothing draws, and raises the catalog version of a PDF 1.2 file.
 * - `damagedStreams` fully rewrites a file with a stream followed by another keyword in place of endobj, a stream whose endobj runs into the header of the next object, and a stream with 2,000 spaces after the keyword stream.
 * - `repeatedAppend` appends drawn content, raw content and drawn content again to a page whose own content restores a graphics state it never saved and leaves a path, a text object, a marked-content sequence and a save open.
 * - `repeatedState` appends content that sets the same graphics state twice to one page and replaces the data of a stream that states its decoded length, in a file whose catalog Version is an indirect 1.7.
 * - `cmykPdfX` streams a PDF/X-4 save after CMYK conversion of fills, images, forms, transparency groups, a luminosity mask and axial shading.
 * - `preparedBoxes` fully rewrites a page that sets a TrimBox and an ArtBox after `preparePdfX4Pages`.
 * - `cmykMesh` converts Coons patch shading to CMYK.
 * - `cmykProfiles` converts to CMYK fills in a CalRGB space whose (1, 1, 1) is not its white, in an ICCBased space whose profile has a malformed copyright tag and a parametric curve that takes a power of a negative base, and in a Separation space whose type 4 tint transform truncates a base-10 logarithm.
 * - `cmykMeshTolerance` converts a Coons patch one of whose curves lies as far from its chord as an undivided patch may, a thousandth of the larger side of the box of its points, so that its triangles depend on how that distance is rounded.
 * - `cmykShared` converts a page to CMYK that names one DeviceN space twice, whose forms and appearances take the same new Resources, and whose inline image names a ColorSpace resource, with a second page that shares its Resources, in which a Separation space and a shading are written directly.
 * - `cffFont` embeds a CID-keyed CFF font as CIDFontType0C, with text shown and positioned glyphs that copy a glyph under a second CID.
 * - `refusedCffFont` embeds a CID-keyed CFF font whose shown glyph A draws past the largest double, so that its walk is refused and the program keeps its global subroutines whole.
 * - `verticalText` shows text with the horizontal and vertical handles of one TrueType font, whose Type 0 fonts share a CIDFont with DW2 and W2, and shows and positions vertical text with a CFF font whose vertical metrics are fractions in glyph space.
 *
 * Raise this revision whenever identical input and options produce different bytes, including when correcting the output.
 */
export const OUTPUT_REVISION: number = 37;
