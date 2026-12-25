export { CHARGE_REVISION } from './chargeRevision.ts';
export { OUTPUT_REVISION } from './outputRevision.ts';
export { EncryptedDocumentError } from './error/encryptedDocumentError.ts';
export { InvalidArgumentError } from './error/invalidArgumentError.ts';
export { InvalidProfileError } from './error/invalidProfileError.ts';
export { ParseError } from './error/parseError.ts';
export { ResourceLimitError } from './error/resourceLimitError.ts';
export { mustPropagate } from './error/workBudget.ts';
export { PdfwrightError } from './error/pdfwrightError.ts';
export { UnsupportedFeatureError, VerticalTextError } from './error/unsupportedFeatureError.ts';
export { MissingGlyphError, ValidationError } from './error/validationError.ts';
export type { PdfwrightErrorCode } from './error/pdfwrightError.ts';
export type { InvalidArgumentReason } from './error/invalidArgumentError.ts';
export type { InvalidProfileReason } from './error/invalidProfileError.ts';
export type { ParseReason } from './error/parseError.ts';
export type { ResourceLimitReason } from './error/resourceLimitError.ts';
export type { UnsupportedFeatureReason } from './error/unsupportedFeatureError.ts';
export type { ValidationReason } from './error/validationError.ts';
export { add, compare, equals, formatLength, inch, mm, multiply, negate, pt, subtract } from './length/length.ts';
export type { Length } from './length/length.ts';
export { DEFAULT_FRACTION_DIGITS, formatInteger, formatNumber } from './number/formatNumber.ts';
export { createMd5, md5 } from './hash/md5.ts';
export type { Md5 } from './hash/md5.ts';
export { adler32 } from './flate/adler32.ts';
export { deterministicAtanDegrees } from './number/deterministicMath.ts';
export { createDeflateStream, deflateRaw, deflateZlib } from './flate/deflate.ts';
export type { DeflateOptions, DeflateStream } from './flate/deflate.ts';
export { createFlateRunEncoder, joinFlateRuns } from './flate/flateRun.ts';
export type { FlateRun, FlateRunEncoder, FlateRunOptions } from './flate/flateRun.ts';
export { inflateChunks, inflateRaw, inflateZlib } from './flate/inflate.ts';
export type { FlateWarning, InflateOptions } from './flate/inflate.ts';
export { decodeJpeg } from './jpeg/decodeJpeg.ts';
export type { DecodeJpegOptions, DecodedJpeg } from './jpeg/decodeJpeg.ts';
export type { ExifOrientation } from './jpeg/jpegMetadata.ts';
export { decodePng, pngToRgba8 } from './png/decodePng.ts';
export type { DecodePngOptions, DecodedPng, PngBitDepth, PngChromaticities, PngColorType, PngIccProfile, PngRenderingIntent } from './png/decodePng.ts';
export { createPdfFunction, createPdfFunctionReader } from './function/pdfFunction.ts';
export type { PdfFunction } from './function/pdfFunction.ts';
export type { FunctionResolver, PdfFunctionReader } from './function/publicFunction.ts';
export { parseOpenTypeFont } from './font/fontFile/parseOpenTypeFont.ts';
export type {
  GlyphOutline,
  OpenTypeEmbedding,
  OpenTypeFont,
  OpenTypeLineMetrics,
  ParseOpenTypeFontOptions,
  TextGlyph,
} from './font/fontFile/parseOpenTypeFont.ts';
export type { OpenTypeVerticalMetrics } from './font/fontFile/fontMetrics.ts';
export type { VerticalAlternateOptions } from './font/fontFile/verticalAlternates.ts';
export { listFontFaces } from './font/fontFile/listFontFaces.ts';
export type { FontFileFace, ListFontFacesOptions } from './font/fontFile/listFontFaces.ts';
export type { FontOutlines } from './font/fontFile/fontTables.ts';
export { embedFont } from './font/embed/embedFont.ts';
export type { EmbedFontOptions } from './font/embed/embedFont.ts';
export { splitByFont } from './font/embed/splitByFont.ts';
export type { FontRun } from './font/embed/splitByFont.ts';
export { lineBreaks } from './font/lineBreak/lineBreaks.ts';
export type { LineBreak, LineBreakKind, LineBreakOptions, LineBreakStrictness } from './font/lineBreak/lineBreaks.ts';
export { wrapText } from './font/lineBreak/wrapText.ts';
export type { OverflowWrap, TextMeasure, WrapTextOptions, WrappedLine } from './font/lineBreak/wrapText.ts';
export type { PdfFont } from './document/fontRecord.ts';
export { parseIccProfile } from './icc/iccProfile.ts';
export type { IccProfile, LutTag, ParseIccProfileOptions } from './icc/iccProfile.ts';
export type { Curve, Matrix3 } from './icc/iccTags.ts';
export type { Clut, TableLut } from './icc/iccLut.ts';
export type { MultiLut } from './icc/iccMultiLut.ts';
export type { DataColorSpace, IccHeader, IccWarning, ProfileClass, RenderingIntent, Xyz } from './icc/iccStructure.ts';
export { createColorTransform } from './color/createColorTransform.ts';
export type { ColorSource, ColorTransform, ColorTransformOptions, IccColorSource } from './color/createColorTransform.ts';
export { srgbColorSource, srgbProfileBytes } from './color/srgbSource.ts';
export { convertToCmyk } from './colorConvert/convertToCmyk.ts';
export type { ConversionReport, ConvertToCmykOptions } from './colorConvert/convertToCmyk.ts';
export { registeredPrintingConditions } from './pdfx/printingConditions.ts';
export type { PrintingCondition } from './pdfx/printingConditions.ts';
export { writeGtsPdfxOutputIntent } from './pdfx/writeOutputIntent.ts';
export type { OutputIntentChange, OutputIntentOptions } from './pdfx/writeOutputIntent.ts';
export { writePdfX4Metadata } from './pdfx/writeMetadata.ts';
export type { PdfX4MetadataOptions } from './pdfx/writeMetadata.ts';
export { preparePdfX4Pages } from './pdfx/preparePages.ts';
export type { PdfX4PageChange, PdfX4PageOptions } from './pdfx/preparePages.ts';
export { checkPdfX4, pdfX4Rules } from './pdfx/checkPdfX4.ts';
export type { PdfX4Finding, PdfX4Report, PdfX4Rule, PdfX4RuleId, RuleAuthority } from './pdfx/checkPdfX4.ts';
export {
  PdfDictionaryEntries,
  pdfArray,
  pdfDictionary,
  pdfInteger,
  pdfLiteralString,
  pdfName,
  pdfNameFromBytes,
  pdfReal,
  pdfReference,
  pdfString,
} from './object/pdfObject.ts';
export { contiguousStreamBytes } from './object/streamBytes.ts';
export type { SegmentedStreamBytes } from './object/streamBytes.ts';
export { ownedCopy } from './object/publicObject.ts';
export type { PdfObject, ReadonlyPdfObject, ReadonlyPdfObjectWithoutData, StreamBytes } from './object/publicObject.ts';
export type {
  InvalidObjectReason,
  PdfDirectObject,
  PdfName,
  PdfReference,
  PdfString,
  ReadonlyPdfDictionary,
  ReadonlyPdfDirectObject,
} from './object/pdfObject.ts';
export { serializeObject } from './serialize/serializeObject.ts';
export { createDocument } from './document/pdfDocument.ts';
export type { DocumentHost } from './document/documentHost.ts';
export type { OptionalContentGroupOptions, OptionalContentOrder, PdfOptionalContentGroup } from './document/writeOptionalContent.ts';
export { placePage } from './document/place/placePage.ts';
export type { PlacePageOptions } from './document/place/placePage.ts';
export type { PdfForm, PlacementReport } from './document/formRecord.ts';
export { loadDocument } from './document/loadDocument.ts';
export type { DocumentLimits, LoadOptions, LoadedDocument, ObjectLocation, ReadOptions, SaveOptions, SourceRead } from './document/loadDocument.ts';
export type { RandomAccessSource } from './parse/sourcePages.ts';
export { createBudget } from './document/budget.ts';
export type { Budget, BudgetOptions, BudgetResult, BudgetUse } from './document/budget.ts';
export type { ImageColorSpaceFamily, ImageRows, ImageRowsJpegLayout, ImageRowsLayout, ImageRowsOptions } from './document/imageRows.ts';
export type { DecodedStream, DecodeStreamOptions, EncodedStream } from './document/loadedStreams.ts';
export type { StreamFilter } from './filter/decodeStream.ts';
export type { DocumentStructure, StructureStatus } from './document/readStructure.ts';
export type { BoxName, EffectiveBox, EffectiveBoxes, LoadedPage, ResourcesEntry } from './document/loadedPage.ts';
export type { PageGeometry } from './document/pageGeometry.ts';
export type { ResourceCategory } from './document/pageResources.ts';
export type { SaveWarning, SaveWarningCode } from './save/saveWarning.ts';
export { compareDocuments } from './compare/compareDocuments.ts';
export type {
  BoxValue,
  CompareOptions,
  DifferenceArea,
  DocumentComparison,
  FontIdentity,
  PdfDifference,
  PieceOwner,
  ValuePath,
  ValueSummary,
} from './compare/pdfDifference.ts';
export type { LoadWarning, LoadWarningCode } from './parse/loadWarning.ts';
export type { CMapProvider } from './font/cmap/cmapProvider.ts';
export type { FontProvider, MissingFont, MissingFontReason } from './font/glyph/fontProvider.ts';
export type { CidFontSubtype, FontEncodingSummary, FontSubtype } from './font/fontModel.ts';
export { listFonts } from './inspect/fonts/listFonts.ts';
export type {
  FontDescendant,
  FontEmbedding,
  FontEntry,
  FontInventory,
  FontProblem,
  FontProblemCode,
  FontSubset,
  ListFontsOptions,
} from './inspect/fonts/listFonts.ts';
export type { Type3Glyphs, Type3Summary } from './inspect/fonts/type3Glyphs.ts';
export { listColorants } from './inspect/colorants/listColorants.ts';
export { listOptionalContent } from './inspect/optionalContent/listOptionalContent.ts';
export type {
  ListOptionalContentOptions,
  OptionalContentGroupEntry,
  OptionalContentInventory,
  OptionalContentOrderNode,
} from './inspect/optionalContent/listOptionalContent.ts';
export type { ColorantUse, DeclaredOnlyReason, ListColorantsOptions, PageColorants, PaintedBy, SelectedBy } from './inspect/colorants/listColorants.ts';
export type { AlternateSummary, ColorantKind } from './inspect/colorants/colorSpaceColorants.ts';
export { readColorantName } from './inspect/colorantName.ts';
export type { ColorantNameText } from './inspect/colorantName.ts';
export { walkPaints } from './inspect/paints/walkPaints.ts';
export type {
  FormReuse,
  NoMarkReason,
  PagePaint,
  PaintColorSpace,
  PaintColour,
  PaintCommon,
  PaintMarkedContent,
  PaintOperation,
  PaintSource,
  PaintWalk,
  UnknownReason,
  WalkPaintsOptions,
} from './inspect/paints/walkPaints.ts';
export { walkGeometry } from './inspect/paints/walkGeometry.ts';
export { createGlyphOutlineReader } from './inspect/paints/glyphOutlineReader.ts';
export type { FontGlyphOutline, GlyphOutlineFont, GlyphOutlineReader, GlyphOutlineReaderOptions } from './inspect/paints/glyphOutlineReader.ts';
export type {
  GeometryClip,
  GeometryPaint,
  PaintClip,
  PaintGlyph,
  PaintGlyphOutline,
  PaintLine,
  PaintPath,
  PaintTransparencyGroup,
  WalkGeometryOptions,
} from './inspect/paints/walkGeometry.ts';
export { extractText } from './inspect/text/extractText.ts';
export type {
  ExtractTextOptions,
  GlyphMarkedContent,
  GlyphSource,
  GlyphTextReason,
  InvisibleBecause,
  PageGlyph,
  PageText,
} from './inspect/text/extractText.ts';
export type { ActualTextSpan } from './inspect/text/textUnits.ts';
export { groupGlyphs, orderGlyphs } from './inspect/text/orderGlyphs.ts';
export type { GlyphLayout } from './inspect/text/orderGlyphs.ts';
export { matchText } from './inspect/text/matchText.ts';
export { CORE_BOX_TOLERANCE } from './inspect/text/glyphGeometry.ts';
export type { DuplicateRuns, FoldApplied, MatchTextOptions, TextDifference, TextMatch } from './inspect/text/matchText.ts';
export type { TextFold } from './inspect/text/folds.ts';
export type { EmbeddedCmap } from './inspect/text/glyphEvidence.ts';
export type { InspectWarning, InspectWarningCode } from './content/inspectWarning.ts';
export type { OptionalContentSelection } from './content/optionalContent.ts';
export type { PageContentStreams } from './content/pageContent.ts';
export { readContentOperations } from './content/contentOperations.ts';
export type { ContentOperand, ContentOperation, InlineImage, ReadContentOptions } from './content/contentOperations.ts';
export { writeContentOperations } from './content/writeContentOperations.ts';
export type { WriteContentOptions } from './content/writeContentOperations.ts';
export type { FontWarningCode } from './font/fontModel.ts';
export type { CreatedSaveOptions, DocumentOptions, PageOptions, PdfDocument, PdfPage } from './document/pdfDocument.ts';
export type { ObjectStreamMode } from './save/objectStreamWriter.ts';
export type { DocumentInfo, InfoValue, TextString } from './metadata/documentInfo.ts';
export { readMetadata } from './metadata/readMetadata.ts';
export { readTextString } from './metadata/readTextString.ts';
export type { ComponentPacket, DocumentMetadata, MetadataPackets, MetadataScope, ReadMetadataOptions } from './metadata/readMetadata.ts';
export { setMetadata } from './metadata/setMetadata.ts';
export type { MetadataChange, SetMetadataOptions } from './metadata/setMetadata.ts';
export type { MetadataInput, ReconciledValue } from './metadata/resolveMetadata.ts';
export type { CreatedMetadataOptions, SuppliedMetadata } from './metadata/createdMetadata.ts';
export type { Agreement, LegacyValue, MappedKey, MappedProperty } from './metadata/mapping.ts';
export type { MetadataFinding, MetadataFindingCode } from './metadata/metadataFinding.ts';
export type { ScannedPackets } from './metadata/packetScan.ts';
export { readXmp } from './metadata/xmp/readXmp.ts';
export type {
  ReadXmpOptions,
  XmpFinding,
  XmpFindingCode,
  XmpPacket,
  XmpProperty,
  XmpReadResult,
  XmpRefusalReason,
  XmpStructField,
  XmpValue,
} from './metadata/xmp/readXmp.ts';
export type { XmlEncoding, XmlSpan } from './metadata/xmp/xmlTokenizer.ts';
export type { ContentBuilder, ContentNumber, PathBuilder } from './document/contentBuilder.ts';
export type { DrawGlyphsOptions } from './document/drawGlyphs.ts';
export type { GlyphCluster, PositionedGlyph } from './font/embed/glyphRun.ts';
export { glyphClustersFromShaping } from './font/embed/shapedClusters.ts';
export type { ShapedGlyph, ShapingDirection, ShapingOptions } from './font/embed/shapedClusters.ts';
export type { ShowTextOptions, TextBuilder } from './document/textObject.ts';
export type { TextGlyphsOptions, TextOptions } from './font/fontFile/textOptions.ts';
export { cmyk, gray, rgb } from './document/color.ts';
export type { DeviceColor } from './document/color.ts';
export type { GraphicsStateOptions, PaintOptions, SoftMask } from './document/contentBuilder.ts';
export type { Separation, SeparationOptions } from './document/separation.ts';
export type { PdfShading, ShadingOptions, ShadingStop } from './document/shading.ts';
export type { IccBased, IccBasedOptions, IccColor } from './document/iccBased.ts';
export type { ImageInput, ImageDecodeParms, PrepareFlateImageOptions, PrepareImageLimits, PrepareJpegImageOptions } from './document/encodedImage.ts';
export { prepareFlateImage, prepareJpegImage } from './document/encodedImage.ts';
export { prepareImage } from './document/image.ts';
export { createImagePlaneEncoder, imagePlaneFromFlate, isImagePlane, prepareImagePlanes, uniformImagePlane } from './document/imagePlane.ts';
export type { ImagePlane, ImagePlaneEncoder, ImagePlaneLayout } from './document/imagePlane.ts';
export type {
  ImageAlpha,
  ImageColorSpace,
  ImageLayout,
  ImageOptions,
  ImageSourceOptions,
  PdfImage,
  PreparedImage,
  PrepareImageOptions,
} from './document/image.ts';
export type { GroupOptions, PdfGroup } from './document/group.ts';
export type { DocumentPieceInfoInput, PieceData, PieceDataEntries, PieceInfoInput } from './document/pieceInfo.ts';
export type { BufferedSavedPdf, SavedPdf, SavedPdfStream, StreamedSavedPdf } from './write/savedPdf.ts';
export type { PdfVersion } from './write/writeDocument.ts';
export { rect } from './document/rect.ts';
export type { PdfRect } from './document/rect.ts';
export { parsePdfDate, pdfDate, pdfDateFromDate, pdfDateString } from './date/pdfDate.ts';
export type { ParsedPdfDate, PdfDate, PdfDateComponents, PdfDatePrecision } from './date/pdfDate.ts';
