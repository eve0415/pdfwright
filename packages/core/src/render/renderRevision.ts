/**
 * For the pages this package's render revision test pins, identical input and options produce identical RGBA samples from renderPage and identical PNG bytes from encodePng in every supported runtime while this revision stays the same.
 *
 * - `fillRules` fills a star and two nested squares wound the same way under the nonzero and even-odd rules.
 * - `strokes` strokes open polylines with each cap and join, a dashed curve with round caps, and a filled and stroked rectangle.
 * - `clips` fills inside a rectangular clip, a curved clip and the clip of two TrueType glyphs in render mode 7.
 * - `trueTypeText`, `cffText` and `type3Text` show glyphs of an embedded TrueType font, an embedded CFF font, and Type 3 glyph sets with `d0` and `d1`.
 * - `colourSpaces` fills in DeviceCMYK, an Indexed space, a Separation space, DeviceGray and DeviceRGB.
 * - `constantAlpha` fills and strokes at constant alpha 0.3 over opaque fills.
 * - `rotatedPage` draws a page rotated 90 degrees with a CropBox inside its MediaBox and a UserUnit of 2.
 *
 * Raise this revision whenever identical input and options produce different pixels or PNG bytes, including when correcting the output.
 */
export const RENDER_REVISION: number = 1;
