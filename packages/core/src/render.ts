// The page renderer of @pdfwright/core/render, which draws a page to sRGB pixels and encodes them as PNG, the box filter it reduces image rows with, and nearest selection for rows that cannot be averaged.
export { encodePng } from './render/publicEncodePng.ts';
export { renderPage } from './render/renderPage.ts';
export { RENDER_REVISION } from './render/renderRevision.ts';
export { resampleRows } from './resample/resampleRows.ts';
export { subsampleRows } from './resample/subsampleRows.ts';
export type { RenderSize } from './render/page/deviceSpace.ts';
export type { CMapProvider } from './font/cmap/cmapProvider.ts';
export type { FontProvider, MissingFont, MissingFontReason } from './font/glyph/fontProvider.ts';
export type { RenderWarning, RenderWarningKind, RenderWarningReason } from './render/renderWarnings.ts';
export type { EncodePngOptions } from './render/publicEncodePng.ts';
export type { AnnotationSelection } from './content/interpretOptions.ts';
export type { ContentLimits } from './content/interpreterLimits.ts';
export type { OptionalContentSelection } from './content/optionalContent.ts';
export type { ColorantName, RenderBox, RenderedPage, RenderPageOptions } from './render/renderPage.ts';
export type { ResampleRowsOptions } from './resample/resampleRows.ts';
export type { SubsampleRowsOptions } from './resample/subsampleRows.ts';
