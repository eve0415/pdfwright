/**
 * For the pages this package's render revision test pins, identical input and options produce identical RGBA samples from renderPage and identical PNG bytes from encodePng in every supported runtime while this revision stays the same.
 *
 * Raise this revision whenever identical input and options produce different pixels or PNG bytes, including when correcting the output.
 */
export const RENDER_REVISION: number = 1;
