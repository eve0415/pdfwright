// The inspection functions of @pdfwright/core/inspect, which read the fonts, colorants, paints, text and optional content of loaded documents and compare two documents, and change neither.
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
export type { InspectWarning, InspectWarningCode } from './content/inspectWarning.ts';
export type { AnnotationSelection } from './content/interpretOptions.ts';
export type { ContentLimits } from './content/interpreterLimits.ts';
export type { OptionalContentSelection } from './content/optionalContent.ts';
export type { CMapProvider } from './font/cmap/cmapProvider.ts';
export type { CidFontSubtype, FontEncodingSummary, FontSubtype, FontWarningCode } from './font/fontModel.ts';
export type { FontProvider, MissingFont, MissingFontReason } from './font/glyph/fontProvider.ts';
export { readColorantName } from './inspect/colorantName.ts';
export type { ColorantNameText } from './inspect/colorantName.ts';
export type { AlternateSummary, ColorantKind } from './inspect/colorants/colorSpaceColorants.ts';
export { listColorants } from './inspect/colorants/listColorants.ts';
export type { ColorantUse, DeclaredOnlyReason, ListColorantsOptions, PageColorants, PaintedBy, SelectedBy } from './inspect/colorants/listColorants.ts';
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
export { listOptionalContent } from './inspect/optionalContent/listOptionalContent.ts';
export type {
  ListOptionalContentOptions,
  OptionalContentGroupEntry,
  OptionalContentInventory,
  OptionalContentOrderNode,
} from './inspect/optionalContent/listOptionalContent.ts';
export { createGlyphOutlineReader } from './inspect/paints/glyphOutlineReader.ts';
export type { FontGlyphOutline, GlyphOutlineFont, GlyphOutlineReader, GlyphOutlineReaderOptions } from './inspect/paints/glyphOutlineReader.ts';
export { walkGeometry } from './inspect/paints/walkGeometry.ts';
export type {
  GeometryClip,
  GeometryPaint,
  PaintCell,
  PaintClip,
  PaintGlyph,
  PaintGlyphOutline,
  PaintLine,
  PaintPath,
  PaintTransparencyGroup,
  WalkGeometryOptions,
} from './inspect/paints/walkGeometry.ts';
export { walkPaints } from './inspect/paints/walkPaints.ts';
export type {
  FormReuse,
  NoMarkReason,
  PagePaint,
  PaintColorSpace,
  PaintColor,
  PaintCommon,
  PaintMarkedContent,
  PaintOperation,
  PaintShading,
  PaintSource,
  PaintWalk,
  UnknownReason,
  WalkPaintsOptions,
} from './inspect/paints/walkPaints.ts';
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
export type { TextFold } from './inspect/text/folds.ts';
export type { EmbeddedCmap } from './inspect/text/glyphEvidence.ts';
export { CORE_BOX_TOLERANCE } from './inspect/text/glyphGeometry.ts';
export { matchText } from './inspect/text/matchText.ts';
export type { DuplicateRuns, FoldApplied, MatchTextOptions, TextDifference, TextMatch } from './inspect/text/matchText.ts';
export { groupGlyphs, orderGlyphs } from './inspect/text/orderGlyphs.ts';
export type { GlyphLayout } from './inspect/text/orderGlyphs.ts';
export type { TextFont } from './inspect/text/shownFonts.ts';
export type { ActualTextSpan } from './inspect/text/textUnits.ts';
export type { ClipClass, Quad } from './content/clip.ts';
