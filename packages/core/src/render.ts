// The page renderer of @pdfwright/core/render, which draws a page to sRGB pixels and encodes them as PNG, and the box filter it reduces image rows with.
export { encodePng } from './render/publicEncodePng.ts';
export { renderPage } from './render/renderPage.ts';
export { RENDER_REVISION } from './render/renderRevision.ts';
export { resampleRows } from './resample/resampleRows.ts';
export type { RenderSize } from './render/page/deviceSpace.ts';
export type { FontProvider, MissingFont, MissingFontReason } from './render/page/drawText.ts';
export type { RenderWarning, RenderWarningKind } from './render/page/renderWarnings.ts';
export type { EncodePngOptions } from './render/publicEncodePng.ts';
export type { ColorantName, RenderBox, RenderedPage, RenderPageOptions } from './render/renderPage.ts';
export type { ResampleRowsOptions } from './resample/resampleRows.ts';
