/**
 * For the pages and rows this package's render revision test pins, identical input and options produce identical RGBA samples from renderPage, identical PNG bytes from encodePng, identical codes from resampleRows and identical rows from subsampleRows in every supported runtime while this revision stays the same.
 * What is pinned is listed under "Render revisions" in the rendering guide, docs/rendering.md of the pdfwright repository (https://github.com/eve0415/pdfwright/blob/main/docs/rendering.md#render-revisions).
 *
 * Raise this revision whenever identical input and options produce different pixels, PNG bytes, resampled codes or selected rows, including when correcting the output.
 */
export const RENDER_REVISION: number = 44;
